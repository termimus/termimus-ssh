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
 * Finds non-overlapping spans in one logical line. Rules run in priority
 * order (desc, then `order` asc); a match overlapping an already claimed
 * range is dropped whole. `onRule` fires before each rule runs.
 */
export function matchLine(
  text: string,
  rules: MatchRule[],
  onRule?: (ruleId: string) => void
): Span[] {
  const claimed: Span[] = [];
  const sorted = [...rules].sort(byPriority);

  for (const rule of sorted) {
    onRule?.(rule.id);
    let re: RegExp;
    try {
      re = compile(rule);
    } catch {
      continue; // invalid patterns match nothing
    }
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
      if (claimed.some((c) => start < c.end && end > c.start)) continue;
      claimed.push({ start, end, ruleId: rule.id });
      if (++found >= MAX_MATCHES_PER_RULE) break;
    }
  }

  return claimed.sort((a, b) => a.start - b.start);
}
