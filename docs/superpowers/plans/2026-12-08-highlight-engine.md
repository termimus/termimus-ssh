# Highlighting Engine (Stage 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the hard-coded 7-category terminal highlighter with a profile-driven engine (JSON profiles, regex matching in a Web Worker with a watchdog, correct cell mapping), shipping one built-in `common` profile and fixing today's false positives.

**Architecture:** Pure TypeScript modules under `src/lib/highlight/` (schema → resolve → match → cell mapping) are unit-tested with `bun test`. Matching runs in a bundled Web Worker behind a `MatcherClient` with a 250 ms watchdog. A rewritten `TerminalHighlighter` turns spans into xterm decorations, reusing ones that did not change. Settings move from per-category toggles to global switches plus per-rule toggles, with a persisted-state migration.

**Tech Stack:** React 19, TypeScript, Zustand `persist`, `@xterm/xterm` 6 decorations, Vite workers, `bun test` (Bun ≥ 1.4, built in — no new dependency).

**Spec:** `docs/superpowers/specs/2026-12-08-terminal-highlight-profiles-design.md` (stage 1 of 3). Plans for stage 2 (vendor profiles, host selection, sync column) and stage 3 (user profiles, editor, import) are written after this stage lands, because they build on the interfaces defined here.

**Deviation from spec, by design:** the spec lists `linux` in stage 1. Without per-host selection (stage 2) it would apply Linux rules to switches too — one of the spec's anti-goals — so `linux` moves to stage 2 and every session uses `common` in stage 1.

## Global Constraints

- Branch `feat/highlight-profiles`, cut from `main` at `4a4353a`. Commit only the files a task names (the working tree has unrelated untracked dotfiles: `.bashrc`, `.zshrc`, `.gitconfig`, `.mcp.json`, … — never stage them).
- Decorations only; the terminal buffer is never modified (copy/paste unchanged).
- Worker created as `new Worker(new URL("./matcher.worker.ts", import.meta.url), { type: "module" })` — CSP is `script-src 'self'`, no blob workers.
- No hard-coded user-facing strings; every new key added to `en`, `id`, `zh` (`bun run build` fails otherwise). Colours only via theme semantic tokens or `#rrggbb` in profiles.
- Profile file format: `"format": "termimus-highlight"`, `"version": 1`. Limits: file ≤ 2 MiB, ≤ 100 profiles, ≤ 200 rules/profile, pattern ≤ 1000 chars, rule `id` ≤ 100 chars, `priority` integer 0–100 (default 50), `extends` depth ≤ 4.
- Rule colour tokens accepted in stage 1: `error warning success info debug ip mac command` (stage 2 adds `interface keyword muted`).
- Watchdog 250 ms; scan throttle: first scan ≥ 50 ms after output, then at most every 150 ms; skip logical lines > 2000 chars; ≤ 500 decorations per scan; span cache ≤ 2000 lines.
- Verification per task: `bun test src/lib/highlight` and `bun run build` both green. The final task also runs the app (`bun run tauri dev`).

## Review Focus

1. **Settings persisted by an older version are partial or missing** (fresh install, `highlight` key absent, some keys absent) → migration yields defaults, nothing throws. Test in Task 6.
2. **Wide and zero-width characters** (CJK, emoji, combining marks) on a line with a match → the colour lands on the matched cells, not shifted. Test in Task 4.
3. **Terminal resized so a line re-wraps** → the same token is still highlighted across the new row split. Test in Task 4.
4. **Address-like noise** — `1.2.3.4.5`, `v1.2.3`, `12:34:56.789`, `a:b:c`, `256.1.1.1` — not highlighted as addresses, while `2001:db8::/32`, `::1`, `10.0.0.1:8080` are. Test in Task 3.
5. **Entering vim/htop or running `clear`** → no stale colour overlays remain. Manual check in Task 7 (xterm-bound code, no unit test).

---

