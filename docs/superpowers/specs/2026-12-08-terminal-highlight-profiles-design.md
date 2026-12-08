# Terminal highlighting profiles — design

Status: draft for approval · 2026-12-08

## Why

Termimus highlights terminal output with seven hard-coded regex categories
(`src/lib/highlightPatterns.ts`) that apply identically to every host. The
owner manages Linux servers and network gear (Cisco IOS XE, Juniper Junos,
FortiGate FortiOS 7.6, Dell switches). A single global rule set is both too
noisy (Linux words on a switch) and too poor (nothing for interface names,
link states, syslog severities, vendor CLI errors). They also want to write
or import their own regex rules as JSON, the way muxus
(github.com/FloSch62/muxus, MIT) does.

Current defects found while reviewing (verified by running the regexes):

- `12:34:56` (any timestamp) and `::add` (from `std::vec::add`) match as IP
  addresses; `999.999.1.1` matches as IPv4.
- `errors`, `warnings`, `is down` are not matched (`\b(error)\b` only).

Found by reading the code (not reproduced):

- The scan is debounced on every write, so a continuous stream (`tail -f`)
  can postpone highlighting until output stops.
- Each line is scanned separately; a token wrapped onto the next row is lost.
- String index is used as the cell column, so wide characters (CJK, emoji)
  shift the colour.

## Goals

1. Built-in profiles: **Common**, **Linux**, **Debian family**, **RHEL
   family**, **Cisco IOS / IOS XE**, **Dell OS10**, **Juniper Junos**,
   **FortiOS**. Dell OS9 and N-series reuse the Cisco profile (their CLI is
   IOS-like).
2. A profile is chosen per host: Auto (from the detected Linux distro), a
   specific profile, or Off. A per-session override in the terminal covers
   jumping from a Linux box to a switch.
3. User profiles: created in Settings, edited as a rule list or as raw JSON,
   imported/exported as JSON files, can extend a built-in profile. muxus
   profile files can be imported.
4. User profiles and host assignments are stored in the app database and
   travel with backup and sync (option A, chosen by the owner).
5. Fix the engine defects above.

## Non-goals

- Automatic detection of network devices (Cisco/Junos/FortiOS). Network gear
  has no `/etc/os-release`; detection by SSH banner or probing commands needs
  real hardware to validate. Later, separate work.
- Recolouring by rewriting the byte stream (ANSI injection).
- Highlighting user input as it is typed (shell syntax highlighting).
- Shipping muxus's own rule sets (they are Nokia-only anyway).

## Anti-goals (failure even if it "works")

- Copy/paste gets polluted, or curses apps (vim, htop) render wrongly.
- A bad user regex freezes the UI.
- An older client or older relay, syncing with a newer one, silently wipes
  profiles or host assignments.
- A switch is highlighted with Linux rules by default (more noise than now).

## Constraints

- Overlay rendering stays: xterm decorations, buffer untouched
  (AGENTS.md, terminal lifecycle rules).
- Strict CSP (`script-src 'self'`): any worker must be a bundled file
  (Vite `new Worker(new URL(...), { type: "module" })`), never a blob.
- Client ↔ sync-server compatibility rules in AGENTS.md: new bundle fields
  are optional (`#[serde(default)]`); older clients must not erase newer
  data.
- i18n for every user-facing string in en/id/zh; colours via theme tokens.
- Regex flavour is JavaScript `RegExp` (lookbehind and `d` flag are available
  in WebKitGTK/WebView2/WKWebView versions Tauri v2 targets).

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | User profiles + host assignment in SQLite, carried by backup/sync | Portable across devices; needs DB table, bundle field, merge rules and compatibility tests |
| B | Local-only (zustand `persist`) | Simplest; profiles do not follow the user; moving to A later needs a migration |
| C | Profile files in a folder on disk | Easy to edit in an external editor; no sync, file watching, worse UX in-app |

Built-in profiles are not stored in the DB under any approach: they ship with
the app as JSON files and update with it.

## Design

### Profile file format

