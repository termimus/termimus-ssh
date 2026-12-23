export const TERMINAL_FONT_FAMILIES = [
  "'JetBrains Mono', 'Symbols Nerd Font Mono', 'Symbols Nerd Font', 'Fira Code', monospace",
  "'Fira Code', 'Symbols Nerd Font Mono', 'Symbols Nerd Font', 'JetBrains Mono', monospace",
  "'Ubuntu Mono', 'DejaVu Sans Mono', 'Symbols Nerd Font Mono', 'Symbols Nerd Font', monospace",
  "Consolas, 'Symbols Nerd Font Mono', 'Symbols Nerd Font', 'JetBrains Mono', monospace",
  "Menlo, Monaco, 'Symbols Nerd Font Mono', 'Symbols Nerd Font', 'JetBrains Mono', monospace",
] as const;

export const TERMINAL_FONT_LABELS = [
  "JetBrains Mono (Bundled)",
  "Fira Code (Bundled)",
  "Ubuntu / DejaVu Mono (Linux)",
  "Consolas (Windows)",
  "Menlo / Monaco (macOS)",
] as const;

/** The first family of a CSS font stack, unquoted. */
export function primaryFontFamily(stack: string): string {
  const quoted = /^\s*(['"])((?:\\.|(?!\1).)*)\1/.exec(stack);
  if (quoted) return quoted[2].replace(/\\(.)/g, "$1");
  return stack.split(",")[0].trim();
}

/** Font stack for an installed font, falling back to the bundled ones. */
export function systemFontStack(name: string): string {
  const escaped = name.replace(/[\\']/g, "\\$&");
  return `'${escaped}', 'Symbols Nerd Font Mono', 'Symbols Nerd Font', 'JetBrains Mono', monospace`;
}

/**
 * Maps a stored stack to the current preset with the same primary font, since
 * older versions saved the presets with other fallbacks. Other stacks are kept.
 */
export function normalizeFontFamily(family?: string): string {
  if (!family) return TERMINAL_FONT_FAMILIES[0];
  const primary = primaryFontFamily(family);
  return TERMINAL_FONT_FAMILIES.find((f) => primaryFontFamily(f) === primary) ?? family;
}

/**
 * Picker options: the presets, then the installed fonts. A selected font that
 * is not installed here stays listed, so the picker never shows an empty value.
 */
export function terminalFontOptions(
  installed: readonly string[],
  selected: string
): { value: string; label: string }[] {
  const presets = TERMINAL_FONT_FAMILIES.map((value, i) => ({
    value: value as string,
    label: TERMINAL_FONT_LABELS[i] as string,
  }));
  const system = installed
    .map((name) => ({ value: normalizeFontFamily(systemFontStack(name)), label: name }))
    .filter((o) => !presets.some((p) => p.value === o.value));
  const options = [...presets, ...system];
  if (!options.some((o) => o.value === selected)) {
    options.push({ value: selected, label: primaryFontFamily(selected) });
  }
  return options;
}
