// Main-thread side of the matcher worker, with a watchdog: if one rule runs
// longer than the budget (the timer restarts at every rule the worker
// announces), the worker is killed and that rule paused, so a catastrophic
// regex can never freeze the UI. Starting the worker (loading its module)
// has its own, longer budget, and the per-rule timer only runs once the
// worker has said it is ready. Failures resolve to `null`, never to
// "no matches", so callers do not cache them.
import type { MatcherRequest, MatcherResponse } from "./matcher.worker";
import type { MatchRule, Span } from "./types";

const DEFAULT_TIMEOUT_MS = 250;
const DEFAULT_STARTUP_TIMEOUT_MS = 5000;

interface Job {
  lines: string[];
  rules: MatchRule[];
  resolve: (spans: Span[][] | null) => void;
  attempt: number;
}

export interface MatcherClientOptions {
  createWorker: () => Worker;
  /** Budget per rule once the worker runs. */
  timeoutMs?: number;
  /** Budget for the worker to load and say it is ready. */
  startupTimeoutMs?: number;
  onRulePaused?: (ruleId: string) => void;
}

export class MatcherClient {
  private readonly opts: MatcherClientOptions;
  private readonly paused = new Set<string>();
  private worker: Worker | null = null;
  /** The current worker has loaded (sent "ready" or any other message). */
  private ready = false;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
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

  match(lines: string[], rules: MatchRule[]): Promise<Span[][] | null> {
    return new Promise((resolve) => {
      if (this.disposed) {
        resolve(null);
        return;
      }
      this.queue.push({ lines, rules, resolve, attempt: 0 });
      this.pump();
    });
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.clearStartupTimer();
    this.worker?.terminate();
    this.worker = null;
    const pending = this.current ? [this.current, ...this.queue] : this.queue;
    this.current = null;
    this.queue = [];
    for (const job of pending) job.resolve(null);
  }

  private ensureWorker(): Worker {
    if (!this.worker) {
      const worker = this.opts.createWorker();
      worker.onmessage = (e: MessageEvent<MatcherResponse>) => this.onMessage(e.data);
      worker.onerror = () => this.restart(false);
      this.worker = worker;
      this.ready = false;
      this.startupTimer = setTimeout(
        () => this.failStartup(),
        this.opts.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS
      );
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
    try {
      this.ensureWorker().postMessage(msg);
    } catch (e) {
      console.warn("[highlight] matcher worker unavailable:", e);
      this.clearStartupTimer();
      this.worker = null;
      this.current = null;
      job.resolve(null);
      this.pump();
      return;
    }
    // A worker that is still loading is covered by the startup timer.
    if (this.ready) this.armTimer();
  }

  private armTimer(): void {
    this.clearTimer();
    this.timer = setTimeout(() => this.restart(true), this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  }

  private onMessage(msg: MatcherResponse): void {
    if (!this.ready) {
      this.ready = true;
      this.clearStartupTimer();
      if (msg.type === "ready" && this.current) this.armTimer();
    }
    if (msg.type === "ready") return;
    if (!this.current || msg.reqId !== this.currentReqId) return;
    if (msg.type === "rule") {
      this.lastRule = msg.ruleId;
      this.armTimer();
      return;
    }
    this.clearTimer();
    const job = this.current;
    this.current = null;
    job.resolve(msg.spans);
    this.pump();
  }

  /**
   * The worker did not load in time. No rule is to blame, and an immediate
   * retry would wait for another cold start, so the job fails.
   */
  private failStartup(): void {
    this.startupTimer = null;
    console.warn("[highlight] matcher worker did not start in time");
    this.clearTimer();
    this.worker?.terminate();
    this.worker = null;
    const job = this.current;
    this.current = null;
    job?.resolve(null);
    this.pump();
  }

  /** Kills the worker; on timeout pauses the running rule and retries once. */
  private restart(timedOut: boolean): void {
    this.clearTimer();
    this.clearStartupTimer();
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
        job.resolve(null);
      }
    }
    this.pump();
  }

  private clearStartupTimer(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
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
