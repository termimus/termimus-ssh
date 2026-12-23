import { test, expect } from "bun:test";
import { parseProfileFile, ruleSource, validateRule } from "./schema";

const rule = (over: Record<string, unknown> = {}) => ({
  id: "r",
  pattern: "x",
  color: "error",
  ...over,
});

const file = (rules: unknown[] = [rule()], over: Record<string, unknown> = {}) => ({
  format: "termimus-highlight",
  version: 1,
  profiles: [{ id: "p", name: "P", rules }],
  ...over,
});

function expectError(input: unknown) {
  const res = parseProfileFile(input);
  expect(res.ok).toBe(false);
  if (res.ok) throw new Error("unreachable");
  return res.error;
}

test("accepts a minimal valid file", () => {
  const res = parseProfileFile(file());
  expect(res.ok).toBe(true);
  if (res.ok) expect(res.file.profiles[0].rules[0].id).toBe("r");
});

test("rejects wrong format or version", () => {
  expect(expectError(file(undefined, { format: "other" })).message).toMatch(/format/i);
  expect(expectError(file(undefined, { version: 2 })).message).toMatch(/version/i);
});

test("rejects rule with both or neither pattern and words", () => {
  expect(expectError(file([rule({ words: ["a"] })])).ruleIndex).toBe(0);
  expect(expectError(file([{ id: "r", color: "error" }])).ruleIndex).toBe(0);
});

test("a pattern that does not compile is reported as a regex error", () => {
  expect(validateRule(rule({ pattern: "(" }))?.kind).toBe("regex");
  expect(validateRule(rule({ color: "red" }))?.kind).toBeUndefined();
});

test("skips only a rule whose pattern does not compile, and names it", () => {
  // e.g. a regex feature an older system WebView rejects
  const input = file([rule({ id: "bad", pattern: "(" }), rule({ id: "ok" })]);
  const res = parseProfileFile(input);
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error("unreachable");
  expect(res.file.profiles[0].rules.map((r) => r.id)).toEqual(["ok"]);
  expect(res.skipped).toHaveLength(1);
  expect(res.skipped[0].profileIndex).toBe(0);
  expect(res.skipped[0].ruleIndex).toBe(0);
  expect(res.skipped[0].message).toContain("bad");
  // the input object is not modified
  expect(input.profiles[0].rules).toHaveLength(2);
});

test("a duplicate id still fails the file even if the rule would be skipped", () => {
  expect(expectError(file([rule({ pattern: "(" }), rule()])).ruleIndex).toBe(1);
});

test("notPrecededBy must be a pattern for one character", () => {
  expect(validateRule(rule({ notPrecededBy: "[\\w.]" }))).toBeNull();
  expect(validateRule(rule({ notPrecededBy: "" }))).not.toBeNull();
  expect(validateRule(rule({ notPrecededBy: 1 }))).not.toBeNull();
  expect(validateRule(rule({ notPrecededBy: "x".repeat(101) }))).not.toBeNull();
  expect(validateRule(rule({ notPrecededBy: "[" }))?.kind).toBe("regex");
});

test("rejects empty-only pattern", () => {
  expect(validateRule(rule({ pattern: "a*" }))).not.toBeNull();
  expect(validateRule(rule({ pattern: "(?=y)?" }))).not.toBeNull();
  expect(validateRule(rule({ pattern: "^" }))).not.toBeNull();
  expect(validateRule(rule({ pattern: "\\d*" }))).toBeNull();
});

test("rejects bad colour, accepts hex and tokens", () => {
  expect(validateRule(rule({ color: "red" }))).not.toBeNull();
  expect(validateRule(rule({ color: "#12345" }))).not.toBeNull();
  expect(validateRule(rule({ background: "nope" }))).not.toBeNull();
  expect(validateRule(rule({ color: "#a1b2c3" }))).toBeNull();
  expect(validateRule(rule({ color: "ip" }))).toBeNull();
});

test("rejects bad flags, priority and group", () => {
  expect(validateRule(rule({ flags: "g" }))).not.toBeNull();
  expect(validateRule(rule({ flags: "iu" }))).toBeNull();
  expect(validateRule(rule({ priority: 101 }))).not.toBeNull();
  expect(validateRule(rule({ priority: 1.5 }))).not.toBeNull();
  expect(validateRule(rule({ group: -1 }))).not.toBeNull();
});

test("rejects duplicate rule ids and duplicate profile ids", () => {
  expect(expectError(file([rule(), rule()])).ruleIndex).toBe(1);
  const dupProfiles = {
    format: "termimus-highlight",
    version: 1,
    profiles: [
      { id: "p", name: "P", rules: [] },
      { id: "p", name: "Q", rules: [] },
    ],
  };
  expect(expectError(dupProfiles).profileIndex).toBe(1);
});

test("enforces limits", () => {
  const many = Array.from({ length: 201 }, (_, i) => rule({ id: `r${i}` }));
  expect(expectError(file(many)).message).toMatch(/200/);
  expect(validateRule(rule({ pattern: "x".repeat(1001) }))).not.toBeNull();
  expect(validateRule(rule({ id: "i".repeat(101) }))).not.toBeNull();
  const res = parseProfileFile(file(), { sizeBytes: 2 * 1024 * 1024 + 1 });
  expect(res.ok).toBe(false);
});

test("ignores unknown fields", () => {
  const input = file([rule({ foo: 1 })], { extra: true });
  (input.profiles[0] as Record<string, unknown>).bar = "x";
  expect(parseProfileFile(input).ok).toBe(true);
});

test("ruleSource escapes words", () => {
  expect(ruleSource({ id: "w", words: ["a.b", "c+"], color: "error" })).toBe(
    "\\b(?:a\\.b|c\\+)\\b"
  );
  expect(ruleSource({ id: "p", pattern: "x+", color: "error" })).toBe("x+");
});

test("examples must be a short list of non-empty text", () => {
  expect(validateRule(rule({ examples: ["x", "xx"] }))).toBeNull();
  expect(validateRule(rule({ examples: "x" }))).not.toBeNull();
  expect(validateRule(rule({ examples: [""] }))).not.toBeNull();
  expect(validateRule(rule({ examples: [1] }))).not.toBeNull();
  expect(validateRule(rule({ examples: Array(11).fill("x") }))).not.toBeNull();
});
