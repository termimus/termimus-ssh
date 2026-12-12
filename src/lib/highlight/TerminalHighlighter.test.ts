import { test, expect, afterEach } from "bun:test";
import type { Terminal } from "@xterm/xterm";
import { createStore } from "zustand/vanilla";
import {
  TerminalHighlighter,
  resumePausedRulesOnSettingsChange,
  type HighlighterConfig,
  type Matcher,
} from "./TerminalHighlighter";
import { matchLines } from "./match";
import { DEFAULT_HIGHLIGHT_SETTINGS } from "../../stores/terminalThemeMigrate";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Minimal xterm stand-in: a fixed-height viewport over a growing buffer. */
function fakeTerminal(initial: string[], rows = 24) {
  const lines = [...initial];
  const writeListeners: Array<() => void> = [];
  const decorations: unknown[] = [];
  const row = (text: string) => ({
    isWrapped: false,
    length: text.length,
    getCell: (x: number) =>
      x < text.length
        ? { getChars: () => text[x], getWidth: () => 1, isFgDefault: () => true }
        : undefined,
  });
  const buffer = {
    type: "normal",
    get viewportY() {
      return Math.max(0, lines.length - rows);
    },
    get baseY() {
      return Math.max(0, lines.length - rows);
    },
    get cursorY() {
      return Math.min(rows, lines.length) - 1;
    },
    getLine: (y: number) => (y < lines.length ? row(lines[y]) : undefined),
  };
  const noop = () => ({ dispose() {} });
  const term = {
    rows,
    buffer: { active: buffer, onBufferChange: noop },
    onWriteParsed: (cb: () => void) => {
      writeListeners.push(cb);
      return { dispose() {} };
    },
    onScroll: noop,
    onResize: noop,
    registerMarker: (offset: number) => ({
      line: buffer.baseY + buffer.cursorY + offset,
      isDisposed: false,
      dispose() {},
    }),
    registerDecoration: (opts: unknown) => {
      decorations.push(opts);
      return { dispose() {}, onRender() {} };
    },
  };
  return {
    term: term as unknown as Terminal,
    decorations,
    write(text: string) {
      lines.push(text);
      for (const cb of writeListeners) cb();
    },
  };
}

const config = (): HighlighterConfig => ({
  settings: { ...DEFAULT_HIGHLIGHT_SETTINGS },
  profileId: "common",
  colors: {
    error: "#ff0000",
    warning: "#ffff00",
    success: "#00ff00",
    info: "#0000ff",
    debug: "#888888",
    ip: "#00ffff",
    mac: "#ff00ff",
    command: "#ffffff",
  },
});

/** Real matching, answered after `delayMs`. */
function slowMatcher(delayMs: number) {
  const m = {
    calls: 0,
    async match(lines: string[], rules: Parameters<Matcher["match"]>[1]) {
      m.calls++;
      await sleep(delayMs);
      return matchLines(lines, rules);
    },
  };
  return m;
}

let highlighter: TerminalHighlighter | null = null;
afterEach(() => {
  highlighter?.detach();
  highlighter = null;
});

test("highlights appear during continuous output even when the matcher is slower than the scan interval", async () => {
  const t = fakeTerminal(["boot"]);
  const matcher = slowMatcher(200);
  highlighter = new TerminalHighlighter(t.term, config, { matcher });
  highlighter.attach();
  // tail -f: a new line every 40 ms, for longer than several matcher round trips
  for (let i = 0; i < 18; i++) {
    t.write(`line ${i} error`);
    await sleep(40);
  }
  expect(t.decorations.length).toBeGreaterThan(0);
});

test("a matcher that keeps failing is retried with growing gaps, not every scan interval", async () => {
  const t = fakeTerminal(["an error here"]);
  const matcher = {
    calls: 0,
    async match() {
      matcher.calls++;
      return null;
    },
  };
  highlighter = new TerminalHighlighter(t.term, config, { matcher });
  highlighter.attach();
  await sleep(1000);
  // Before: a retry every 150 ms (about 7 in a second). Now 50 ms, then
  // +150, +300, +600 ms: at most 4 calls in the first second.
  expect(matcher.calls).toBeGreaterThanOrEqual(2);
  expect(matcher.calls).toBeLessThanOrEqual(4);
});

