import { test, expect } from "bun:test";
import {
  migrateTerminalThemeState,
  DEFAULT_HIGHLIGHT_SETTINGS,
} from "./terminalThemeMigrate";

type State = { themeId?: string; font?: unknown; highlight: typeof DEFAULT_HIGHLIGHT_SETTINGS };

test("v1 toggles become disabled built-in rules", () => {
  const font = { fontSize: 14 };
  const out = migrateTerminalThemeState(
    {
      themeId: "nord",
      font,
      highlight: { ip: false, debug: false, error: true, warning: true },
    },
    1
  ) as State;
  expect(new Set(out.highlight.disabledBuiltinRules)).toEqual(
    new Set(["common/ipv4", "common/ipv6", "common/debug"])
  );
  expect(out.highlight.enabled).toBe(true);
  expect(out.highlight.keepExistingColors).toBe(true);
  expect(out.highlight.inAltScreen).toBe(false);
  expect(out.themeId).toBe("nord");
  expect(out.font).toBe(font);
});

test("v1 without highlight gets defaults", () => {
  const out = migrateTerminalThemeState({ themeId: "nord" }, 1) as State;
  expect(out.highlight).toEqual(DEFAULT_HIGHLIGHT_SETTINGS);
});

test("v1 with a broken highlight value gets defaults", () => {
  for (const bad of [null, "x", 3, [true]]) {
    const out = migrateTerminalThemeState({ highlight: bad }, 1) as State;
    expect(out.highlight).toEqual(DEFAULT_HIGHLIGHT_SETTINGS);
  }
});

test("missing persisted state gets defaults", () => {
  const out = migrateTerminalThemeState(undefined, 1) as State;
  expect(out.highlight).toEqual(DEFAULT_HIGHLIGHT_SETTINGS);
});

test("v2 state passes through", () => {
  const v2 = {
    themeId: "nord",
    highlight: { ...DEFAULT_HIGHLIGHT_SETTINGS, disabledBuiltinRules: ["common/mac"] },
  };
  expect(migrateTerminalThemeState(v2, 2)).toEqual(v2);
});

test("defaults are not shared between migrations", () => {
  const a = migrateTerminalThemeState(undefined, 1) as State;
  a.highlight.disabledBuiltinRules.push("x");
  expect(DEFAULT_HIGHLIGHT_SETTINGS.disabledBuiltinRules).toEqual([]);
});
