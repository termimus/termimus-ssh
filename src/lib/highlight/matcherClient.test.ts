import { test, expect, afterEach } from "bun:test";
import { MatcherClient } from "./matcherClient";
import { matchLine } from "./match";
import type { MatchRule } from "./types";

const createWorker = () =>
  new Worker(new URL("./matcher.worker.ts", import.meta.url), { type: "module" });

const r = (id: string, source: string, over: Partial<MatchRule> = {}): MatchRule => ({
  id,
  source,
  flags: "",
  group: 0,
  priority: 50,
  order: 0,
  ...over,
});

let client: MatcherClient | null = null;
afterEach(() => {
  client?.dispose();
  client = null;
});

test("returns spans per line", async () => {
  client = new MatcherClient({ createWorker });
  const rules = [r("e", "error")];
  const lines = ["an error", "fine", "error error"];
  expect(await client.match(lines, rules)).toEqual(lines.map((l) => matchLine(l, rules)));
});

test("pauses a catastrophic rule, still answers, and keeps it paused", async () => {
  const paused: string[] = [];
  client = new MatcherClient({
    createWorker,
    timeoutMs: 100,
    onRulePaused: (id) => paused.push(id),
  });
  const rules = [r("bad", "^(a+)+$", { priority: 90 }), r("ok", "b", { order: 1 })];
  const line = "a".repeat(40) + "! b";

  const [spans] = await client.match([line], rules);
  expect(spans).toEqual([{ start: 42, end: 43, ruleId: "ok" }]);
  expect([...client.pausedRules]).toEqual(["bad"]);
  expect(paused).toEqual(["bad"]);

  const t0 = performance.now();
  const [again] = await client.match([line], rules);
  expect(performance.now() - t0).toBeLessThan(100);
  expect(again).toEqual([{ start: 42, end: 43, ruleId: "ok" }]);
  expect(paused).toEqual(["bad"]);
});

test("queues concurrent requests", async () => {
  client = new MatcherClient({ createWorker });
  const [a, b] = await Promise.all([
    client.match(["x1"], [r("x", "x")]),
    client.match(["y2"], [r("y", "y")]),
  ]);
  expect(a).toEqual([[{ start: 0, end: 1, ruleId: "x" }]]);
  expect(b).toEqual([[{ start: 0, end: 1, ruleId: "y" }]]);
});
