import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import type { Terminal } from "@xterm/xterm";

let created = 0;
let alive = 0;
let failure: "constructor" | "load" | null = null;
let loseContext: () => void = () => {};

mock.module("@xterm/addon-webgl", () => ({
  WebglAddon: class {
    constructor() {
      if (failure === "constructor") throw new Error("no WebGL2");
      created++;
      alive++;
    }
    onContextLoss(listener: () => void) {
      loseContext = listener;
    }
    clearTextureAtlas() {}
    dispose() {
      alive--;
    }
  },
}));

const originalDocument = globalThis.document;
globalThis.document = { fonts: new EventTarget() } as unknown as Document;
afterAll(() => {
  globalThis.document = originalDocument;
});

const { TerminalRenderer, MAX_LIVE_RENDERERS } = await import("./terminalRenderer");

const term = {
  loadAddon() {
    if (failure === "load") throw new Error("no context");
  },
} as unknown as Terminal;

let renderers: InstanceType<typeof TerminalRenderer>[] = [];
const make = (onContextLost = () => {}) => {
  const renderer = new TerminalRenderer(term, onContextLost);
  renderers.push(renderer);
  return renderer;
};

beforeEach(() => {
  renderers.forEach((r) => r.dispose());
  renderers = [];
  created = alive = 0;
  failure = null;
});

test("switching between tabs reuses their renderers", () => {
  const [a, b] = [make(), make()];
  expect(a.show(true)).toBe(true);
  for (let i = 0; i < 20; i++) {
    const [on, off] = i % 2 ? [a, b] : [b, a];
    off.hide(true);
    expect(on.show(true)).toBe(i === 0);
  }
  expect(created).toBe(2);
});

test("only the least recently shown hidden terminal gives its context back", () => {
  const pinned = make();
  pinned.show(true);
  const tabs = Array.from({ length: MAX_LIVE_RENDERERS }, () => make());
  for (const tab of tabs) {
    tab.show(true);
    tab.hide(true);
  }
  expect(alive).toBe(MAX_LIVE_RENDERERS);
  created = 0;
  expect(pinned.show(true)).toBe(false);
  expect(tabs[1].show(true)).toBe(false);
  expect(created).toBe(0);
  // Evicted while hidden: recreated, and the caller must refit.
  expect(tabs[0].show(true)).toBe(true);
  expect(created).toBe(1);
});

test("terminals on screen are never evicted", () => {
  const shown = Array.from({ length: MAX_LIVE_RENDERERS + 3 }, () => make());
  shown.forEach((r) => r.show(true));
  expect(alive).toBe(MAX_LIVE_RENDERERS + 3);
});

test("turning GPU rendering off releases visible and hidden terminals", () => {
  const [a, b] = [make(), make()];
  a.show(true);
  a.hide(true);
  b.show(true);
  a.hide(false);
  expect(b.show(false)).toBe(true);
  expect(alive).toBe(0);
  // The cell size changed while hidden, even though WebGL stays off.
  expect(a.show(false)).toBe(true);
  expect(a.show(false)).toBe(false);
});

test("falls back to the DOM renderer when WebGL is unavailable", () => {
  for (const kind of ["constructor", "load"] as const) {
    failure = kind;
    expect(make().show(true)).toBe(false);
    expect(alive).toBe(0);
  }
});

test("a lost context falls back and is retried when shown again", () => {
  let refits = 0;
  const a = make(() => refits++);
  a.show(true);
  loseContext();
  expect([alive, refits]).toEqual([0, 1]);
  a.hide(true);
  expect(a.show(true)).toBe(true);
});
