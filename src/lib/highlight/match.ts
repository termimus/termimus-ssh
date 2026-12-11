// Pure line matcher: no DOM, no xterm. Runs in the matcher worker.
import type { MatchRule, Span } from "./types";

const MAX_MATCHES_PER_RULE = 200;
const REGEX_CACHE_LIMIT = 256;

const regexCache = new Map<string, RegExp>();

function compile(rule: MatchRule): RegExp {
  const flags = `${rule.flags.replace(/[gd]/g, "")}gd`;
  const key = `${rule.source}/${flags}`;
  let re = regexCache.get(key);
  if (!re) {
    re = new RegExp(rule.source, flags);
    if (regexCache.size >= REGEX_CACHE_LIMIT) {
      const oldest = regexCache.keys().next().value;
      if (oldest !== undefined) regexCache.delete(oldest);
    }
    regexCache.set(key, re);
  }
  re.lastIndex = 0;
  return re;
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
    let re: RegExp;
    try {
      re = compile(rule);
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
        const range = m.indices?.[rule.group];
        if (!range) continue;
        const [start, end] = range;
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
