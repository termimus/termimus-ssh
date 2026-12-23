import type { IBufferRange, IDisposable, Terminal } from "@xterm/xterm";

/** Optional terminal animations, both off by default. */
export interface TerminalEffectSettings {
  /** Cursor stretches towards its new position on long jumps. */
  cursorWarp: boolean;
  /** Light sweeps across the selection when it is copied. */
  copyShine: boolean;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

type Point = [x: number, y: number];

// ── Cursor warp ─────────────────────────────────────────────────────────
// Port of cursor_warp.glsl from https://github.com/sahaj-b/ghostty-cursor-shaders
// (MIT License, Copyright (c) 2026 Sahaj Bhatt).

export const WARP_MS = 200;
const WARP_LEAD_MS = WARP_MS * 0.2;
const WARP_SIDE_MS = (WARP_MS + WARP_LEAD_MS) / 2;
/** Shortest jump that leaves a trail, in cell heights. */
const WARP_MIN_DISTANCE = 1.5;
const WARP_THICKNESS_X = 0.9;

const easeOutCirc = (t: number) => Math.sqrt(1 - (Math.min(t, 1) - 1) ** 2);

export function isWarpJump(from: Rect, to: Rect, cellHeight: number): boolean {
  const dx = to.x + to.w / 2 - (from.x + from.w / 2);
  const dy = to.y + to.h / 2 - (from.y + from.h / 2);
  return Math.hypot(dx, dy) > cellHeight * WARP_MIN_DISTANCE;
}

/**
 * Trail corners `elapsed` ms after the cursor jumped, clockwise from the top
 * left. Corners facing the direction of travel arrive first.
 */
export function warpQuad(from: Rect, to: Rect, elapsed: number): Point[] {
  const sx = Math.sign(to.x + to.w / 2 - (from.x + from.w / 2));
  const sy = Math.sign(to.y + to.h / 2 - (from.y + from.h / 2));
  const corner = (r: Rect, cx: number, cy: number): Point => [
    r.x + r.w / 2 + (cx * r.w * WARP_THICKNESS_X) / 2,
    r.y + r.h / 2 + (cy * r.h) / 2,
  ];
  return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([cx, cy]) => {
    const facing = cx * sx + cy * sy;
    // Both corners of the leading vertical edge move together.
    const leads = cx === sx || facing > 0;
    const duration = leads ? WARP_LEAD_MS : facing === 0 ? WARP_SIDE_MS : WARP_MS;
    const progress = easeOutCirc(elapsed / duration);
    const [ax, ay] = corner(from, cx, cy);
    const [bx, by] = corner(to, cx, cy);
    return [ax + (bx - ax) * progress, ay + (by - ay) * progress];
  });
}

// ── Copy shine ──────────────────────────────────────────────────────────

export const SHINE_MS = 300;
const SHINE_ALPHA = 0.32;
/** Horizontal lean per pixel of height: the top of the light runs ahead. */
export const SHINE_SLANT = 0.5;
/** Reach of the soft edge on each side, in core widths. */
const SHINE_REACH = 6;

const easeInOut = (t: number) => (1 - Math.cos(Math.PI * t)) / 2;

/** Brightness at `d` core widths from the middle: a bright core, a long soft edge. */
function shineFalloff(d: number): number {
  const at = (x: number) => 1 / (1 + x ** 1.5);
  return Math.max(0, (at(Math.abs(d)) - at(SHINE_REACH)) / (1 - at(SHINE_REACH)));
}

/** Middle and half-width of the light along `x + SHINE_SLANT * y`, from the top left. */
export function shineBand(width: number, height: number, progress: number) {
  const reach = SHINE_REACH * Math.min(Math.max(width * 0.07, 10), 80);
  const travel = width + height * SHINE_SLANT + 2 * reach;
  return { center: travel * easeInOut(progress) - reach, reach };
}

