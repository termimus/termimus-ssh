// Runs regex matching off the UI thread. Before each rule it announces the
// rule id, so the client can tell which rule hung if the worker stops
// answering.
import { matchLine } from "./match";
import type { MatchRule, Span } from "./types";

export type MatcherRequest = {
  type: "match";
  reqId: number;
  rules: MatchRule[];
  lines: string[];
};

export type MatcherResponse =
  | { type: "rule"; reqId: number; ruleId: string }
  | { type: "result"; reqId: number; spans: Span[][] };

const ctx = self as unknown as {
  postMessage(msg: MatcherResponse): void;
  onmessage: ((e: MessageEvent<MatcherRequest>) => void) | null;
};

ctx.onmessage = (e) => {
  const { reqId, rules, lines } = e.data;
  let lastPosted: string | null = null;
  const onRule = (ruleId: string) => {
    if (ruleId === lastPosted) return;
    lastPosted = ruleId;
    ctx.postMessage({ type: "rule", reqId, ruleId });
  };
  const spans = lines.map((line) => matchLine(line, rules, onRule));
  ctx.postMessage({ type: "result", reqId, spans });
};