### Task 1: Test harness, types and profile schema validation

**Files:**
- Create: `src/lib/highlight/types.ts`, `src/lib/highlight/schema.ts`, `src/lib/highlight/schema.test.ts`
- Modify: `tsconfig.json` (add `"exclude": ["src/**/*.test.ts"]`; add `"ES2022"` to `lib` for `RegExp` `d`-flag typings), `.github/workflows/ci.yml` (step `bun test` after "Build (tsc + vite)"), `AGENTS.md` (Verification: frontend logic under `src/lib/highlight/` has `bun test` unit tests; replace "There are no frontend tests")
- Also commit: the spec and this plan under `docs/superpowers/`

**Interfaces:**
- Produces (`types.ts`):
  - `type ColorToken = "error" | "warning" | "success" | "info" | "debug" | "ip" | "mac" | "command"`
  - `type ColorRef = ColorToken | \`#${string}\``
  - `interface RuleDef { id: string; name?: string; pattern?: string; words?: string[]; flags?: string; group?: number; color: ColorRef; background?: ColorRef; bold?: boolean; underline?: boolean; priority?: number; enabled?: boolean }`
  - `interface ProfileDef { id: string; name: string; extends?: string; disable?: string[]; rules: RuleDef[] }`
  - `interface ProfileFile { format: "termimus-highlight"; version: 1; profiles: ProfileDef[] }`
  - `interface MatchRule { id: string; source: string; flags: string; group: number; priority: number; order: number }` — serialisable, sent to the worker
  - `interface Span { start: number; end: number; ruleId: string }` — UTF-16 offsets into a logical line
- Produces (`schema.ts`):
  - `type SchemaError = { profileIndex?: number; ruleIndex?: number; message: string }`
  - `parseProfileFile(input: unknown, opts?: { sizeBytes?: number }): { ok: true; file: ProfileFile } | { ok: false; error: SchemaError }`
  - `validateRule(rule: unknown): SchemaError | null` (compiles the pattern)
  - `ruleSource(rule: RuleDef): string` — `pattern` as-is, or `words` escaped and joined as `\b(?:w1|w2)\b`

- [ ] **Step 1: Write failing tests** in `schema.test.ts` (`import { test, expect } from "bun:test"`):
  - `accepts a minimal valid file` — one profile, one rule `{id:"r",pattern:"x",color:"error"}` → `ok: true`.
  - `rejects wrong format or version` — `format:"other"` and `version:2` → `ok:false`, message mentions format/version.
  - `rejects rule with both or neither pattern and words` → error with `ruleIndex: 0`.
  - `rejects invalid regex and names the rule` — `pattern:"("` → `ok:false`, `profileIndex:0, ruleIndex:0`.
  - `rejects empty-only pattern` — `pattern:"a*"` against the probe text `""` matching only empty → rejected; rule: a pattern is rejected when `new RegExp(src,flags).exec("")` matches and `exec` on `"x y 1"` finds no non-empty match.
  - `rejects bad colour` — `color:"red"` and `color:"#12345"` rejected; `"#a1b2c3"` and `"ip"` accepted.
  - `rejects flags other than i and u`, `priority` 101 or 1.5, `group` < 0, duplicate rule ids, duplicate profile ids, limits (201 rules; pattern of 1001 chars; `sizeBytes: 2*1024*1024+1`).
  - `ignores unknown fields` — extra `"foo":1` on rule/profile/file → `ok:true`.
  - `ruleSource escapes words` — `{words:["a.b","c+"]}` → `\b(?:a\.b|c\+)\b`.
