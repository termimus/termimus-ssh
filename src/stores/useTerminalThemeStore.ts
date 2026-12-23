import { create } from "zustand";
import { persist } from "zustand/middleware";
import {
  DEFAULT_TERMINAL_THEME_ID,
  getTerminalTheme,
  type TerminalTheme,
} from "../lib/terminalThemes";
import type { TerminalEffectSettings } from "../lib/terminalEffects";
import {
  defaultHighlightSettings,
  migrateTerminalThemeState,
  type HighlightSettings,
} from "./terminalThemeMigrate";

export {
  DEFAULT_HIGHLIGHT_SETTINGS,
  type HighlightSettings,
} from "./terminalThemeMigrate";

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

export type TerminalCursorStyle = "bar" | "block" | "underline";

export interface TerminalFontSettings {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  cursorStyle: TerminalCursorStyle;
  cursorBlink: boolean;
}

export const DEFAULT_TERMINAL_FONT: TerminalFontSettings = {
  fontFamily: TERMINAL_FONT_FAMILIES[0],
  fontSize: 13.5,
  lineHeight: 1.35,
  cursorStyle: "bar",
  cursorBlink: true,
};

export const DEFAULT_TERMINAL_EFFECTS: TerminalEffectSettings = {
  cursorWarp: false,
  copyShine: false,
};

interface TerminalThemeState {
  themeId: string;
  font: TerminalFontSettings;
  effects: TerminalEffectSettings;
  highlight: HighlightSettings;

  setThemeId: (id: string) => void;
  setFont: (patch: Partial<TerminalFontSettings>) => void;
  setEffects: (patch: Partial<TerminalEffectSettings>) => void;
  setHighlightSettings: (
    patch: Partial<Omit<HighlightSettings, "disabledBuiltinRules">>
  ) => void;
  setBuiltinRuleEnabled: (qualifiedId: string, enabled: boolean) => void;
  resetDefaults: () => void;
  /** Resolved theme object for the current themeId (falls back to default). */
  getTheme: () => TerminalTheme;
}

export function normalizeFontFamily(family?: string): string {
  if (!family) return TERMINAL_FONT_FAMILIES[0];
  if (family.includes("Fira Code") && family.startsWith("'Fira Code'")) {
    return TERMINAL_FONT_FAMILIES[1];
  }
  if (family.includes("Ubuntu") || family.includes("DejaVu")) {
    return TERMINAL_FONT_FAMILIES[2];
  }
  if (family.includes("Consolas") && family.startsWith("Consolas")) {
    return TERMINAL_FONT_FAMILIES[3];
  }
  if (family.includes("Menlo") && family.startsWith("Menlo")) {
    return TERMINAL_FONT_FAMILIES[4];
  }
  if (family.includes("JetBrains Mono")) {
    return TERMINAL_FONT_FAMILIES[0];
  }
  return family;
}

function clampFont(patch: Partial<TerminalFontSettings>): Partial<TerminalFontSettings> {
  const out = { ...patch };
  if (out.fontFamily !== undefined) {
    out.fontFamily = normalizeFontFamily(out.fontFamily);
  }
  if (out.fontSize !== undefined) {
    out.fontSize = Math.min(Math.max(out.fontSize, 9), 24);
  }
  if (out.lineHeight !== undefined) {
    out.lineHeight = Math.min(Math.max(out.lineHeight, 1.0), 1.8);
  }
  return out;
}

export const useTerminalThemeStore = create<TerminalThemeState>()(
  persist(
    (set, get) => ({
      themeId: DEFAULT_TERMINAL_THEME_ID,
      font: { ...DEFAULT_TERMINAL_FONT },
      effects: { ...DEFAULT_TERMINAL_EFFECTS },
      highlight: defaultHighlightSettings(),

      setThemeId: (id) => set({ themeId: id }),
      setFont: (patch) =>
        set((s) => ({ font: { ...s.font, ...clampFont(patch) } })),
      setEffects: (patch) => set((s) => ({ effects: { ...s.effects, ...patch } })),
      setHighlightSettings: (patch) =>
        set((s) => ({ highlight: { ...s.highlight, ...patch } })),
      setBuiltinRuleEnabled: (qualifiedId, enabled) =>
        set((s) => {
          const rest = s.highlight.disabledBuiltinRules.filter((id) => id !== qualifiedId);
          return {
            highlight: {
              ...s.highlight,
              disabledBuiltinRules: enabled ? rest : [...rest, qualifiedId],
            },
          };
        }),
      resetDefaults: () =>
        set({
          themeId: DEFAULT_TERMINAL_THEME_ID,
          font: { ...DEFAULT_TERMINAL_FONT },
          effects: { ...DEFAULT_TERMINAL_EFFECTS },
          highlight: defaultHighlightSettings(),
        }),
      getTheme: () => getTerminalTheme(get().themeId),
    }),
    {
      name: "termimus_terminal_theme",
      version: 2,
      migrate: (persisted, version) =>
        migrateTerminalThemeState(persisted, version) as TerminalThemeState,
    }
  )
);
