// Pure line matcher: no DOM, no xterm. Runs in the matcher worker.
import type { MatchRule, Span } from "./types";

const MAX_MATCHES_PER_RULE = 200;
const REGEX_CACHE_LIMIT = 256;

const regexCache = new Map<string, RegExp>();

/** Whether this runtime has the regex `d` flag (match indices, Safari 15+). */
export const SUPPORTS_INDICES = (() => {
  try {
    new RegExp("", "d");
    return true;
  } catch {
    return false;
  }
})();

/**
 * Flags to compile a rule with. `d` is added only to colour a capture group,
 * so ordinary rules also work on WebViews without it; a group rule on such a
 * WebView cannot be located and gets `null` (the rule matches nothing).
 */
export function compileFlags(
  rule: Pick<MatchRule, "flags" | "group">,
  supportsIndices: boolean = SUPPORTS_INDICES
): string | null {
  const base = `${rule.flags.replace(/[gd]/g, "")}g`;
  if (rule.group === 0) return base;
  return supportsIndices ? `${base}d` : null;
}

function cached(source: string, flags: string): RegExp {
  const key = `${source}/${flags}`;
  let re = regexCache.get(key);
  if (!re) {
    re = new RegExp(source, flags);
    if (regexCache.size >= REGEX_CACHE_LIMIT) {
      const oldest = regexCache.keys().next().value;
      if (oldest !== undefined) regexCache.delete(oldest);
    }
    regexCache.set(key, re);
  }
  re.lastIndex = 0;
  return re;
}

/** Tests the one character before `index` (a whole surrogate pair with `u`). */
function precededBy(text: string, index: number, re: RegExp, unicode: boolean): boolean {
  if (index === 0) return false;
  let from = index - 1;
  if (unicode && from > 0) {
    const low = text.charCodeAt(from);
    const high = text.charCodeAt(from - 1);
    if (low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff) from--;
  }
  return re.test(text.slice(from, index));
}

function byPriority(a: MatchRule, b: MatchRule): number {
  return b.priority - a.priority || a.order - b.order;
}

/**
 * Finds non-overlapping spans in each line. Rules run in priority order
 * (desc, then `order` asc) as the outer loop, so `onRule` fires once per
 * rule per batch; a match overlapping an already claimed range on its line
 * is dropped whole.
 */
export function matchLines(
  lines: string[],
  rules: MatchRule[],
  onRule?: (ruleId: string) => void
): Span[][] {
  const claimed: Span[][] = lines.map(() => []);
  const sorted = [...rules].sort(byPriority);

  for (const rule of sorted) {
    onRule?.(rule.id);
    const flags = compileFlags(rule);
    if (flags === null) continue;
    const unicode = rule.flags.includes("u");
    let re: RegExp;
    let before: RegExp | null = null;
    try {
      re = cached(rule.source, flags);
      if (rule.notPrecededBy) {
        before = cached(`^(?:${rule.notPrecededBy})$`, rule.flags.replace(/[gd]/g, ""));
      }
    } catch {
      continue; // invalid patterns match nothing
    }
    lines.forEach((text, i) => {
      const lineClaims = claimed[i];
      re.lastIndex = 0;
      let found = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        if (m[0].length === 0) {
          re.lastIndex++;
          continue;
        }
        if (before && precededBy(text, m.index, before, unicode)) {
          // Same result as a lookbehind: try again one position further on.
          re.lastIndex = m.index + 1;
          continue;
        }
        let start = m.index;
        let end = m.index + m[0].length;
        if (rule.group !== 0) {
          const range = m.indices?.[rule.group];
          if (!range) continue;
          [start, end] = range;
        }
        if (end <= start) continue;
        if (lineClaims.some((c) => start < c.end && end > c.start)) continue;
        lineClaims.push({ start, end, ruleId: rule.id });
        if (++found >= MAX_MATCHES_PER_RULE) break;
      }
    });
  }

  return claimed.map((spans) => spans.sort((a, b) => a.start - b.start));
}

/** `matchLines` for a single line. */
export function matchLine(
  text: string,
  rules: MatchRule[],
  onRule?: (ruleId: string) => void
): Span[] {
  return matchLines([text], rules, onRule)[0];
}
