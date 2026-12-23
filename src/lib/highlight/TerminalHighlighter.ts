import type { IDecoration, IMarker, Terminal } from "@xterm/xterm";
import type { TerminalSemanticColors } from "../terminalThemes";
import type { HighlightSettings } from "../../stores/terminalThemeMigrate";
import { BUILTIN_PROFILES } from "./builtins";
import {
  failedScanRetryDelay,
  nextScanDelay,
  readLogicalLines,
  spansToSegments,
  type LogicalLine,
} from "./cells";
import { getMatcher, type MatcherClient } from "./matcherClient";
import { resolveProfile, toMatchRules, type ResolvedRule } from "./resolve";
import type { ColorRef, MatchRule, Span } from "./types";

export interface HighlighterConfig {
  settings: HighlightSettings;
  profileId: string;
  colors: TerminalSemanticColors;
}

const MAX_LINE_LENGTH = 2000;
const MAX_DECORATIONS = 500;
const SPAN_CACHE_LIMIT = 2000;

/** xterm decorations only accept #RRGGBB — strip alpha / expand shorthand. */
function toRgbHex(color: string | undefined): string | undefined {
  const m = color ? /^#([0-9a-fA-F]{3,8})$/.exec(color.trim()) : null;
  if (!m) return undefined;
  let hex = m[1];
  if (hex.length === 3 || hex.length === 4) {
    hex = hex
      .slice(0, 3)
      .split("")
      .map((c) => c + c)
      .join("");
  } else if (hex.length > 6) {
    hex = hex.slice(0, 6);
  }
  return hex.length === 6 ? `#${hex}` : undefined;
}

function resolveColor(ref: ColorRef | undefined, colors: TerminalSemanticColors): string | undefined {
  if (!ref) return undefined;
  if (ref.startsWith("#")) return toRgbHex(ref);
  return toRgbHex(colors[ref as keyof TerminalSemanticColors]);
}

/** What the highlighter needs from the matcher (replaceable in tests). */
export type Matcher = Pick<MatcherClient, "match"> & Partial<Pick<MatcherClient, "subscribe">>;

interface LiveDecoration {
  decoration: IDecoration;
  marker: IMarker;
  /** Key without the row, which follows the marker. */
  tail: string;
}

interface RuleSet {
  key: string;
  rules: MatchRule[];
  byId: Map<string, ResolvedRule>;
}

/**
 * Profile-driven highlighter using xterm decoration overlays. The buffer is
 * never touched, so copy/paste stays clean. Only the viewport is scanned;
 * regex matching runs in a worker; decorations that are still wanted are
 * kept between scans.
 */
export class TerminalHighlighter {
  private readonly term: Terminal;
  private readonly getConfig: () => HighlighterConfig;
  private disposables: Array<{ dispose: () => void }> = [];
  private live: LiveDecoration[] = [];
  private spanCache = new Map<string, Span[]>();
  private ruleSet: RuleSet | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastScanAt = 0;
  /** Scans in a row whose matcher request failed (resolved null). */
  private failedScans = 0;
  /** A matcher request of this terminal is running. */
  private inFlight = false;
  /** A scan was due while the request ran: scan again once it is back. */
  private rescanAfterFlight = false;
  /** Bumped when the matcher pauses or resumes a rule. */
  private pausedEpoch = 0;
  private attached = false;

  private readonly matcher: Matcher;

  constructor(
    term: Terminal,
    getConfig: () => HighlighterConfig,
    opts: { matcher?: Matcher } = {}
  ) {
    this.term = term;
    this.getConfig = getConfig;
    this.matcher = opts.matcher ?? getMatcher();
  }

  attach(): void {
    if (this.attached) return;
    this.attached = true;
    const term = this.term;
    this.disposables.push(
      term.onWriteParsed(() => this.schedule()),
      term.onScroll(() => this.schedule()),
      term.onResize(() => this.schedule()),
      term.buffer.onBufferChange((buf) => {
        // Entering vim/htop: drop overlays now, not after the throttled scan,
        // so normal-buffer colours never tint the full-screen app.
        if (buf.type === "alternate" && !this.getConfig().settings.inAltScreen) {
          this.clearDecorations();
        }
        this.schedule();
      })
    );
    const unsubscribe = this.matcher.subscribe?.(() => {
      // A rule was paused or resumed: cached spans were computed with the
      // old set of rules.
      this.pausedEpoch++;
      this.spanCache.clear();
      this.refresh();
    });
    if (unsubscribe) this.disposables.push({ dispose: unsubscribe });
    this.schedule();
  }

