import { test, expect } from "bun:test";
import { resolveProfile, toMatchRules } from "./resolve";
import type { ProfileDef } from "./types";

const p = (id: string, rules: string[], over: Partial<ProfileDef> = {}): ProfileDef => ({
  id,
  name: id,
  rules: rules.map((r) => ({ id: r, pattern: r, color: "error" })),
  ...over,
});

const reg = (...ps: ProfileDef[]) => new Map(ps.map((x) => [x.id, x]));

test("child extends parent: parent rules first, qualified ids", () => {
  const registry = reg(p("base", ["a", "b"]), p("child", ["c"], { extends: "base" }));
  expect(resolveProfile("child", registry, new Set()).map((r) => r.qualifiedId)).toEqual([
    "base/a",
    "base/b",
    "child/c",
  ]);
});

test("disable removes an inherited rule", () => {
  const registry = reg(
    p("base", ["a", "b"]),
    p("child", ["c"], { extends: "base", disable: ["base/a"] })
  );
  expect(resolveProfile("child", registry, new Set()).map((r) => r.qualifiedId)).toEqual([
    "base/b",
    "child/c",
  ]);
});

test("disabled set and enabled:false remove rules", () => {
  const base = p("base", ["a", "b"]);
  base.rules[1].enabled = false;
  const registry = reg(base, p("child", ["c"], { extends: "base" }));
  expect(
    resolveProfile("child", registry, new Set(["child/c"])).map((r) => r.qualifiedId)
  ).toEqual(["base/a"]);
});

test("extends cycle throws", () => {
  const registry = reg(p("a", [], { extends: "b" }), p("b", [], { extends: "a" }));
  expect(() => resolveProfile("a", registry, new Set())).toThrow("extends cycle");
});

test("extends deeper than 4 throws", () => {
  const registry = reg(
    p("p0", []),
    p("p1", [], { extends: "p0" }),
    p("p2", [], { extends: "p1" }),
    p("p3", [], { extends: "p2" }),
    p("p4", [], { extends: "p3" }),
    p("p5", [], { extends: "p4" })
  );
  expect(() => resolveProfile("p4", registry, new Set())).not.toThrow();
  expect(() => resolveProfile("p5", registry, new Set())).toThrow("extends too deep");
});

test("unknown profile resolves to no rules", () => {
  expect(resolveProfile("nope", reg(), new Set())).toEqual([]);
});

test("toMatchRules uses qualified ids, order, defaults", () => {
  const registry = reg(p("base", ["a"]));
  const rules = resolveProfile("base", registry, new Set());
  rules[0].flags = "i";
  expect(toMatchRules(rules)).toEqual([
    { id: "base/a", source: "a", flags: "i", group: 0, priority: 50, order: 0 },
  ]);
});