- [ ] **Step 2: Run** `bun test src/lib/highlight` → FAIL (module not found).
- [ ] **Step 3: Implement** `types.ts` and `schema.ts` as specified. Hand-written validation (no schema library).
- [ ] **Step 4: Run** `bun test src/lib/highlight` → PASS; `bun run build` → PASS (tests excluded from `tsc`).
- [ ] **Step 5: Commit**
```bash
git add tsconfig.json .github/workflows/ci.yml AGENTS.md docs/superpowers src/lib/highlight/types.ts src/lib/highlight/schema.ts src/lib/highlight/schema.test.ts
git commit -m "feat(highlight): profile schema and validation with bun tests"
```

### Task 2: Line matcher

**Files:**
- Create: `src/lib/highlight/match.ts`, `src/lib/highlight/match.test.ts`

**Interfaces:**
- Consumes: `MatchRule`, `Span` (Task 1).
- Produces: `matchLine(text: string, rules: MatchRule[], onRule?: (ruleId: string) => void): Span[]` — spans sorted by `start`, non-overlapping. Compiled regexes cached by `source + "/" + flags` (cap 256, flags always include `g` and `d`). `onRule` is called before each rule runs (the worker uses it for the watchdog).

- [ ] **Step 1: Write failing tests:**
  - `higher priority wins overlap` — rules `ip`(60) `\d+\.\d+\.\d+\.\d+` and `err`(50) `failed.*` on `"failed to reach 10.0.0.1"` → exactly `[{start:16,end:24,ruleId:"ip"}]` (a lower-priority match overlapping a claimed range is dropped whole, not trimmed).
  - `equal priority: earlier order wins`.
  - `group colours only the capture` — `{source:"Status:\\s+(\\w+)", group:1}` on `"Status: up"` → `[{start:8,end:10}]`; a match whose group did not participate yields nothing.
  - `empty matches do not loop` — `{source:"x*"}` on `"abc"` → `[]`, returns.
  - `per-rule cap` — 1000 matches on one line → at most 200 spans from that rule.
  - `onRule called once per rule in order`.
