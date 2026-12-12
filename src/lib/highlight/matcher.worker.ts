// Runs regex matching off the UI thread. It says "ready" once loaded, so
// the client does not count module loading against a rule's time budget.
// Before each rule it announces the rule id (once per batch), so the client
// can tell which rule hung if the worker stops answering.
import { matchLines } from "./match";
import type { MatchRule, Span } from "./types";

export type MatcherRequest = {
  type: "match";
  reqId: number;
  rules: MatchRule[];
  lines: string[];
};

export type MatcherResponse =
  | { type: "ready" }
  | { type: "rule"; reqId: number; ruleId: string }
  | { type: "result"; reqId: number; spans: Span[][] };

const ctx = self as unknown as {
  postMessage(msg: MatcherResponse): void;
  onmessage: ((e: MessageEvent<MatcherRequest>) => void) | null;
};

ctx.onmessage = (e) => {
  const { reqId, rules, lines } = e.data;
  const spans = matchLines(lines, rules, (ruleId) =>
    ctx.postMessage({ type: "rule", reqId, ruleId })
  );
  ctx.postMessage({ type: "result", reqId, spans });
};

ctx.postMessage({ type: "ready" });