Built-in profiles are JSON files in this exact format (`src/lib/highlight/
profiles/*.json`), so the format is exercised by the app itself.

```json
{
  "format": "termimus-highlight",
  "version": 1,
  "profiles": [{
    "id": "my-cisco",
    "name": "Core switches",
    "extends": "cisco-ios",
    "disable": ["cisco-ios/stp-states"],
    "rules": [
      { "id": "uplinks", "name": "Uplinks",
        "pattern": "\\bTe1/1/[1-4]\\b", "color": "info", "underline": true },
      { "id": "errdis", "name": "Err-disabled",
        "words": ["err-disabled", "errdisable"], "color": "#ff5555",
        "bold": true, "priority": 90 },
      { "id": "status", "name": "Status value only",
        "pattern": "Status:\\s+(\\w+)", "group": 1, "color": "warning" }
    ]
  }]
}
```

Rule fields:

| Field | Type | Notes |
|---|---|---|
| `id` | string, required, ≤100, unique in profile | Referenced by `disable`; inherited ids are `profileId/ruleId` |
| `name` | string, optional | Shown in UI |
| `pattern` | string | JS regex source. Exactly one of `pattern` / `words` |
| `words` | string[] | Literal words, compiled to `\b(?:w1\|w2)\b`, escaped |
| `flags` | string | Subset of `i`, `u`; `g`/`d` are added internally |
| `group` | int, default 0 | Capture group to colour (uses the `d` flag) |
| `color` | token or `#rrggbb` | Tokens: `error warning success info debug ip mac command interface keyword muted` |
| `background` | token or `#rrggbb`, optional | |
| `bold`, `underline` | bool | |
| `priority` | int 0–100, default 50 | Higher wins on overlapping matches; ties → earlier rule |
| `enabled` | bool, default true | |
| `examples` | string[], ≤10, optional | Sample text shown in Settings instead of the regex; built-in examples are tested to match their rule |

Profile fields: `id` (slug, unique, must not collide with built-in ids),
`name`, `extends` (one profile id, optional; chains allowed, cycles rejected,
depth ≤ 4), `disable` (inherited rule ids), `rules`.

Unknown fields are ignored (forward compatibility); unknown `version` > 1
is rejected with a clear message. Limits: file ≤ 2 MiB, ≤ 100 profiles,
≤ 200 rules/profile, pattern ≤ 1000 chars. Validation on save/import
compiles every pattern and reports the first bad rule by name and index;
a pattern that only matches the empty string is rejected.

**muxus import:** a file with `"format": "muxus-keyword-highlighting-profiles"`
is converted: `keyword` + `regex:false` → escaped literal; `wholeWord` →
`\b…\b`; `caseSensitive:false` → flag `i`; `foreground`/`background` → hex
colours. The user sees an import preview before saving.

### New theme tokens

`interface`, `keyword`, `muted` are added to `TerminalSemanticColors`. To
avoid touching every theme by hand, a theme may omit them; defaults come from
its ANSI palette (`blue`, `magenta`, `brightBlack`).

### Built-in profiles

Inheritance: `common` ← `linux` ← `debian` / `rhel`; `common` ← `cisco-ios` ←
`dell-os10`; `common` ← `junos`; `common` ← `fortios`.

Rule content, in short (full regexes are written during implementation and
locked by fixtures):

- **common** — IPv4 with octets 0–255, optional `/prefix` or `:port`, not
  adjacent to digits/dots; IPv6 requiring hex groups (rejects times and
  `::word`); MAC in `aa:bb:..`, `aa-bb-..` and Cisco `aabb.ccdd.eeff`;
  error words incl. plurals/past (`errors`, `failed`, `failures`, `fatal`,
  `critical`, `denied`, `refused`, `timeout`, `timed out`, `unreachable`);
  warning, success, info, debug word sets.
- **linux** — syslog/journal timestamps and kernel `[ 12.345678]` muted;
  systemd `active (running)` / `failed` / `inactive (dead)`; `Permission
  denied`, `No such file or directory`, `command not found`, `Segmentation
  fault`, `Out of memory`, `Killed process`.