- [ ] **Step 2: Run** `bun test src/lib/highlight/match.test.ts` → FAIL.
- [ ] **Step 3: Implement** `matchLine`. Algorithm: rules sorted by `priority` desc then `order` asc; for each, iterate `exec`, take `indices[group]`, skip if empty or overlapping an already claimed range, claim it.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(highlight): priority-aware line matcher` (`match.ts`, `match.test.ts`).

### Task 3: Built-in `common` profile, resolution and fixtures

**Files:**
- Create: `src/lib/highlight/profiles/common.json`, `src/lib/highlight/builtins.ts`, `src/lib/highlight/resolve.ts`, `src/lib/highlight/resolve.test.ts`, `src/lib/highlight/profiles/common.test.ts`

**Interfaces:**
- Consumes: `parseProfileFile`, `ruleSource` (Task 1); `matchLine` (Task 2).
- Produces:
  - `BUILTIN_PROFILES: ReadonlyMap<string, ProfileDef>` (`builtins.ts`; parses every JSON at import and throws on an invalid built-in).
  - `resolveProfile(id: string, registry: ReadonlyMap<string, ProfileDef>, disabled: ReadonlySet<string>): ResolvedRule[]` where `interface ResolvedRule extends RuleDef { qualifiedId: string }` — `qualifiedId = "<profileId>/<ruleId>"`; parent rules first; `disable` and `disabled` remove by qualified id; rules with `enabled:false` dropped; unknown id → `[]`; cycle or depth > 4 → throws `Error("extends cycle")` / `Error("extends too deep")`.
  - `toMatchRules(rules: ResolvedRule[]): MatchRule[]` (ids = `qualifiedId`, `order` = index, `priority` default 50, `flags` from rule).
  - `common.json` rule ids and priorities: `mac` 70, `ipv4` 60, `ipv6` 60, `error` 50, `warning` 40, `success` 30, `info` 20, `debug` 10. Colours: same-named token (`ipv4`/`ipv6` → `ip`, `underline: true`).

- [ ] **Step 1: Write failing `resolve.test.ts`:** child extends parent → parent rules first with qualified ids; `disable` removes a parent rule; `disabled` set removes a rule; cycle `a→b→a` throws; depth 5 throws; unknown id → `[]`.
- [ ] **Step 2: Write failing `common.test.ts`** — helper `tokens(line) → Array<[text, ruleSuffix]>` running `matchLine(line, toMatchRules(resolveProfile("common", BUILTIN_PROFILES, new Set())))`. Exact expectations:

| Line | Expected tokens |
|---|---|
| `Dec  8 12:34:56 srv sshd[1]: session opened` | none |
| `uptime 00:14:02, 12:34:56.789` | none |
| `use std::vec::add; a:b:c` | none |
| `999.999.1.1 256.1.1.1 1.2.3.4.5 v1.2.3` | none |
| `addr 10.0.0.1/24 via 192.168.1.1:8080` | `10.0.0.1/24` ipv4, `192.168.1.1:8080` ipv4 |
| `fe80::1 ::1 2001:db8::8a2e:370:7334 2001:db8::/32` | each whole token ipv6 |
| `00:1a:2b:3c:4d:5e 00-1A-2B-3C-4D-5E 001a.2b3c.4d5e` | each mac (not ipv6) |
| `3 errors, 2 warnings: build FAILED (timed out)` | `errors` error, `warnings` warning, `FAILED` error, `timed out` error |
| `Connection refused / Permission denied / host unreachable` | `refused`, `denied`, `unreachable` error |
| `fatal: critical failure` | `fatal`, `critical`, `failure` error |
| `deprecated option, caution` | both warning |
| `OK: tests passed, done, Completed successfully` | `OK`, `passed`, `done`, `Completed`, `successfully` success |
| `INFO notice: listening, started` | all info |
| `DEBUG trace` | both debug |
| `errorless terror okay` | none (whole words only) |

- [ ] **Step 3: Run** `bun test src/lib/highlight` → FAIL.
- [ ] **Step 4: Implement** `builtins.ts`, `resolve.ts`, and `common.json` regexes until every row passes. IPv4: octets 0–255, not preceded by `[\w.]` and not followed by `\.?\d` or `\.\w`; optional `/(3[0-2]|[12]?\d)` or `:port`. IPv6: requires either `::` with at least one hex group, or 8 groups; boundaries exclude `\w` and `:` neighbours so `std::vec` and times fail.
- [ ] **Step 5: Run** → PASS; `bun run build` → PASS.
- [ ] **Step 6: Commit** `feat(highlight): built-in common profile with fixtures`.

### Task 4: Buffer-to-cell mapping and scan throttle

**Files:**
- Create: `src/lib/highlight/cells.ts`, `src/lib/highlight/cells.test.ts`

**Interfaces:**
- Consumes: `Span` (Task 1).
- Produces:
  - `interface CellSource { getLine(y: number): { isWrapped: boolean; length: number; getCell(x: number): { getChars(): string; getWidth(): number; isFgDefault(): boolean } | undefined } | undefined }` — the subset of xterm `IBuffer` used (xterm's buffer satisfies it structurally).
  - `interface LogicalLine { startRow: number; text: string; cells: Array<{ row: number; col: number; width: number; fgDefault: boolean }> }` — `cells[i]` describes the cell holding UTF-16 index `i` (both code units of a surrogate pair point to the same cell).
  - `readLogicalLines(buf: CellSource, firstRow: number, lastRow: number): LogicalLine[]` — starts at the first non-wrapped row at or above `firstRow`, joins following `isWrapped` rows, stops after `lastRow`'s logical line; width-0 cells (second half of wide chars) contribute no text.
  - `interface Segment { row: number; x: number; width: number; ruleId: string }`
  - `spansToSegments(line: LogicalLine, spans: Span[], keepExistingColors: boolean): Segment[]` — splits a span at row boundaries; when `keepExistingColors`, also splits around cells with `fgDefault === false` (those cells get no segment).
  - `nextScanDelay(now: number, lastScanAt: number): number` → `Math.max(50, lastScanAt + 150 - now)`.

- [ ] **Step 1: Write failing tests** with a fake `CellSource` built from rows of `{text, wrapped, colored?: number[]}` (helper in the test file; wide chars expanded to a width-2 cell followed by a width-0 cell):
  - `joins wrapped rows` — rows `"Connection ref"` + wrapped `"used"` → one line `"Connection refused"`; span over `refused` → segments `{row0,x11,width3}` and `{row1,x0,width4}`.
  - `reflow` — the same text wrapped at a different column gives segments matching the new split.
  - `wide chars` — `"日本 error"` → span of `error` maps to `x:5,width:5`.
  - `emoji surrogate pair` — `"😀 10.0.0.1"` → ip segment at `x:3`.
  - `combining mark` — `"é error"` where `é` is `e`+U+0301 in one cell → `error` at `x:2`.
  - `keepExistingColors` — cells 2–3 coloured inside a span `0..6` → segments `x0 w2` and `x4 w2`; with `false` → one segment `x0 w6`.
  - `firstRow inside a wrapped line starts at its head row`.
  - `nextScanDelay` — idle (`lastScanAt` 10 s ago) → 50; 20 ms after a scan → 130.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** `cells.ts`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(highlight): logical-line cell mapping and scan throttle`.

