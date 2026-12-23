import { expect, test } from "bun:test";
import {
  TERMINAL_FONT_FAMILIES,
  normalizeFontFamily,
  primaryFontFamily,
  systemFontStack,
  terminalFontOptions,
} from "./terminalFonts";

test("stacks saved by older versions map to the current preset", () => {
  expect(normalizeFontFamily("'Fira Code', 'JetBrains Mono', monospace")).toBe(
    TERMINAL_FONT_FAMILIES[1]
  );
  expect(normalizeFontFamily("Consolas, 'JetBrains Mono', monospace")).toBe(
    TERMINAL_FONT_FAMILIES[3]
  );
});

test("an installed font is not replaced by a preset", () => {
  for (const name of ["SauceCodePro Nerd Font Mono", "DejaVu Sans Mono", "JetBrains Mono NL"]) {
    const stack = systemFontStack(name);
    expect(normalizeFontFamily(stack)).toBe(stack);
  }
});

test("quotes, commas and backslashes in a font name survive", () => {
  for (const name of ["O'Mono", "A, B Mono", "Back\\slash", 'Say "Mono"']) {
    expect(primaryFontFamily(systemFontStack(name))).toBe(name);
  }
});

test("options have unique values and keep a font that is not installed", () => {
  const missing = systemFontStack("Not Installed Mono");
  const options = terminalFontOptions(["Fira Code", "Hack"], missing);
  const values = options.map((o) => o.value);
  expect(new Set(values).size).toBe(values.length);
  expect(options.slice(TERMINAL_FONT_FAMILIES.length)).toEqual([
    { value: systemFontStack("Hack"), label: "Hack" },
    { value: missing, label: "Not Installed Mono" },
  ]);
});
