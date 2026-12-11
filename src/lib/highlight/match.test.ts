import { test, expect } from "bun:test";
import { matchLine, matchLines } from "./match";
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
