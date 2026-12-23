import { create } from "zustand";
import { persist } from "zustand/middleware";
import {
  DEFAULT_TERMINAL_THEME_ID,
  getTerminalTheme,
  type TerminalTheme,
} from "../lib/terminalThemes";
import { TERMINAL_FONT_FAMILIES, normalizeFontFamily } from "../lib/terminalFonts";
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

export type TerminalCursorStyle = "bar" | "block" | "underline";

export type TerminalFontWeight = 300 | 400 | 500;

export interface TerminalFontSettings {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  /** Weight of regular text; bold text is always 700. */
  fontWeight: TerminalFontWeight;
  cursorStyle: TerminalCursorStyle;
  cursorBlink: boolean;
}

export const DEFAULT_TERMINAL_FONT: TerminalFontSettings = {
  fontFamily: TERMINAL_FONT_FAMILIES[0],
  fontSize: 13.5,
  lineHeight: 1.35,
  fontWeight: 400,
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
  /** Draw terminals with WebGL when it is available. */
  gpuRendering: boolean;

  setThemeId: (id: string) => void;
  setFont: (patch: Partial<TerminalFontSettings>) => void;
  setEffects: (patch: Partial<TerminalEffectSettings>) => void;
  setHighlightSettings: (
    patch: Partial<Omit<HighlightSettings, "disabledBuiltinRules">>
  ) => void;
  setBuiltinRuleEnabled: (qualifiedId: string, enabled: boolean) => void;
  setGpuRendering: (enabled: boolean) => void;
  resetDefaults: () => void;
  /** Resolved theme object for the current themeId (falls back to default). */
  getTheme: () => TerminalTheme;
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
      gpuRendering: true,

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
      setGpuRendering: (enabled) => set({ gpuRendering: enabled }),
      resetDefaults: () =>
        set({
          themeId: DEFAULT_TERMINAL_THEME_ID,
          font: { ...DEFAULT_TERMINAL_FONT },
          effects: { ...DEFAULT_TERMINAL_EFFECTS },
          highlight: defaultHighlightSettings(),
          gpuRendering: true,
        }),
      getTheme: () => getTerminalTheme(get().themeId),
    }),
    {
      name: "termimus_terminal_theme",
      version: 2,
      migrate: (persisted, version) =>
        migrateTerminalThemeState(persisted, version) as TerminalThemeState,
      // Font settings saved by older versions lack the newer fields.
      merge: (persisted, current) => {
        const saved = persisted as Partial<TerminalThemeState> | undefined;
        return { ...current, ...saved, font: { ...current.font, ...saved?.font } };
      },
    }
  )
);