/** Rectangles, in cells, of the visible part of a selection: one per row. */
export function selectionRects(
  range: IBufferRange,
  viewportY: number,
  cols: number,
  rows: number
): Rect[] {
  const rects: Rect[] = [];
  const last = Math.min(range.end.y - viewportY, rows - 1);
  for (let y = Math.max(range.start.y - viewportY, 0); y <= last; y++) {
    const x = y + viewportY === range.start.y ? range.start.x : 0;
    const end = y + viewportY === range.end.y ? range.end.x : cols;
    if (end > x) rects.push({ x, y, w: end - x, h: 1 });
  }
  return rects;
}

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Draws the animations on a transparent canvas over the terminal, whichever
 * renderer xterm uses. It only reads the terminal, so the buffer and copied text are unaffected, and
 * it does no work between animations.
 */
export class TerminalEffects implements IDisposable {
  private readonly screen: HTMLElement;
  private readonly canvas = document.createElement("canvas");
  private readonly listeners: IDisposable[];
  private frame = 0;

  private cursor: Rect | null = null;
  private viewportY = 0;
  /** What programs asked for; xterm does not expose either. */
  private cursorHidden = false;
  private cursorStyle: Terminal["options"]["cursorStyle"];
  private warp: { from: Rect; to: Rect; start: number } | null = null;

  private shineStart: number | null = null;

  /** `term` must already be opened. */
  constructor(
    private readonly term: Terminal,
    private readonly getSettings: () => TerminalEffectSettings
  ) {
    const screen = term.element?.querySelector<HTMLElement>(".xterm-screen");
    if (!screen) throw new Error("Terminal effects need an opened terminal");
    this.screen = screen;
    this.canvas.setAttribute("aria-hidden", "true");
    Object.assign(this.canvas.style, {
      position: "absolute",
      top: "0",
      left: "0",
      zIndex: "8",
      pointerEvents: "none",
      display: "none",
    });
    screen.appendChild(this.canvas);
    this.listeners = [
      term.onRender(() => this.handleRender()),
      // A key press, a click or a new selection ends the shine.
      term.onSelectionChange(() => {
        this.shineStart = null;
      }),
      term.onResize(() => {
        this.cursor = null;
        this.stop();
      }),
      // Returning false leaves the sequences to xterm.
      ...(["h", "l"] as const).map((final) =>
        term.parser.registerCsiHandler({ prefix: "?", final }, (params) => {
          if (params.includes(25)) this.cursorHidden = final === "l";
          return false;
        })
      ),
      term.parser.registerCsiHandler({ intermediates: " ", final: "q" }, ([style]) => {
        const styles = [undefined, "block", "underline", "bar"] as const;
        this.cursorStyle = styles[Math.ceil(Number(style ?? 1) / 2)];
        return false;
      }),
      term.parser.registerCsiHandler({ intermediates: "!", final: "p" }, () => this.resetCursor()),
      term.parser.registerEscHandler({ final: "c" }, () => this.resetCursor()),
    ];
  }

  dispose() {
    this.stop();
    this.listeners.forEach((l) => l.dispose());
    this.canvas.remove();
  }

  /** Sweeps the light across the current selection. */
  playCopyShine() {
    if (!this.getSettings().copyShine || reducedMotion()) return;
    this.shineStart = performance.now();
    this.schedule();
  }

  private resetCursor() {
    this.cursorHidden = false;
    this.cursorStyle = undefined;
    return false;
  }

  private cellSize() {
    const { width, height } = this.screen.getBoundingClientRect();
    return { w: width / this.term.cols, h: height / this.term.rows };
  }

  private handleRender() {
    if (!this.getSettings().cursorWarp) {
      this.cursor = null;
      return;
    }
    const buffer = this.term.buffer.active;
    const row = buffer.baseY + buffer.cursorY - buffer.viewportY;
    // While a program hides the cursor the last position is kept, so a program
    // that hides it to redraw still gets one jump.
    if (this.cursorHidden || row >= this.term.rows) return;

    const cell = this.cellSize();
    if (!cell.w || !cell.h) return;
    const to: Rect = {
      x: Math.min(buffer.cursorX, this.term.cols - 1) * cell.w,
      y: row * cell.h,
      w: cell.w,
      h: cell.h,
    };
    const style = this.cursorStyle ?? this.term.options.cursorStyle;
    if (style === "bar") {
      to.w = this.term.options.cursorWidth ?? 1;
    } else if (style === "underline") {
      to.y += cell.h - 1;
      to.h = 1;
    }

    const from = this.cursor;
    const scrolled = this.viewportY !== buffer.viewportY && buffer.viewportY !== buffer.baseY;
    this.cursor = to;
    this.viewportY = buffer.viewportY;
    if (!from || (from.x === to.x && from.y === to.y)) return;

    const focused = this.term.element?.classList.contains("focus");
    const jump = focused && !scrolled && isWarpJump(from, to, cell.h) && !reducedMotion();
    this.warp = jump ? { from, to, start: performance.now() } : null;
    if (jump) this.schedule();
  }

