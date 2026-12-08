// Validation for highlight profile files. Hand-written on purpose: the
// format is small and errors must name the offending profile/rule.
import type { ColorToken, ProfileDef, ProfileFile, RuleDef } from "./types";

export type SchemaError = {
  profileIndex?: number;
  ruleIndex?: number;
  message: string;
};

export const PROFILE_FORMAT = "termimus-highlight";
export const PROFILE_VERSION = 1;
export const LIMITS = {
  fileBytes: 2 * 1024 * 1024,
  profiles: 100,
  rulesPerProfile: 200,
  patternChars: 1000,
  idChars: 100,
  examples: 10,
} as const;

const COLOR_TOKENS: ReadonlySet<ColorToken> = new Set<ColorToken>([
  "error",
  "warning",
  "success",
  "info",
  "debug",
  "ip",
  "mac",
  "command",
]);

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isColor(v: unknown): boolean {
  return (
    typeof v === "string" &&
    (COLOR_TOKENS.has(v as ColorToken) || HEX_RE.test(v))
  );
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

/** Regex source for a rule: `pattern` as-is or escaped `words`. */
export function ruleSource(rule: RuleDef): string {
  if (rule.words) {
    return `\\b(?:${rule.words.map(escapeRegex).join("|")})\\b`;
  }
  return rule.pattern ?? "";
}

/** Validates one rule (shape + compiles the regex). */
export function validateRule(input: unknown): SchemaError | null {
  if (!isObject(input)) return { message: "Rule must be an object" };
  const r = input;
  if (typeof r.id !== "string" || r.id.trim() === "") {
    return { message: "Rule id is required" };
  }
  if (r.id.length > LIMITS.idChars) {
    return { message: `Rule id is longer than ${LIMITS.idChars} characters` };
  }
  if (r.name !== undefined && typeof r.name !== "string") {
    return { message: `Rule "${r.id}": name must be text` };
  }
  const hasPattern = r.pattern !== undefined;
  const hasWords = r.words !== undefined;
  if (hasPattern === hasWords) {
    return { message: `Rule "${r.id}": set exactly one of pattern or words` };
  }
  if (hasPattern) {
    if (typeof r.pattern !== "string" || r.pattern === "") {
      return { message: `Rule "${r.id}": pattern must be non-empty text` };
    }
    if (r.pattern.length > LIMITS.patternChars) {
      return {
        message: `Rule "${r.id}": pattern is longer than ${LIMITS.patternChars} characters`,
      };
    }
  } else {
    if (
      !Array.isArray(r.words) ||
      r.words.length === 0 ||
      r.words.some((w) => typeof w !== "string" || w === "")
    ) {
      return { message: `Rule "${r.id}": words must be a list of non-empty text` };
    }
  }
  if (r.flags !== undefined) {
    if (typeof r.flags !== "string" || !/^[iu]*$/.test(r.flags)) {
      return { message: `Rule "${r.id}": flags may only contain i and u` };
    }
  }
  if (r.group !== undefined) {
    if (!Number.isInteger(r.group) || (r.group as number) < 0) {
      return { message: `Rule "${r.id}": group must be a whole number ≥ 0` };
    }
  }
  if (r.priority !== undefined) {
    const p = r.priority as number;
    if (!Number.isInteger(p) || p < 0 || p > 100) {
      return { message: `Rule "${r.id}": priority must be a whole number 0–100` };
    }
  }
  if (!isColor(r.color)) {
    return { message: `Rule "${r.id}": color must be a theme colour name or #rrggbb` };
  }
  if (r.background !== undefined && !isColor(r.background)) {
    return { message: `Rule "${r.id}": background must be a theme colour name or #rrggbb` };
  }
  if (r.examples !== undefined) {
    if (
      !Array.isArray(r.examples) ||
      r.examples.length > LIMITS.examples ||
      r.examples.some((e) => typeof e !== "string" || e === "")
    ) {
      return {
        message: `Rule "${r.id}": examples must be a list of up to ${LIMITS.examples} non-empty texts`,
      };
    }
  }
  for (const key of ["bold", "underline", "enabled"] as const) {
    if (r[key] !== undefined && typeof r[key] !== "boolean") {
      return { message: `Rule "${r.id}": ${key} must be true or false` };
    }
  }

  const source = ruleSource(r as unknown as RuleDef);
  let re: RegExp;
  try {
    re = new RegExp(source, `${(r.flags as string | undefined) ?? ""}gd`);
  } catch (e) {
    return { message: `Rule "${r.id}": invalid pattern (${(e as Error).message})` };
  }
  // A pattern that matches the empty string and nothing else would only
  // ever produce zero-width matches: reject it.
  re.lastIndex = 0;
  const matchesEmpty = re.exec("") !== null;
  if (matchesEmpty) {
    const probe = "x y 1";
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    let nonEmpty = false;
    while ((m = re.exec(probe)) !== null) {
      if (m[0].length > 0) {
        nonEmpty = true;
        break;
      }
      re.lastIndex++;
    }
    if (!nonEmpty) {
      return { message: `Rule "${r.id}": pattern only matches empty text` };
    }
  }
  if (r.group !== undefined) {
    const groups = new RegExp(`${source}|`).exec("")!.length - 1;
    if ((r.group as number) > groups) {
      return { message: `Rule "${r.id}": pattern has no group ${r.group}` };
    }
  }
  return null;
}

function validateProfile(input: unknown, profileIndex: number): SchemaError | null {
  if (!isObject(input)) return { profileIndex, message: "Profile must be an object" };
  const p = input;
  if (typeof p.id !== "string" || p.id.trim() === "" || p.id.length > LIMITS.idChars) {
    return { profileIndex, message: "Profile id is required (up to 100 characters)" };
  }
  if (typeof p.name !== "string" || p.name.trim() === "") {
    return { profileIndex, message: `Profile "${p.id}": name is required` };
  }
  if (p.extends !== undefined && (typeof p.extends !== "string" || p.extends === "")) {
    return { profileIndex, message: `Profile "${p.id}": extends must be a profile id` };
  }
  if (
    p.disable !== undefined &&
    (!Array.isArray(p.disable) || p.disable.some((d) => typeof d !== "string"))
  ) {
    return { profileIndex, message: `Profile "${p.id}": disable must be a list of rule ids` };
  }
  if (!Array.isArray(p.rules)) {
    return { profileIndex, message: `Profile "${p.id}": rules must be a list` };
  }
  if (p.rules.length > LIMITS.rulesPerProfile) {
    return {
      profileIndex,
      message: `Profile "${p.id}": more than ${LIMITS.rulesPerProfile} rules`,
    };
  }
  const seen = new Set<string>();
  for (let ruleIndex = 0; ruleIndex < p.rules.length; ruleIndex++) {
    const err = validateRule(p.rules[ruleIndex]);
    if (err) {
      return { profileIndex, ruleIndex, message: `Rule ${ruleIndex + 1}: ${err.message}` };
    }
    const id = (p.rules[ruleIndex] as RuleDef).id;
    if (seen.has(id)) {
      return { profileIndex, ruleIndex, message: `Rule ${ruleIndex + 1}: duplicate id "${id}"` };
    }
    seen.add(id);
  }
  return null;
}

/** Parses and validates a profile file. Unknown fields are ignored. */
export function parseProfileFile(
  input: unknown,
  opts: { sizeBytes?: number } = {}
): { ok: true; file: ProfileFile } | { ok: false; error: SchemaError } {
  if (opts.sizeBytes !== undefined && opts.sizeBytes > LIMITS.fileBytes) {
    return { ok: false, error: { message: "File is larger than 2 MiB" } };
  }
  if (!isObject(input)) {
    return { ok: false, error: { message: "File must be a JSON object" } };
  }
  if (input.format !== PROFILE_FORMAT) {
    return { ok: false, error: { message: `Unknown format (expected "${PROFILE_FORMAT}")` } };
  }
  if (input.version !== PROFILE_VERSION) {
    return {
      ok: false,
      error: { message: `Unsupported version ${String(input.version)} (expected ${PROFILE_VERSION})` },
    };
  }
  if (!Array.isArray(input.profiles)) {
    return { ok: false, error: { message: "profiles must be a list" } };
  }
  if (input.profiles.length > LIMITS.profiles) {
    return { ok: false, error: { message: `More than ${LIMITS.profiles} profiles` } };
  }
  const ids = new Set<string>();
  for (let i = 0; i < input.profiles.length; i++) {
    const err = validateProfile(input.profiles[i], i);
    if (err) return { ok: false, error: err };
    const id = (input.profiles[i] as ProfileDef).id;
    if (ids.has(id)) {
      return { ok: false, error: { profileIndex: i, message: `Duplicate profile id "${id}"` } };
    }
    ids.add(id);
  }
  return { ok: true, file: input as unknown as ProfileFile };
}
