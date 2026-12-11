import { test, expect, afterEach } from "bun:test";
import { MatcherClient } from "./matcherClient";
import { matchLine } from "./match";
import type { MatchRule } from "./types";
import type { MatcherRequest, MatcherResponse } from "./matcher.worker";

type Script = (msg: MatcherRequest, emit: (m: MatcherResponse, delayMs?: number) => void) => void;

/** In-process stand-in for a Worker, driven by a script. */
class FakeWorker {
  onmessage: ((e: { data: MatcherResponse }) => void) | null = null;
  onerror: (() => void) | null = null;
  terminated = false;
  constructor(private readonly script: Script) {}
  postMessage(msg: MatcherRequest) {
    this.script(msg, (m, delayMs = 0) =>
      setTimeout(() => {
        if (!this.terminated) this.onmessage?.({ data: m });
      }, delayMs)
    );
  }
  terminate() {
    this.terminated = true;
  }
}
const fake = (script: Script) => () => new FakeWorker(script) as unknown as Worker;
const ok = (msg: MatcherRequest): MatcherResponse => ({
  type: "result",
  reqId: msg.reqId,
  spans: msg.lines.map(() => [{ start: 0, end: 1, ruleId: msg.rules[0].id }]),
});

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

test("worker creation failure resolves null and the client recovers", async () => {
  let calls = 0;
  client = new MatcherClient({
    createWorker: () => {
      if (++calls === 1) throw new Error("SecurityError");
      return fake((msg, emit) => emit(ok(msg)))();
    },
  });
  expect(await client.match(["x"], [r("x", "x")])).toBeNull();
  expect(await client.match(["x"], [r("x", "x")])).toEqual([[{ start: 0, end: 1, ruleId: "x" }]]);
});

test("a worker that never answers yields null, and nothing is paused", async () => {
  client = new MatcherClient({ createWorker: fake(() => {}), timeoutMs: 40 });
  expect(await client.match(["x"], [r("x", "x")])).toBeNull();
  expect(client.pausedRules.size).toBe(0);
});

test("progress resets the watchdog: a slow batch of quick rules is not paused", async () => {
  client = new MatcherClient({
    createWorker: fake((msg, emit) => {
      emit({ type: "rule", reqId: msg.reqId, ruleId: "a" }, 0);
      emit({ type: "rule", reqId: msg.reqId, ruleId: "b" }, 100);
      emit(ok(msg), 200);
    }),
    timeoutMs: 150,
  });
  const res = await client.match(["x"], [r("a", "x"), r("b", "y")]);
  expect(res).toEqual([[{ start: 0, end: 1, ruleId: "a" }]]);
  expect(client.pausedRules.size).toBe(0);
});

test("a rule that alone exceeds the budget is paused and the batch retried", async () => {
  const paused: string[] = [];
  client = new MatcherClient({
    createWorker: fake((msg, emit) => {
      if (msg.rules.some((x) => x.id === "slow")) {
        emit({ type: "rule", reqId: msg.reqId, ruleId: "slow" });
        return; // hangs
      }
      emit(ok(msg));
    }),
    timeoutMs: 40,
    onRulePaused: (id) => paused.push(id),
  });
  const res = await client.match(["x"], [r("slow", "x"), r("fast", "x")]);
  expect(res).toEqual([[{ start: 0, end: 1, ruleId: "fast" }]]);
  expect(paused).toEqual(["slow"]);
});