  private schedule() {
    if (!this.frame) this.frame = requestAnimationFrame(this.draw);
  }

  private stop() {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.warp = null;
    this.shineStart = null;
    this.canvas.style.display = "none";
    // Release the backing store while idle.
    this.canvas.width = this.canvas.height = 0;
  }

  private draw = () => {
    this.frame = 0;
    const now = performance.now();
    if (this.warp && now - this.warp.start >= WARP_MS) this.warp = null;
    if (this.shineStart !== null && now - this.shineStart >= SHINE_MS) this.shineStart = null;
    const { width, height } = this.screen.getBoundingClientRect();
    const ctx = this.canvas.getContext("2d");
    if (!ctx || !width || !height || (!this.warp && this.shineStart === null)) {
      this.stop();
      return;
    }

    const scale = window.devicePixelRatio || 1;
    const pixelWidth = Math.ceil(width * scale);
    const pixelHeight = Math.ceil(height * scale);
    if (this.canvas.width !== pixelWidth || this.canvas.height !== pixelHeight) {
      this.canvas.width = pixelWidth;
      this.canvas.height = pixelHeight;
      this.canvas.style.width = `${pixelWidth / scale}px`;
      this.canvas.style.height = `${pixelHeight / scale}px`;
    }
    this.canvas.style.display = "block";
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, width, height);

    if (this.shineStart !== null) {
      this.drawShine(ctx, (now - this.shineStart) / SHINE_MS);
    }
    if (this.warp) {
      const { from, to, start } = this.warp;
      const theme = this.term.options.theme;
      ctx.fillStyle = theme?.cursor ?? theme?.foreground ?? "#ffffff";
      ctx.beginPath();
      warpQuad(from, to, now - start).forEach(([x, y]) => ctx.lineTo(x, y));
      ctx.fill();
      // Keep the real cursor and the character under it visible.
      ctx.clearRect(to.x, to.y, to.w, to.h);
    }
    this.schedule();
  };

  private drawShine(ctx: CanvasRenderingContext2D, progress: number) {
    const range = this.term.getSelectionPosition();
    if (!range) return;
    const { viewportY } = this.term.buffer.active;
    const cell = this.cellSize();
    const rects = selectionRects(range, viewportY, this.term.cols, this.term.rows).map((r) => ({
      x: r.x * cell.w,
      y: r.y * cell.h,
      w: r.w * cell.w,
      h: r.h * cell.h,
    }));
    if (rects.length === 0) return;
    const left = Math.min(...rects.map((r) => r.x));
    const top = Math.min(...rects.map((r) => r.y));
    const width = Math.max(...rects.map((r) => r.x + r.w)) - left;
    const height = Math.max(...rects.map((r) => r.y + r.h)) - top;

    const { center, reach } = shineBand(width, height, progress);
    // Moving by (d, d * slant) changes x + slant * y by d * (1 + slant²).
    const from = (center - reach) / (1 + SHINE_SLANT ** 2);
    const to = (center + reach) / (1 + SHINE_SLANT ** 2);
    const gradient = ctx.createLinearGradient(
      left + from,
      top + from * SHINE_SLANT,
      left + to,
      top + to * SHINE_SLANT
    );
    const steps = 24;
    for (let i = 0; i <= steps; i++) {
      const alpha = SHINE_ALPHA * shineFalloff(((2 * i) / steps - 1) * SHINE_REACH);
      gradient.addColorStop(i / steps, `rgba(255, 255, 255, ${alpha.toFixed(4)})`);
    }
    ctx.fillStyle = gradient;
    ctx.beginPath();
    for (const r of rects) ctx.rect(r.x, r.y, r.w, r.h);
    ctx.fill();
  }
}
