// Resolves a profile's `extends` chain into a flat, ordered rule list.
import { ruleSource } from "./schema";
import type { MatchRule, ProfileDef, RuleDef } from "./types";

export const MAX_EXTENDS_DEPTH = 4;
const DEFAULT_PRIORITY = 50;

export interface ResolvedRule extends RuleDef {
  /** `<profileId>/<ruleId>` */
  qualifiedId: string;
}

/**
 * Parent rules come first. A profile's `disable` list and the caller's
 * `disabled` set remove rules by qualified id; `enabled: false` rules are
 * dropped. Unknown ids resolve to no rules.
 */
export function resolveProfile(
  id: string,
  registry: ReadonlyMap<string, ProfileDef>,
  disabled: ReadonlySet<string>
): ResolvedRule[] {
  const chain: ProfileDef[] = [];
  const seen = new Set<string>();
  let current = registry.get(id);
  while (current) {
    if (seen.has(current.id)) throw new Error("extends cycle");
    seen.add(current.id);
    chain.unshift(current);
    if (!current.extends) break;
    if (chain.length > MAX_EXTENDS_DEPTH) throw new Error("extends too deep");
    current = registry.get(current.extends);
  }

  const off = new Set(disabled);
  for (const profile of chain) {
    for (const d of profile.disable ?? []) off.add(d);
  }

  const out: ResolvedRule[] = [];
  for (const profile of chain) {
    for (const rule of profile.rules) {
      const qualifiedId = `${profile.id}/${rule.id}`;
      if (rule.enabled === false || off.has(qualifiedId)) continue;
      out.push({ ...rule, qualifiedId });
    }
  }
  return out;
}

export function toMatchRules(rules: ResolvedRule[]): MatchRule[] {
  return rules.map((rule, order) => ({
    id: rule.qualifiedId,
    source: ruleSource(rule),
    flags: rule.flags ?? "",
    ...(rule.notPrecededBy ? { notPrecededBy: rule.notPrecededBy } : {}),
    group: rule.group ?? 0,
    priority: rule.priority ?? DEFAULT_PRIORITY,
    order,
  }));
}