test("new output tries again after the failure retries stop", async () => {
  const t = fakeTerminal(["an error here"]);
  let fail = true;
  const matcher = {
    calls: 0,
    async match(lines: string[], rules: Parameters<Matcher["match"]>[1]) {
      matcher.calls++;
      return fail ? null : matchLines(lines, rules);
    },
  };
  highlighter = new TerminalHighlighter(t.term, config, { matcher });
  highlighter.attach();
  await sleep(120);
  fail = false;
  t.write("another error");
  await sleep(250);
  expect(t.decorations.length).toBeGreaterThan(0);
});

test("pausing or resuming a rule drops cached spans and rescans", async () => {
  const t = fakeTerminal(["an error here"]);
  const listeners = new Set<() => void>();
  const matcher = {
    calls: 0,
    async match(lines: string[], rules: Parameters<Matcher["match"]>[1]) {
      matcher.calls++;
      return matchLines(lines, rules);
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  highlighter = new TerminalHighlighter(t.term, config, { matcher });
  highlighter.attach();
  await sleep(120);
  expect(matcher.calls).toBe(1);
  // Text is cached, so a plain rescan would not ask the matcher again.
  for (const listener of listeners) listener();
  await sleep(60);
  expect(matcher.calls).toBe(2);
  highlighter.detach();
  highlighter = null;
  expect(listeners.size).toBe(0);
});

test("a terminal has at most one matcher request in flight, so a slow matcher's queue does not grow", async () => {
  const t = fakeTerminal(["boot"]);
  let inFlight = 0;
  let maxInFlight = 0;
  const matcher = {
    async match(lines: string[], rules: Parameters<Matcher["match"]>[1]) {
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      await sleep(200);
      inFlight--;
      return matchLines(lines, rules);
    },
  };
  highlighter = new TerminalHighlighter(t.term, config, { matcher });
  highlighter.attach();
  for (let i = 0; i < 18; i++) {
    t.write(`line ${i} error`);
    await sleep(40);
  }
  expect(maxInFlight).toBe(1);
  expect(t.decorations.length).toBeGreaterThan(0);
});

test("a reply computed before a rule was resumed is not cached", async () => {
  const t = fakeTerminal(["an error here"]);
  const listeners = new Set<() => void>();
  const matcher = {
    calls: 0,
    async match(lines: string[], rules: Parameters<Matcher["match"]>[1]) {
      matcher.calls++;
      if (matcher.calls === 1) {
        // the rule set changes while this request runs
        await sleep(30);
        for (const listener of listeners) listener();
        await sleep(30);
      }
      return matchLines(lines, rules);
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  highlighter = new TerminalHighlighter(t.term, config, { matcher });
  highlighter.attach();
  await sleep(300);
  // the first reply was stale, so the same text is matched again
  expect(matcher.calls).toBe(2);
});

test("any change to the highlight settings resumes paused rules, other changes do not", () => {
  const store = createStore(() => ({
    themeId: "a",
    highlight: { ...DEFAULT_HIGHLIGHT_SETTINGS },
  }));
  let resumed = 0;
  const stop = resumePausedRulesOnSettingsChange(store, { resumeAll: () => resumed++ });
  store.setState({ themeId: "b" });
  expect(resumed).toBe(0);
  store.setState((s) => ({ highlight: { ...s.highlight, enabled: false } }));
  expect(resumed).toBe(1);
  // e.g. "Reset to defaults", which writes the store directly
  store.setState({ highlight: { ...DEFAULT_HIGHLIGHT_SETTINGS } });
  expect(resumed).toBe(2);
  stop();
  store.setState({ highlight: { ...DEFAULT_HIGHLIGHT_SETTINGS } });
  expect(resumed).toBe(2);
});