  detach(): void {
    this.attached = false;
    this.clearTimer();
    for (const d of this.disposables) {
      try {
        d.dispose();
      } catch {
        // ignore
      }
    }
    this.disposables = [];
    this.clearDecorations();
    this.spanCache.clear();
  }

  /** Re-scan now (theme or settings change). */
  refresh(): void {
    if (!this.attached) return;
    this.clearTimer();
    this.schedule(0);
  }

  private schedule(delay?: number): void {
    if (!this.attached || this.timer) return;
    const wait = delay ?? nextScanDelay(Date.now(), this.lastScanAt);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.lastScanAt = Date.now();
      void this.scan();
    }, wait);
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private clearDecorations(): void {
    for (const d of this.live) this.disposeLive(d);
    this.live = [];
  }

  private disposeLive(d: LiveDecoration): void {
    try {
      d.decoration.dispose();
    } catch {
      // ignore
    }
    try {
      d.marker.dispose();
    } catch {
      // ignore
    }
  }

  private currentRuleSet(config: HighlighterConfig): RuleSet {
    const key = `${config.profileId}|${config.settings.disabledBuiltinRules.join(",")}`;
    if (this.ruleSet?.key !== key) {
      let resolved: ResolvedRule[] = [];
      try {
        resolved = resolveProfile(
          config.profileId,
          BUILTIN_PROFILES,
          new Set(config.settings.disabledBuiltinRules)
        );
      } catch (e) {
        console.warn("[highlight] cannot resolve profile:", e);
      }
      this.ruleSet = {
        key,
        rules: toMatchRules(resolved),
        byId: new Map(resolved.map((r) => [r.qualifiedId, r])),
      };
      this.spanCache.clear();
    }
    return this.ruleSet;
  }

  private cacheGet(text: string): Span[] | undefined {
    const spans = this.spanCache.get(text);
    if (spans) {
      this.spanCache.delete(text);
      this.spanCache.set(text, spans);
    }
    return spans;
  }

  private cacheSet(text: string, spans: Span[]): void {
    if (this.spanCache.size >= SPAN_CACHE_LIMIT) {
      const oldest = this.spanCache.keys().next().value;
      if (oldest !== undefined) this.spanCache.delete(oldest);
    }
    this.spanCache.set(text, spans);
  }

  private async scan(): Promise<void> {
    if (!this.attached) return;
    if (this.inFlight) {
      // One request per terminal at a time: with a matcher slower than the
      // scan interval, queued requests would pile up and lag ever more.
      this.rescanAfterFlight = true;
      return;
    }
    const config = this.getConfig();
    const ruleSet = this.currentRuleSet(config);
    const lines = this.readViewport(config, ruleSet);
    if (!lines) {
      this.clearDecorations();
      return;
    }

    const misses = [...new Set(lines.map((l) => l.text).filter((t) => !this.cacheGet(t)))];
    if (misses.length > 0) {
      const epoch = this.pausedEpoch;
      this.inFlight = true;
      let results: Span[][] | null;
      try {
        results = await this.matcher.match(misses, ruleSet.rules);
      } finally {
        this.inFlight = false;
      }
      if (!this.attached) return;
      if (results) {
        this.failedScans = 0;
        // Spans for a text stay valid while the rules are the same, however
        // much output arrived meanwhile: keep them, or under continuous
        // output every reply would be dropped before it is used.
        if (this.ruleSet?.key === ruleSet.key && this.pausedEpoch === epoch) {
          misses.forEach((text, i) => this.cacheSet(text, results[i] ?? []));
        }
      } else {
        // A failed request (null) is not "no matches": leave those lines
        // uncached so a later scan tries again, but back off.
        this.failedScans++;
      }
    }

    // Output may have arrived (and scrollback been trimmed, shifting rows)
    // or the buffer switched while the worker ran: re-read synchronously and
    // render only from the cache, so every decoration matches what is on
    // screen right now.
    const nowConfig = this.getConfig();
    const current = this.readViewport(nowConfig, this.currentRuleSet(nowConfig));
    if (!current) {
      this.rescanAfterFlight = false;
      this.clearDecorations();
      return;
    }
    this.render(current, this.currentRuleSet(nowConfig), nowConfig);
    if (this.rescanAfterFlight) {
      this.rescanAfterFlight = false;
      this.schedule();
    } else if (current.some((l) => !this.spanCache.has(l.text))) {
      if (this.failedScans === 0) {
        this.schedule();
      } else {
        const delay = failedScanRetryDelay(this.failedScans);
        if (delay !== null) this.schedule(delay);
      }
    }
  }

  /** Logical lines of the viewport, or null when nothing should be highlighted. */
  private readViewport(config: HighlighterConfig, ruleSet: RuleSet): LogicalLine[] | null {
    const term = this.term;
    let buffer;
    try {
      buffer = term.buffer.active;
    } catch {
      return null;
    }
    if (
      !config.settings.enabled ||
      ruleSet.rules.length === 0 ||
      (buffer.type === "alternate" && !config.settings.inAltScreen) ||
      !term.rows
    ) {
      return null;
    }
    const first = buffer.viewportY;
    return readLogicalLines(buffer, first, first + term.rows - 1, MAX_LINE_LENGTH).filter(
      (l) => !l.truncated && l.text.length > 0
    );
  }

  private render(lines: LogicalLine[], ruleSet: RuleSet, config: HighlighterConfig): void {
    const term = this.term;
    const buffer = term.buffer.active;
    const cursorAbs = buffer.baseY + buffer.cursorY;

    // Wanted decorations, keyed "<row>:<tail>".
    const wanted = new Map<string, { row: number; x: number; width: number; rule: ResolvedRule; fg: string; bg?: string }>();
    for (const line of lines) {
      const spans = this.spanCache.get(line.text) ?? [];
      if (spans.length === 0) continue;
      for (const seg of spansToSegments(line, spans, config.settings.keepExistingColors)) {
        if (wanted.size >= MAX_DECORATIONS) break;
        const rule = ruleSet.byId.get(seg.ruleId);
        if (!rule) continue;
        const fg = resolveColor(rule.color, config.colors);
        if (!fg) continue;
        const bg = resolveColor(rule.background, config.colors);
        const tail = `${seg.x}:${seg.width}:${seg.ruleId}:${fg}:${bg ?? ""}:${rule.underline ? 1 : 0}`;
        wanted.set(`${seg.row}:${tail}`, { row: seg.row, x: seg.x, width: seg.width, rule, fg, bg });
      }
    }

    // Keep decorations that are still wanted, dispose the rest.
    const kept: LiveDecoration[] = [];
    for (const d of this.live) {
      const key = `${d.marker.line}:${d.tail}`;
      if (!d.marker.isDisposed && d.marker.line >= 0 && wanted.has(key)) {
        wanted.delete(key);
        kept.push(d);
      } else {
        this.disposeLive(d);
      }
    }
    this.live = kept;

    for (const [, w] of wanted) {
      if (this.live.length >= MAX_DECORATIONS) break;
      let marker: IMarker | undefined;
      try {
        marker = term.registerMarker(w.row - cursorAbs);
      } catch {
        marker = undefined;
      }
      if (!marker) continue;
      let decoration: IDecoration | undefined;
      try {
        decoration = term.registerDecoration({
          marker,
          x: w.x,
          width: w.width,
          foregroundColor: w.fg,
          backgroundColor: w.bg,
          layer: "top",
        });
      } catch {
        decoration = undefined;
      }
      if (!decoration) {
        marker.dispose();
        continue;
      }
      if (w.rule.underline) {
        const color = w.fg;
        decoration.onRender((el) => {
          el.style.borderBottom = `1px solid ${color}`;
        });
      }
      const tail = `${w.x}:${w.width}:${w.rule.qualifiedId}:${w.fg}:${w.bg ?? ""}:${w.rule.underline ? 1 : 0}`;
      this.live.push({ decoration, marker, tail });
    }
  }
}

/**
 * Resumes paused rules whenever the highlight settings change, from
 * whatever source (a toggle, "Reset to defaults", sync), so a change in
 * Settings always gives paused rules another chance. Returns an
 * unsubscribe.
 */
export function resumePausedRulesOnSettingsChange<S extends { highlight: HighlightSettings }>(
  store: { subscribe(listener: (state: S, prev: S) => void): () => void },
  matcher: Pick<MatcherClient, "resumeAll">
): () => void {
  return store.subscribe((state, prev) => {
    if (state.highlight !== prev.highlight) matcher.resumeAll();
  });
}
