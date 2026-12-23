import type { IDisposable, Terminal } from "@xterm/xterm";
import { WebglAddon } from "@xterm/addon-webgl";

/**
 * WebGL renderers kept alive at once. Browsers allow only a few contexts per
 * page (16 in WebKit) and drop the oldest one beyond that.
 */
export const MAX_LIVE_RENDERERS = 8;

/** Renderers holding a WebGL context, least recently shown first. */
const live = new Set<TerminalRenderer>();

/**
 * Switches a terminal between xterm's WebGL renderer and its built-in DOM
 * renderer. WebGL draws box-drawing, block and Powerline characters to fill
 * the whole cell. The DOM renderer takes over whenever WebGL is unavailable.
 *
 * Creating a WebGL renderer blocks the UI for tens of milliseconds, so hidden
 * terminals keep theirs and only the least recently shown ones give it back.
 */
export class TerminalRenderer implements IDisposable {
  private addon: WebglAddon | null = null;
  private visible = false;
  /** The renderer was swapped while hidden, so the cell size may differ. */
  private changedWhileHidden = false;

  /**
   * `term` must already be opened. `onContextLost` runs after the DOM renderer
   * took over a lost WebGL context; the cell size may differ then.
   */
  constructor(
    private readonly term: Terminal,
    private readonly onContextLost: () => void
  ) {}

  /**
   * The terminal is on screen: draw it with WebGL if `gpu` is set. Returns
   * whether the renderer changed since it was last shown; the cell size may
   * differ then.
   */
  show(gpu: boolean): boolean {
    this.visible = true;
    let changed = this.changedWhileHidden;
    this.changedWhileHidden = false;
    if (!gpu) return this.release() || changed;
    if (!this.addon) changed = this.create() || changed;
    this.touch();
    for (const renderer of live) {
      if (live.size <= MAX_LIVE_RENDERERS) break;
      if (!renderer.visible) renderer.releaseHidden();
    }
    return changed;
  }

  /** The terminal went off screen. Keeps the WebGL renderer only if `gpu` is set. */
  hide(gpu: boolean) {
    this.visible = false;
    if (gpu) this.touch();
    else this.releaseHidden();
  }

  dispose() {
    this.release();
  }

  /** Marks this renderer as the most recently used one. */
  private touch() {
    if (!this.addon) return;
    live.delete(this);
    live.add(this);
  }

  private create(): boolean {
    let addon: WebglAddon | undefined;
    try {
      // The constructor throws too, on old WebKit without WebGL2.
      // preserveDrawingBuffer: without it WebKitGTK shows each WebGL frame only
      // when the next one is drawn, so the last output stays invisible.
      addon = new WebglAddon(true);
      this.term.loadAddon(addon);
    } catch (e) {
      console.warn("WebGL is unavailable, using the DOM renderer:", e);
      addon?.dispose();
      return false;
    }
    this.addon = addon;
    // The next show(), when the terminal is shown again, retries.
    addon.onContextLoss(() => {
      this.release();
      this.onContextLost();
    });
    document.fonts.addEventListener("loadingdone", this.handleFontsLoaded);
    return true;
  }

  private releaseHidden() {
    if (this.release()) this.changedWhileHidden = true;
  }

  /** Goes back to the DOM renderer. Returns whether WebGL was in use. */
  private release(): boolean {
    if (!this.addon) return false;
    live.delete(this);
    document.fonts.removeEventListener("loadingdone", this.handleFontsLoaded);
    this.addon.dispose();
    this.addon = null;
    return true;
  }

  /** Glyphs drawn before a bundled font loaded are cached in the fallback font. */
  private handleFontsLoaded = () => this.addon?.clearTextureAtlas();
}
