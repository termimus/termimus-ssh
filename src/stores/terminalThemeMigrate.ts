// Persisted-state migration for useTerminalThemeStore. Kept free of
// Zustand/React so it can be unit-tested.

export interface HighlightSettings {
  enabled: boolean;
  /** Leave text that a program already coloured as is. */
  keepExistingColors: boolean;
  /** Also highlight in the alternate screen (vim, less, htop). */
  inAltScreen: boolean;
  /** Qualified ids (`profile/rule`) of built-in rules turned off. */
  disabledBuiltinRules: string[];
}

export const DEFAULT_HIGHLIGHT_SETTINGS: Readonly<HighlightSettings> = Object.freeze({
  enabled: true,
  keepExistingColors: true,
  inAltScreen: false,
  disabledBuiltinRules: Object.freeze([]) as unknown as string[],
});

export function defaultHighlightSettings(): HighlightSettings {
  return { ...DEFAULT_HIGHLIGHT_SETTINGS, disabledBuiltinRules: [] };
}

/** v1 per-category toggles → built-in rule ids in the `common` profile. */
const V1_KEY_TO_RULES: Record<string, string[]> = {
  error: ["common/error"],
  warning: ["common/warning"],
  success: ["common/success"],
  info: ["common/info"],
  debug: ["common/debug"],
  mac: ["common/mac"],
  ip: ["common/ipv4", "common/ipv6"],
};

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function migrateTerminalThemeState(persisted: unknown, version: number): unknown {
  const state: Record<string, unknown> = isObject(persisted) ? { ...persisted } : {};
  if (version >= 2) return persisted;

  const highlight = defaultHighlightSettings();
  const old = state.highlight;
  if (isObject(old)) {
    for (const [key, rules] of Object.entries(V1_KEY_TO_RULES)) {
      if (old[key] === false) highlight.disabledBuiltinRules.push(...rules);
    }
  }
  state.highlight = highlight;
  return state;
}