- **debian** — apt `E:` / `W:` / `Err:` lines, `Hit:`/`Get:` muted, dpkg
  `error processing package`, `Setting up`.
- **rhel** — dnf/yum `Error:`, `Problem:`, `Complete!`, `Nothing to do.`,
  SELinux `avc:  denied`.
- **cisco-ios** (IOS, IOS XE; also used for Dell OS9 / N-series) —
  interface names long and short (`GigabitEthernet|Gi`, `TenGigabitEthernet|Te`,
  `TwentyFiveGigE|Twe`, `FortyGigabitEthernet|Fo`, `HundredGigE|Hu`,
  `FastEthernet|Fa`, `Ethernet|Eth`, `Port-channel|Po`, `Vlan`, `Loopback|Lo`,
  `Tunnel|Tu`, `Serial|Se`, `AppGigabitEthernet|Ap`, `mgmt`) with `n/n/n.sub`
  numbering → `interface`; `administratively down` → warning, `up` / `down`
  in status contexts (`is up`, `line protocol is down`, table columns) →
  success / error; `err-disabled` error, `notconnect` muted, `connected`
  success; syslog `%FACILITY-SEV-MNEMONIC` coloured by severity digit
  (0–3 error, 4 warning, 5–6 info, 7 debug); CLI errors `% Invalid input
  detected at '^' marker.`, `% Incomplete command.`, `% Ambiguous command`,
  `% Unknown command` and the `^` marker line; prompt `host(config-if)#`
  → `command`; `shutdown`/`no shutdown`, `permit`/`deny` → keyword
  success/error; BGP `Idle/Active/Connect/OpenSent/OpenConfirm/Established`,
  OSPF `FULL/2WAY/INIT/DOWN/EXSTART/EXCHANGE/LOADING`, STP
  `FWD/BLK/LRN/LIS/BKN`, `forwarding/blocking`; `Building configuration...`
  and `[OK]`.
- **dell-os10** — `ethernet1/1/1`, `port-channel10`, `vlan100`,
  `mgmt1/1/1`, `loopback0`; `% Error:` lines; prompts like
  `OS10(conf-if-eth1/1/1)#`. Marked “not verified on hardware” in the UI
  description until someone confirms it.
- **junos** — interfaces `(ge|xe|et|mge|fe|so|at|t1|e1)-n/n/n(:n)(.unit)`,
  `ae\d+`, `irb`, `vlan`, `lo0`, `em\d`, `fxp\d`, `me\d`, `vme`; `show
  interfaces terse` Admin/Link `up`/`down`; BGP `Establ`/`Established`
  success, `Active`/`Connect`/`Idle (...)`/`OpenSent`/`OpenConfirm`
  warning/error, route counts `n/n/n/n` muted; prompts `user@host>` /
  `user@host#` and `[edit ...]` → `command`; `error:` lines, `syntax error`,
  `unknown command.`, `missing mandatory statement` → error; `commit
  complete`, `configuration check succeeds` → success; `inactive:` warning;
  alarms `Major`/`Minor`; `## Last commit:` muted.
- **fortios** — block keywords at line start (`config edit set unset next
  end append select unselect`) → keyword; `enable`/`disable`,
  `accept`/`deny` → success/error; `Command fail. Return code -N`, `Command
  parse error before '…'`, `value parse error before`, `entry not found in
  datasource`, `node_check_object fail!` → error; prompts `FGT (port1) #`,
  `FGT (vdom) #` → `command`; log key=value pairs — `action="deny"`,
  `level="error|warning|notice"` coloured by value, keys muted.

Sources consulted for formats: Juniper `show interfaces terse` and `show bgp
summary` reference (Junos 13.1), Fortinet FortiOS 7.6 CLI error-code page
and `config system interface` reference, Cisco `show ip interface brief`
documentation. Dell OS10 pages could not be fetched; Dell rules rest on the
documented `ethernet1/1/1` naming and IOS-like CLI.