### Task 5: Matcher worker and watchdog client

**Files:**
- Create: `src/lib/highlight/matcher.worker.ts`, `src/lib/highlight/matcherClient.ts`, `src/lib/highlight/matcherClient.test.ts`

**Interfaces:**
- Consumes: `matchLine`, `MatchRule`, `Span`.
- Messages: main → worker `{ type: "match"; reqId: number; rules: MatchRule[]; lines: string[] }`; worker → main `{ type: "rule"; reqId: number; ruleId: string }` (from `matchLine`'s `onRule`; posted whenever the rule differs from the last one posted, so the last message received always names the rule currently running) and `{ type: "result"; reqId: number; spans: Span[][] }`.
- Produces:
  - `class MatcherClient { constructor(opts: { createWorker: () => Worker; timeoutMs?: number; onRulePaused?: (ruleId: string) => void }); match(lines: string[], rules: MatchRule[]): Promise<Span[][]>; readonly pausedRules: ReadonlySet<string>; dispose(): void }`
  - Requests are queued and run one at a time. On timeout (default 250 ms) the client terminates the worker, adds the last announced `ruleId` to `pausedRules`, calls `onRulePaused`, creates a new worker and retries the same request once without paused rules; a second timeout resolves with empty spans. Paused rules are filtered from every later request.
  - `getMatcher(): MatcherClient` — app-wide singleton using the Vite worker URL; `onRulePaused` logs `console.warn` in stage 1 (the user-facing notice comes with the stage 3 editor).

- [ ] **Step 1: Write failing tests** (real Bun workers, `createWorker: () => new Worker(new URL("./matcher.worker.ts", import.meta.url), { type: "module" })`):
  - `returns spans per line` — two lines, one rule → spans match `matchLine` output.
  - `pauses a catastrophic rule and still answers` — rules `bad` `^(a+)+$` and `ok` `b`, line `"a".repeat(40)+"! b"`, `timeoutMs: 100` → result has the `ok` span, `pausedRules` has `bad`, `onRulePaused` called once with `bad`.
  - `paused rule stays paused` — next `match` call returns without delay (< 100 ms) and without `bad`.
  - `queues concurrent requests` — two `match` calls in parallel resolve with their own results.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** worker and client.
- [ ] **Step 4: Run** → PASS; `bun run build` → PASS (Vite emits the worker as a separate asset; check `dist/assets/matcher.worker-*.js` exists).
- [ ] **Step 5: Commit** `feat(highlight): worker matcher with regex watchdog`.

### Task 6: Settings state, migration and Settings card

**Files:**
- Modify: `src/stores/useTerminalThemeStore.ts`, `src/components/settings/TerminalThemeTab.tsx` (highlight card, lines ~46–55 and ~289–336), `src/i18n/locales/{en,id,zh}/settings.ts`
- Create: `src/stores/terminalThemeMigrate.ts`, `src/stores/terminalThemeMigrate.test.ts`
- Delete: `src/lib/highlightPatterns.ts` (its last users are this card and the store)

**Interfaces:**
- Produces (store):
  - `interface HighlightSettings { enabled: boolean; keepExistingColors: boolean; inAltScreen: boolean; disabledBuiltinRules: string[] }`
  - `DEFAULT_HIGHLIGHT_SETTINGS = { enabled: true, keepExistingColors: true, inAltScreen: false, disabledBuiltinRules: [] }`
  - state `highlight: HighlightSettings`; actions `setHighlightSettings(patch: Partial<Omit<HighlightSettings,"disabledBuiltinRules">>)`, `setBuiltinRuleEnabled(qualifiedId: string, enabled: boolean)`; `resetDefaults` resets `highlight` too. Persist `version: 2` with `migrate: migrateTerminalThemeState`.
  - `migrateTerminalThemeState(persisted: unknown, version: number): unknown` in `terminalThemeMigrate.ts` (pure, so it is testable without Zustand). Old key map: `error|warning|success|info|debug|mac` → `common/<key>`; `ip` → `common/ipv4` and `common/ipv6`; a key set to `false` adds its ids to `disabledBuiltinRules`.
- i18n keys (`settings.terminal.*`): `highlightEnabled`, `highlightKeepColors`, `highlightKeepColorsDesc`, `highlightAltScreen`, `highlightAltScreenDesc`, `highlightRules.{mac,ipv4,ipv6,error,warning,success,info,debug}`; English copy: "Highlight keywords", "Keep colours set by programs", "Text that a program already coloured (ls, ip -c) is left as is.", "Highlight in full-screen apps", "Also highlight inside vim, less, htop and similar apps.", rule names "MAC address", "IPv4 address", "IPv6 address", "Errors", "Warnings", "Success", "Info", "Debug". Write `id` and `zh` translations.

- [ ] **Step 1: Write failing `terminalThemeMigrate.test.ts`:**
  - v1 with `{ip:false, debug:false, error:true}` → `disabledBuiltinRules` equals `["common/ipv4","common/ipv6","common/debug"]` (any order; compare as sets), other defaults applied, `themeId`/`font` untouched.
  - v1 without `highlight` → `highlight` equals defaults.
  - v1 with `highlight: null` or a non-object → defaults, no throw.
  - `undefined` persisted state → returns something the store accepts (defaults).
  - v2 state passes through unchanged.
- [ ] **Step 2: Run** `bun test src/stores` → FAIL.
- [ ] **Step 3: Implement** migration and store changes.
- [ ] **Step 4: Rework the card:** master toggle, two global toggles with descriptions, then one row per rule of `resolveProfile("common", BUILTIN_PROFILES, new Set())`: colour dot from `theme.semantic[rule.color]` (or the hex), translated name `t(\`settings.terminal.highlightRules.${rule.id}\`)`, monospace pattern preview (first 64 chars of `ruleSource`), toggle bound to `setBuiltinRuleEnabled`. Rule rows are disabled (dimmed) while the master toggle is off.
- [ ] **Step 5: Run** `bun test src` → PASS; `bun run build` → PASS.
- [ ] **Step 6: Commit** `feat(highlight): settings migration and rule toggles` (the files above, including the deletion).

### Task 7: New TerminalHighlighter, wiring and changelog

**Files:**
- Create: `src/lib/highlight/TerminalHighlighter.ts`
- Modify: `src/components/terminal/XtermView.tsx` (import at line 31; construction at ~1093–1102; `refresh()` at ~341 and `detach()` at ~633 keep their call sites), `CHANGELOG.md`
- Delete: `src/lib/terminalHighlighter.ts`

**Interfaces:**
- Consumes: `getMatcher` (Task 5), `readLogicalLines`, `spansToSegments`, `nextScanDelay` (Task 4), `resolveProfile`, `toMatchRules`, `BUILTIN_PROFILES` (Task 3), `HighlightSettings` (Task 6), `TerminalSemanticColors` (`src/lib/terminalThemes.ts`).
- Produces: `class TerminalHighlighter { constructor(term: Terminal, getConfig: () => HighlighterConfig); attach(): void; detach(): void; refresh(): void }` with `interface HighlighterConfig { settings: HighlightSettings; profileId: string; colors: TerminalSemanticColors }`. Same public surface as today, so XtermView changes only at construction (`profileId: "common"`, `settings: s.highlight`).

Behaviour to implement (decided in the spec; not unit-testable without xterm):
- Events `onWriteParsed`, `onScroll`, `onResize`, and `term.buffer.onBufferChange` schedule a scan with `nextScanDelay`; a pending timer is not reset.
- Scan: if `!settings.enabled`, or the active buffer is `alternate` and `!settings.inAltScreen` → dispose all decorations and stop. Otherwise read the viewport's logical lines, skip ones > 2000 chars, look up spans in an LRU cache (`Map<string, Span[]>`, cap 2000, key = line text) whose contents are cleared when the resolved rule set changes (key: profile id + `disabledBuiltinRules` joined), send misses to `getMatcher().match(...)`, then rebuild segments. A response is applied only if no newer scan started meanwhile.
- Decorations are keyed `"<absoluteRow>:<x>:<width>:<ruleId>:<fg>"`; keys still wanted are kept, others disposed, new ones created (`layer: "top"`, `foregroundColor` from token or hex, `backgroundColor` if set, underline/bold via `onRender` styles). Stop creating at 500.
- `refresh()` clears the cache key check and rescans with delay 0 (theme or settings change).

- [ ] **Step 1: Implement** `TerminalHighlighter.ts`; switch XtermView to it; delete the old file.
- [ ] **Step 2: Run** `bun test src` → PASS; `bun run build` → PASS.
- [ ] **Step 3: Manual check in `bun run tauri dev`** (local shell tab is enough; one SSH host if available). Each must hold:
  - `date; uptime` → times not highlighted; `ip -4 a` → addresses highlighted unless `ip -c` coloured them (then left as is); toggling "Keep colours set by programs" off recolours them.
  - `printf 'Connection ref%*sused\n' 0 ''` in a narrow pane so `refused` wraps → both parts red; widen the pane → still red after reflow.
  - `seq 1 100000 | sed 's/$/ error 10.0.0.1/'` → UI stays responsive, highlighting catches up within a fraction of a second after output stops and is visible during output.
  - Open `vim` or `htop` → no overlays; quit → overlays return. `clear` → no stale overlays.
  - Switch theme in Settings → colours change without reconnect. Turn a rule off → its highlights disappear in open terminals.
  - `echo '日本 error 😀 10.0.0.1'` → colours sit exactly on `error` and the address.
- [ ] **Step 4: Add the CHANGELOG entry** under `## [Unreleased]`:
```markdown
### Changed

- **Smarter keyword highlighting** — timestamps and code like `std::vec` are
  no longer mistaken for IP addresses, plural and past forms ("errors",
  "failed") are recognised, highlighting keeps up with continuous output and
  stays aligned on wrapped lines and wide characters. Text a program already
  coloured is left as is, and full-screen apps like vim and htop are not
  highlighted (both configurable in Settings → Terminal). (#PR)
```
- [ ] **Step 5: Commit** `feat(highlight): profile-driven terminal highlighter` (the three files above).
