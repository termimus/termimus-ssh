// Validation for highlight profile files. Hand-written on purpose: the
// format is small and errors must name the offending profile/rule.
import { compileFlags } from "./match";
import type { ColorToken, ProfileDef, ProfileFile, RuleDef } from "./types";

export type SchemaError = {
  profileIndex?: number;
  ruleIndex?: number;
  message: string;
  /**
   * "regex": the rule is well-formed but its pattern does not compile here
   * (possibly only on this WebView). Such a rule is skipped on its own
   * instead of failing the whole file.
   */
  kind?: "regex";
};

export const PROFILE_FORMAT = "termimus-highlight";
export const PROFILE_VERSION = 1;
export const LIMITS = {
  fileBytes: 2 * 1024 * 1024,
  profiles: 100,
  rulesPerProfile: 200,
  patternChars: 1000,
  notPrecededByChars: 100,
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
  if (r.notPrecededBy !== undefined) {
    if (
      typeof r.notPrecededBy !== "string" ||
      r.notPrecededBy === "" ||
      r.notPrecededBy.length > LIMITS.notPrecededByChars
    ) {
      return {
        message: `Rule "${r.id}": notPrecededBy must be text of up to ${LIMITS.notPrecededByChars} characters`,
      };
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
  const ruleFlags = (r.flags as string | undefined) ?? "";
  const flags = compileFlags({ flags: ruleFlags, group: (r.group as number | undefined) ?? 0 });
  if (flags === null) {
    return {
      kind: "regex",
      message: `Rule "${r.id}": colouring a capture group needs a newer system WebView`,
    };
  }
  let re: RegExp;
  try {
    re = new RegExp(source, flags);
    if (typeof r.notPrecededBy === "string") new RegExp(r.notPrecededBy, ruleFlags);
  } catch (e) {
    return { kind: "regex", message: `Rule "${r.id}": invalid pattern (${(e as Error).message})` };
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

/**
 * Validates a profile. Returns a fatal error, or the indexes of rules to
 * skip (their pattern does not compile here) with the reason for each.
 */
function validateProfile(
  input: unknown,
  profileIndex: number
): { error: SchemaError } | { skipped: Map<number, SchemaError> } {
  const fail = (error: SchemaError) => ({ error });
  if (!isObject(input)) return fail({ profileIndex, message: "Profile must be an object" });
  const p = input;
  if (typeof p.id !== "string" || p.id.trim() === "" || p.id.length > LIMITS.idChars) {
    return fail({ profileIndex, message: "Profile id is required (up to 100 characters)" });
  }
  if (typeof p.name !== "string" || p.name.trim() === "") {
    return fail({ profileIndex, message: `Profile "${p.id}": name is required` });
  }
  if (p.extends !== undefined && (typeof p.extends !== "string" || p.extends === "")) {
    return fail({ profileIndex, message: `Profile "${p.id}": extends must be a profile id` });
  }
  if (
    p.disable !== undefined &&
    (!Array.isArray(p.disable) || p.disable.some((d) => typeof d !== "string"))
  ) {
    return fail({ profileIndex, message: `Profile "${p.id}": disable must be a list of rule ids` });
  }
  if (!Array.isArray(p.rules)) {
    return fail({ profileIndex, message: `Profile "${p.id}": rules must be a list` });
  }
  if (p.rules.length > LIMITS.rulesPerProfile) {
    return fail({
      profileIndex,
      message: `Profile "${p.id}": more than ${LIMITS.rulesPerProfile} rules`,
    });
  }
  const seen = new Set<string>();
  const skipped = new Map<number, SchemaError>();
  for (let ruleIndex = 0; ruleIndex < p.rules.length; ruleIndex++) {
    const err = validateRule(p.rules[ruleIndex]);
    if (err && err.kind !== "regex") {
      return fail({ profileIndex, ruleIndex, message: `Rule ${ruleIndex + 1}: ${err.message}` });
    }
    const id = (p.rules[ruleIndex] as RuleDef).id;
    if (seen.has(id)) {
      return fail({ profileIndex, ruleIndex, message: `Rule ${ruleIndex + 1}: duplicate id "${id}"` });
    }
    seen.add(id);
    if (err) {
      skipped.set(ruleIndex, {
        profileIndex,
        ruleIndex,
        kind: "regex",
        message: err.message,
      });
    }
  }
  return { skipped };
}

/**
 * Parses and validates a profile file. Unknown fields are ignored. A rule
 * whose pattern does not compile on this runtime is left out of `file` and
 * listed in `skipped`; any other problem rejects the file.
 */
export function parseProfileFile(
  input: unknown,
  opts: { sizeBytes?: number } = {}
):
  | { ok: true; file: ProfileFile; skipped: SchemaError[] }
  | { ok: false; error: SchemaError } {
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
  const profiles: ProfileDef[] = [];
  const skipped: SchemaError[] = [];
  for (let i = 0; i < input.profiles.length; i++) {
    const res = validateProfile(input.profiles[i], i);
    if ("error" in res) return { ok: false, error: res.error };
    const profile = input.profiles[i] as ProfileDef;
    if (ids.has(profile.id)) {
      return {
        ok: false,
        error: { profileIndex: i, message: `Duplicate profile id "${profile.id}"` },
      };
    }
    ids.add(profile.id);
    skipped.push(...res.skipped.values());
    profiles.push(
      res.skipped.size === 0
        ? profile
        : { ...profile, rules: profile.rules.filter((_, r) => !res.skipped.has(r)) }
    );
  }
  return { ok: true, file: { ...(input as unknown as ProfileFile), profiles }, skipped };
}