Fixtures are short sample outputs written for the tests (modelled on the
documented formats, not copied from vendor docs). The owner can later
contribute real (sanitised) outputs to tighten the rules.

### Selecting a profile

- **Host field** `highlight_profile` (TEXT): `"auto"` (default for new
  hosts), `"off"`, or a profile id. A missing/unknown id falls back to Auto
  with a warning badge in the host editor.
- **Auto** maps `os_icon`: ubuntu, debian, kali, mint, popos, elementary,
  raspbian → `debian`; rhel, centos, rocky, almalinux, fedora, amazon →
  `rhel`; other Linux slugs → `linux`; no detection → `common`. Local shell
  sessions use `linux` (or `common` on Windows).
- **Session override:** a “Highlighting” item in the terminal tab/context
  menu lists profiles + Off; it applies to this session only and is not
  saved. The tab shows the active profile name in its tooltip.
- **Settings** keep a global master switch and a global “don't recolour
  text that already has a colour” switch (default on: `ls --color`, `ip -c`
  keep their own colours, checked via the cell's `isFgDefault()`), plus
  “highlight in full-screen apps (vim, less, htop)” (default off: the
  alternate buffer is skipped).

### Storage, backup, sync

- Table `highlight_profiles(id TEXT PRIMARY KEY, name TEXT NOT NULL,
  body TEXT NOT NULL /* profile JSON */, created_at, updated_at)`.
  The Rust side stores `body` as an opaque JSON string and validates only
  that it parses; rule validation lives in TypeScript (single source of
  truth, same code for UI and import).
- `hosts.highlight_profile TEXT` added via `ALTER TABLE`. In `save_host`,
  `COALESCE(excluded.highlight_profile, hosts.highlight_profile)` — the same
  rule as `os_icon` — so a host saved by an older client (field absent →
  NULL) keeps its assignment. Because of that, "Auto" is the explicit string
  `"auto"`, never NULL; NULL read from the DB is treated as Auto.
- `import_backup_bundle` with `replace_all` deletes and re-inserts all hosts
  (used by backup restore and by sync pull "Replace All"). Before the
  delete it saves the `id → highlight_profile` map and restores it for hosts
  whose incoming value is NULL, so a pull of a snapshot written by an older
  client does not reset every host to Auto. Restoring a genuinely old backup
  file keeps current assignments for hosts with the same ids, which is the
  expected outcome.
- `BackupBundle.highlight_profiles: Option<Vec<HighlightProfileRow>>` with
  `#[serde(default, skip_serializing_if = "Option::is_none")]`. `None`
  (bundle from an older client) means "no information": import leaves the
  table untouched, even with `replace_all`. `Some(vec![])` from a newer
  client is a real empty list. Deletions go through the existing tombstones
  with entity type `highlight_profile`. Import merges by id with the same
  newer-`updated_at`-wins rule as other entities.
- Old relay: it stores encrypted snapshots and never parses them, so no
  server change. Old client: ignores the unknown field when reading; when
  it writes a snapshot back it omits `highlight_profiles`. The newer client
  must treat an absent list as "no information", not "delete all" —
  deletion happens only via tombstones. Unit tests cover both directions.
- The settings toggles currently in `useTerminalThemeStore.highlight` are
  migrated (persist `version` 2) to the new global switches; categories the
  user had turned off go into a local `disabledBuiltinRules` list (ids such
  as `common/ip`), applied on top of whatever profile is active, so nobody's
  current setup changes on upgrade. This list stays a per-device setting
  (it exists from stage 1, before the DB table in stage 3).

### Engine

`src/lib/highlight/` replaces `highlightPatterns.ts` and
`terminalHighlighter.ts`:

- `schema.ts` — types, validation, muxus conversion, `extends` resolution.
- `compile.ts` — resolved profile → compiled rule list (cached by profile id
  + `updated_at`).
- `match.ts` — pure function `(text, rules) → spans`, overlap resolution by
  priority. No DOM, no xterm: unit-testable.
- `matcher.worker.ts` — runs `match.ts` in a Web Worker. Before each rule
  it posts `{ruleId}`; if a request is not answered in 250 ms the main thread
  terminates the worker, pauses that rule for the session, shows a notice,
  marks the rule in the editor, and restarts the worker without it.
- `TerminalHighlighter` (xterm side):
  - scans the viewport only, throttled (first scan ≤ 50 ms after output, then
    at most every 150 ms while output continues) instead of a pure debounce;
  - joins wrapped rows (`isWrapped`) into one logical line before matching
    and splits spans back to rows;
  - maps string offsets to cell columns (wide chars) using the buffer line;
  - caches spans per logical line (keyed by text) so scrolling and repeated
    scans reuse results; decorations for rows that are still visible and
    unchanged are kept instead of disposed and recreated;
  - skips a whole match when any of its cells has a non-default foreground
    and the setting is on (never highlight fragments such as a lone `/24`);
  - caps decorations per frame (keep ~500) and skips logical lines over
    2000 chars, as today.

### Settings UI

A new **Highlighting** tab in Settings (the current card on the terminal
tab moves there):

- Profile list: built-ins (read-only, “Duplicate” button) and user
  profiles (rename, delete, export). “Import…” accepts Termimus and muxus
  files, shows a preview and conflicts (same id → replace / keep both).
  “Export all”.
- Profile editor: rule rows (colour swatch, name, pattern or words, flags
  `Aa`, priority, enable), inherited rules shown greyed with a per-rule
  disable checkbox, “Edit as JSON” with validation that names the bad rule.
- **Test area:** a text box (pre-filled with the profile's fixture sample)
  rendered with the profile's highlighting, so users see the result before
  saving.
- Host editor: “Highlighting profile” select (Auto · Off · profiles).

### Delivery in stages (one PR each)

1. **Engine + common fixes** — new `src/lib/highlight/` with the `common`
   profile replacing the 7 categories, all engine fixes, settings
   migration, worker. No visible change except better matching. (`linux`
   waits for stage 2: without per-host selection it would also apply to
   switches.)
2. **Built-in vendor profiles + selection** — linux, debian, rhel, cisco-ios,
   dell-os10, junos, fortios; host field (DB column, sync); Auto mapping;
   session override; theme tokens.
3. **User profiles** — DB table, bundle/tombstones, Settings tab, JSON
   editor, import/export (incl. muxus), test area.

Each stage: en/id/zh strings, a `CHANGELOG.md` `[Unreleased]` entry, `bun
run build`, `cargo check`/`test`/`clippy` when Rust changes. Work happens on
branches cut from `main`.

### Tests

- **Frontend (new):** `bun test` (built into Bun, no new dependency) for
  `src/lib/highlight/**/*.test.ts`: schema validation, muxus conversion,
  `extends`/`disable` resolution, overlap/priority, wrapped-line splitting,
  and one fixture file per built-in profile asserting which tokens get which
  colour — including the false positives found today (times, `::word`,
  `999.999.1.1`). Test files are excluded from the `tsc` app build or typed
  with `bun-types`; add `bun test` to the Verification section of AGENTS.md
  and to CI.
- **Rust:** `highlight_profiles` CRUD; bundle round-trip; old-bundle
  (no field) import keeps existing profiles, in merge and in `replace_all`;
  `save_host` with NULL `highlight_profile` keeps the stored value;
  `replace_all` with an old bundle keeps host assignments; tombstone
  deletion.

## Calls made by Claude (owner may override)

- Alternate screen (vim/less/htop) not highlighted by default.
- Already-coloured text not recoloured by default.
- Built-ins are read-only; customise by duplicating or extending.
- Rule validation lives in TypeScript; Rust stores profile JSON opaquely.
- Dell OS9/N-series share the Cisco profile; Dell OS10 has its own.
- One `extends` parent per profile (no multiple inheritance).
- Fixtures are synthetic; real device output is welcome later.

## Left to the implementer

Exact regexes for each built-in rule (bounded by the fixtures), component
structure of the Settings tab, colour defaults for the three new tokens per
theme, worker message protocol details, decoration-reuse bookkeeping.
