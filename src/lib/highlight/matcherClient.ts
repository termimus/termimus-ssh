// Main-thread side of the matcher worker, with a watchdog: a request that
// is not answered in time kills the worker and pauses the rule that was
// running, so a catastrophic regex can never freeze the UI.
import type { MatcherRequest, MatcherResponse } from "./matcher.worker";
import type { MatchRule, Span } from "./types";

const DEFAULT_TIMEOUT_MS = 250;

interface Job {
  lines: string[];
  rules: MatchRule[];
  resolve: (spans: Span[][]) => void;
  attempt: number;
}

export interface MatcherClientOptions {
  createWorker: () => Worker;
  timeoutMs?: number;
  onRulePaused?: (ruleId: string) => void;
}

export class MatcherClient {
  private readonly opts: MatcherClientOptions;
  private readonly paused = new Set<string>();
  private worker: Worker | null = null;
  private queue: Job[] = [];
  private current: Job | null = null;
  private currentReqId = 0;
  private lastRule: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private nextReqId = 1;
  private disposed = false;

  constructor(opts: MatcherClientOptions) {
    this.opts = opts;
  }

  get pausedRules(): ReadonlySet<string> {
    return this.paused;
  }

  match(lines: string[], rules: MatchRule[]): Promise<Span[][]> {
    return new Promise((resolve) => {
      if (this.disposed) {
        resolve(lines.map(() => []));
        return;
      }
      this.queue.push({ lines, rules, resolve, attempt: 0 });
      this.pump();
    });
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.worker?.terminate();
    this.worker = null;
    const pending = this.current ? [this.current, ...this.queue] : this.queue;
    this.current = null;
    this.queue = [];
    for (const job of pending) job.resolve(job.lines.map(() => []));
  }

  private ensureWorker(): Worker {
    if (!this.worker) {
      const worker = this.opts.createWorker();
      worker.onmessage = (e: MessageEvent<MatcherResponse>) => this.onMessage(e.data);
      worker.onerror = () => this.restart(false);
      this.worker = worker;
    }
    return this.worker;
  }

  private pump(): void {
    if (this.current || this.disposed) return;
    const job = this.queue.shift();
    if (!job) return;
    const rules = job.rules.filter((r) => !this.paused.has(r.id));
    if (job.lines.length === 0 || rules.length === 0) {
      job.resolve(job.lines.map(() => []));
      this.pump();
      return;
    }
    this.current = job;
    this.currentReqId = this.nextReqId++;
    this.lastRule = null;
    const msg: MatcherRequest = {
      type: "match",
      reqId: this.currentReqId,
      rules,
      lines: job.lines,
    };
    this.ensureWorker().postMessage(msg);
    this.timer = setTimeout(() => this.restart(true), this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  }

  private onMessage(msg: MatcherResponse): void {
    if (!this.current || msg.reqId !== this.currentReqId) return;
    if (msg.type === "rule") {
      this.lastRule = msg.ruleId;
      return;
    }
    this.clearTimer();
    const job = this.current;
    this.current = null;
    job.resolve(msg.spans);
    this.pump();
  }

  /** Kills the worker; on timeout pauses the running rule and retries once. */
  private restart(timedOut: boolean): void {
    this.clearTimer();
    this.worker?.terminate();
    this.worker = null;
    const job = this.current;
    this.current = null;
    if (timedOut && this.lastRule && !this.paused.has(this.lastRule)) {
      this.paused.add(this.lastRule);
      this.opts.onRulePaused?.(this.lastRule);
    }
    if (job) {
      if (job.attempt === 0) {
        this.queue.unshift({ ...job, attempt: 1 });
      } else {
        job.resolve(job.lines.map(() => []));
      }
    }
    this.pump();
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

let shared: MatcherClient | null = null;

/** App-wide matcher. */
export function getMatcher(): MatcherClient {
  if (!shared) {
    shared = new MatcherClient({
      createWorker: () =>
        new Worker(new URL("./matcher.worker.ts", import.meta.url), { type: "module" }),
      onRulePaused: (ruleId) =>
        console.warn(`[highlight] rule "${ruleId}" took too long and was paused`),
    });
  }
  return shared;
}
