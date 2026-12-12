// Main-thread side of the matcher worker, with a watchdog: if one rule runs
// longer than the budget (the timer restarts at every rule the worker
// announces), the worker is killed and the batch retried; if the same rule
// runs over again, it is paused, so a catastrophic regex can never freeze
// the UI while a one-off slow batch does not switch a rule off. Paused
// rules can be resumed, and subscribers hear about every change.
//
// Starting the worker (loading its module) has its own, longer budget, and
// the per-rule timer only runs once the worker has said it is ready. When a
// worker cannot be created or does not load, the client waits (1 s,
// doubling up to 60 s) before creating another one and answers `null` at
// once meanwhile. Failures resolve to `null`, never to "no matches", so
// callers do not cache them.
import type { MatcherRequest, MatcherResponse } from "./matcher.worker";
import type { MatchRule, Span } from "./types";

const DEFAULT_TIMEOUT_MS = 250;
const DEFAULT_STARTUP_TIMEOUT_MS = 5000;
const DEFAULT_FAILURE_BACKOFF_MS = 1000;
const MAX_FAILURE_BACKOFF_MS = 60_000;

interface Job {
  lines: string[];
  rules: MatchRule[];
  resolve: (spans: Span[][] | null) => void;
  attempt: number;
  /** Rule that ran over the budget on the first attempt. */
  suspect?: string;
}

export interface MatcherClientOptions {
  createWorker: () => Worker;
  /** Budget per rule once the worker runs. */
  timeoutMs?: number;
  /** Budget for the worker to load and say it is ready. */
  startupTimeoutMs?: number;
  /** First wait after a worker could not be created or loaded; doubles. */
  failureBackoffMs?: number;
  now?: () => number;
  onRulePaused?: (ruleId: string) => void;
}

export class MatcherClient {
  private readonly opts: MatcherClientOptions;
  /** Replaced (never mutated) on change, so it works as a React snapshot. */
  private paused: ReadonlySet<string> = new Set();
  private readonly listeners = new Set<() => void>();
  private readonly statusListeners = new Set<() => void>();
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
  /** Worker creations/loads that failed in a row. */
  private failures = 0;
  /** No new worker is created before this time. */
  private retryAt = 0;

  constructor(opts: MatcherClientOptions) {
    this.opts = opts;
  }

  get pausedRules(): ReadonlySet<string> {
    return this.paused;
  }

  /**
   * False while the worker can't be created or loaded (until a request
   * succeeds again): highlighting is then off everywhere.
   */
  get available(): boolean {
    return this.failures === 0;
  }

  /** Called whenever `available` changes. Returns an unsubscribe. */
  subscribeStatus(listener: () => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  private notifyStatus(): void {
    for (const listener of [...this.statusListeners]) listener();
  }

  /** Called whenever a rule is paused or resumed. Returns an unsubscribe. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  resume(ruleId: string): void {
    if (!this.paused.has(ruleId)) return;
    const next = new Set(this.paused);
    next.delete(ruleId);
    this.setPaused(next);
  }

  resumeAll(): void {
    if (this.paused.size > 0) this.setPaused(new Set());
  }

  private pause(ruleId: string): void {
    if (this.paused.has(ruleId)) return;
    this.setPaused(new Set([...this.paused, ruleId]));
    this.opts.onRulePaused?.(ruleId);
  }

  private setPaused(next: ReadonlySet<string>): void {
    this.paused = next;
    for (const listener of [...this.listeners]) listener();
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
      worker.onerror = () => (this.ready ? this.restart(false) : this.failStartup("did not load"));
      this.worker = worker;
      this.ready = false;
      this.startupTimer = setTimeout(
        () => this.failStartup(),
        this.opts.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS
      );
    }
    return this.worker;
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private noteFailure(): void {
    this.failures++;
    const base = this.opts.failureBackoffMs ?? DEFAULT_FAILURE_BACKOFF_MS;
    this.retryAt = this.now() + Math.min(base * 2 ** (this.failures - 1), MAX_FAILURE_BACKOFF_MS);
    if (this.failures === 1) this.notifyStatus();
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
    if (!this.worker && this.now() < this.retryAt) {
      // Still waiting after a failed worker: no new one yet.
      job.resolve(null);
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
      if (this.failures === 0) console.warn("[highlight] matcher worker unavailable:", e);
      this.noteFailure();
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
    const recovered = this.failures > 0;
    this.failures = 0;
    this.retryAt = 0;
    if (recovered) this.notifyStatus();
    const job = this.current;
    this.current = null;
    job.resolve(msg.spans);
    this.pump();
  }

  /**
   * The worker did not load (in time). No rule is to blame, and an
   * immediate retry would fail the same way, so the job fails and the next
   * worker waits for the backoff.
   */
  private failStartup(reason = "did not start in time"): void {
    this.clearStartupTimer();
    if (this.failures === 0) console.warn(`[highlight] matcher worker ${reason}`);
    this.noteFailure();
    this.clearTimer();
    this.worker?.terminate();
    this.worker = null;
    this.ready = false;
    const job = this.current;
    this.current = null;
    job?.resolve(null);
    this.pump();
  }

  /**
   * Kills the worker and retries the batch once. A rule that runs over the
   * budget on both tries is paused, and the batch runs a third time
   * without it.
   */
  private restart(timedOut: boolean): void {
    this.clearTimer();
    this.clearStartupTimer();
    this.worker?.terminate();
    this.worker = null;
    const job = this.current;
    this.current = null;
    const slowRule = timedOut ? this.lastRule : null;
    if (job) {
      if (slowRule && job.attempt === 1 && job.suspect === slowRule) {
        this.pause(slowRule);
        this.queue.unshift({ ...job, attempt: 2 });
      } else if (job.attempt === 0) {
        this.queue.unshift({ ...job, attempt: 1, suspect: slowRule ?? undefined });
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
