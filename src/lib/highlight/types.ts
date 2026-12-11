// Shared types for profile-driven terminal highlighting.

export type ColorToken =
  | "error"
  | "warning"
  | "success"
  | "info"
  | "debug"
  | "ip"
  | "mac"
  | "command";

export type ColorRef = ColorToken | `#${string}`;

export interface RuleDef {
  id: string;
  name?: string;
  /** JS regex source. Exactly one of `pattern` / `words`. */
  pattern?: string;
  /** Literal whole words, compiled to `\b(?:w1|w2)\b`. */
  words?: string[];
  /** Subset of `i`, `u`. `g`/`d` are added internally. */
  flags?: string;
  /** Capture group to colour (default 0 = whole match). */
  group?: number;
  color: ColorRef;
  background?: ColorRef;
  bold?: boolean;
  underline?: boolean;
  /** 0–100, default 50. Higher wins on overlap. */
  priority?: number;
  enabled?: boolean;
  /** Sample text this rule highlights, shown in Settings instead of the regex. */
  examples?: string[];
}

export interface ProfileDef {
  id: string;
  name: string;
  extends?: string;
  /** Inherited rule ids (`profileId/ruleId`) to turn off. */
  disable?: string[];
  rules: RuleDef[];
}

export interface ProfileFile {
  format: "termimus-highlight";
  version: 1;
  profiles: ProfileDef[];
}

/** Serialisable rule sent to the matcher worker. */
export interface MatchRule {
  id: string;
  source: string;
  flags: string;
  group: number;
  priority: number;
  order: number;
}

/** UTF-16 offsets into a logical line. */
export interface Span {
  start: number;
  end: number;
  ruleId: string;
}
