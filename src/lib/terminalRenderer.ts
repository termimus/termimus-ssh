import type { IDisposable, Terminal } from "@xterm/xterm";
import { WebglAddon } from "@xterm/addon-webgl";

/**
 * Switches a terminal between xterm's WebGL renderer and its built-in DOM
 * renderer. WebGL draws box-drawing, block and Powerline characters to fill
 * the whole cell. The DOM renderer takes over whenever WebGL is unavailable.
 *
 * Browsers allow only a few WebGL contexts per page (16 in WebKit), so hold
 * one only for terminals that are on screen.
 */
export class TerminalRenderer implements IDisposable {
  private addon: WebglAddon | null = null;

  /**
   * `term` must already be opened. `onContextLost` runs after the DOM renderer
   * took over a lost WebGL context; the cell size may differ then.
   */
  constructor(
    private readonly term: Terminal,
    private readonly onContextLost: () => void
  ) {}

  /** Returns whether the renderer changed; the cell size may differ then. */
  setGpu(enabled: boolean): boolean {
    if (enabled === (this.addon !== null)) return false;
    if (!enabled) {
      this.release();
      return true;
    }
    // preserveDrawingBuffer: without it WebKitGTK shows each WebGL frame only
    // when the next one is drawn, so the last output stays invisible.
    const addon = new WebglAddon(true);
    try {
      this.term.loadAddon(addon);
    } catch (e) {
      console.warn("WebGL is unavailable, using the DOM renderer:", e);
      addon.dispose();
      return false;
    }
    this.addon = addon;
    // The next setGpu(true), when the terminal is shown again, retries.
    addon.onContextLoss(() => {
      this.release();
      this.onContextLost();
    });
    document.fonts.addEventListener("loadingdone", this.handleFontsLoaded);
    return true;
  }

  dispose() {
    this.release();
  }

  private release() {
    document.fonts.removeEventListener("loadingdone", this.handleFontsLoaded);
    this.addon?.dispose();
    this.addon = null;
  }

  /** Glyphs drawn before a bundled font loaded are cached in the fallback font. */
  private handleFontsLoaded = () => this.addon?.clearTextureAtlas();
}
