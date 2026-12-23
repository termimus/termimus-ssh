import { test, expect } from "bun:test";
import { compileFlags, matchLine, matchLines } from "./match";
import type { MatchRule } from "./types";

const r = (id: string, source: string, over: Partial<MatchRule> = {}): MatchRule => ({
  id,
  source,
  flags: "",
  group: 0,
  priority: 50,
  order: 0,
  ...over,
});

test("higher priority wins overlap", () => {
  const rules = [
    r("err", "failed.*", { priority: 50, order: 0 }),
    r("ip", "\\d+\\.\\d+\\.\\d+\\.\\d+", { priority: 60, order: 1 }),
  ];
  expect(matchLine("failed to reach 10.0.0.1", rules)).toEqual([
    { start: 16, end: 24, ruleId: "ip" },
  ]);
});

test("equal priority: earlier order wins", () => {
  const rules = [r("b", "abc", { order: 1 }), r("a", "bcd", { order: 0 })];
  expect(matchLine("abcd", rules)).toEqual([{ start: 1, end: 4, ruleId: "a" }]);
});

test("spans are sorted by start", () => {
  const rules = [r("x", "x", { priority: 10 }), r("y", "y", { priority: 90 })];
  expect(matchLine("x y x", rules).map((s) => s.start)).toEqual([0, 2, 4]);
});

test("group colours only the capture", () => {
  const rules = [r("st", "Status:\\s+(\\w+)|Other(x)?", { group: 1 })];
  expect(matchLine("Status: up", rules)).toEqual([{ start: 8, end: 10, ruleId: "st" }]);
  expect(matchLine("Other", rules)).toEqual([]);
});

test("case-insensitive flag is honoured", () => {
  expect(matchLine("ERROR", [r("e", "error", { flags: "i" })])).toHaveLength(1);
  expect(matchLine("ERROR", [r("e", "error")])).toHaveLength(0);
});

test("empty matches do not loop", () => {
  expect(matchLine("abc", [r("z", "x*")])).toEqual([]);
});

test("per-rule cap", () => {
  const line = "a ".repeat(1000);
  expect(matchLine(line, [r("a", "a")]).length).toBe(200);
});

test("onRule called once per rule in order", () => {
  const seen: string[] = [];
  matchLine("abc", [r("low", "a", { priority: 10 }), r("high", "b", { priority: 90 })], (id) =>
    seen.push(id)
  );
  expect(seen).toEqual(["high", "low"]);
});

test("matchLines: same spans as matchLine, each rule announced once per batch", () => {
  const rules = [r("low", "a", { priority: 10 }), r("high", "ab", { priority: 90 })];
  const lines = ["ab a", "a", "", "xab"];
  const seen: string[] = [];
  expect(matchLines(lines, rules, (id) => seen.push(id))).toEqual(
    lines.map((l) => matchLine(l, rules))
  );
  expect(seen).toEqual(["high", "low"]);
});

test("notPrecededBy rejects a match after a listed character and retries further on", () => {
  const rule = r("n", "\\d+", { notPrecededBy: "[\\w.]" });
  const line = "a12 3 .45 6";
  expect(matchLine(line, [rule]).map((s) => line.slice(s.start, s.end))).toEqual(["3", "6"]);
});

test("notPrecededBy allows a match at the start of the line", () => {
  expect(matchLine("12 x", [r("n", "\\d+", { notPrecededBy: "[\\w.]" })])).toEqual([
    { start: 0, end: 2, ruleId: "n" },
  ]);
});

test("notPrecededBy checks a whole surrogate pair with the u flag", () => {
  const rule = r("n", "x", { flags: "u", notPrecededBy: "\\p{Extended_Pictographic}" });
  expect(matchLine("😀x 😀 x", [rule])).toEqual([{ start: 7, end: 8, ruleId: "n" }]);
});

test("the d flag is only used to colour a capture group", () => {
  expect(compileFlags({ flags: "i", group: 0 }, true)).toBe("ig");
  expect(compileFlags({ flags: "i", group: 0 }, false)).toBe("ig");
  expect(compileFlags({ flags: "", group: 1 }, true)).toBe("gd");
  // a WebView without the d flag cannot locate the group: the rule is unusable
  expect(compileFlags({ flags: "", group: 1 }, false)).toBeNull();
});
