# Changelog

All notable changes to Termimus (desktop app and self-hosted sync server) are
documented in this file. Full release notes, including contributor credits,
are on [GitHub Releases](https://github.com/termimus/termimus-ssh/releases).

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Update from inside the app** — Settings → General can now download and
  install a new version without opening the browser. Termimus checks the
  download's signature, and restarts only when you say so, after showing which
  sessions and tunnels will end. Versions before this one need one last manual
  update. (#118)

- **One-command install** — install or update Termimus on Linux, macOS and
  Windows by pasting one command from the README. It picks the right installer
  for your system and verifies the download first. (#117)

- **RPM packages and Linux ARM64** — releases now include an `.rpm` for Fedora
  and openSUSE, and every Linux format is also built for 64-bit ARM. (#117)

- **Russian interface** — choose Русский in Settings → General to use Termimus
  in Russian. The Quick Connect dialog, update notice and lock screen are now
  translated in every language too. (#97)

- **Nested host groups** — groups can now contain subgroups, to any depth.
  Create one with New Group from inside a group or with New Subgroup from a
  group's context menu, and move a group by choosing its Parent Group in
  Edit Group. A breadcrumb shows where you are, host counts include
  subgroups, and searching inside a group also finds hosts in its subgroups.
  (#95, part of #87)

- **Changed host key prompt** — when a server presents a different host key
  than the one you trusted, Termimus now shows both fingerprints and lets you
  trust the new key right away, instead of only an error that sent you to
  Known Hosts. The connection is still refused until you choose; press Retry
  after trusting the new key. (#100)

- **Import hosts from a file** — Hosts → Import adds many hosts at once from
  a CSV file, a plain list with one `user@host:port` per line, or your
  `~/.ssh/config` (Host aliases with HostName, User, Port and ProxyJump). A preview
  shows every row first, missing groups (such as `Prod/DB`) are created, and
  hosts that already exist can be skipped or updated. Passwords are never
  imported (you are asked for them when connecting); keys are linked by their Keychain name. A CSV template with
  examples can be downloaded from the dialog. (#102, part of #87)

- **FIDO2 security keys on Linux** — log in with an existing OpenSSH
  `ed25519-sk` or `ecdsa-sk` key on a hardware token such as a YubiKey.
  Import the key handle in Keychain and assign it to a host; Termimus asks
  you to touch the key, and for its PIN when the key requires one. The PIN is
  never saved. AppImage users need the system `libfido2` package.
  (#70, part of #64)
- **Terminal font weight** — choose Light, Regular or Medium for terminal text
  in Settings → Terminal & Theme, for example when text looks too thick. (#113)
- **Model list for AI providers** — the Model Identifier field now has a list
  of the models your provider offers, for OpenAI-compatible services, Anthropic
  and Ollama. Type to filter it, or enter any other model name. (#112)

- **Ghostty theme** — a new terminal color theme with the default colors of the
  Ghostty terminal, in Settings → Terminal & Theme. (#111)

- **Installed fonts in the terminal** — Settings → Terminal & Theme → Font
  Family now also lists the monospaced fonts installed on your computer, such
  as Nerd Font versions of Source Code Pro or Hack, with a search box. (#109)

- **Terminal animations** — two optional effects in Settings → Terminal &
  Theme, both off by default: the cursor stretches to its new position when
  it jumps, and a light sweeps across the selected text when you copy it. They
  stay off when your system asks for reduced motion. (#110)

### Changed

- **AI Copilot look** — AI providers now show the logo of their service or model,
  such as OpenAI, Claude, DeepSeek or Ollama, in Settings and the Copilot panel.
  AI Copilot has its own icon, and its settings page is simpler. (#119)
- **Known Hosts in the sidebar** — the trusted host keys list moved from Settings
  to its own Known Hosts page in the sidebar, with a search box. (#116)
- **Deleting a group** now moves its hosts and subgroups up to the parent
  group instead of to Ungrouped.
- **Smarter keyword highlighting** — timestamps and code like `std::vec` are
  no longer mistaken for IP addresses, plural and past forms ("errors",
  "failed") are recognized, and Cisco-style MAC addresses (`001a.2b3c.4d5e`)
  are highlighted. Highlighting keeps up with continuous output and stays
  aligned on wrapped lines and wide characters. Text a program already
  colored is left as is, and full-screen apps like vim and htop are not
  highlighted (both configurable in Settings → Terminal & Theme). A rule that
  repeatedly takes too long is paused instead of slowing the app, and
  Settings marks it with a Resume button; Settings also says when
  highlighting cannot run at all. (#93)
- **Hosts without a saved password** — a host set to Password login with
  the password field left empty, such as an imported host, no longer fails
  with "No password configured". Like `ssh user@host`, Termimus uses your SSH
  agent if one is running and otherwise asks for the password (or 2FA code)
  when connecting, for terminals, SFTP, tunnels and jump hosts. Clearing the
  password of a saved host now removes it. (#108, part of #87)

### Fixed

- **Ctrl shortcuts on non-Latin keyboard layouts** — Ctrl+C, Ctrl+D and other
  Ctrl+letter keys now work in the terminal when a layout such as Russian is
  active. Copy, paste, search, select all and clear work there too, and Ctrl+K
  opens Quick Connect. (#114)

- **macOS: connections to local network hosts** — Termimus now asks for the
  macOS Local Network permission, so SSH, SFTP and tunnels to LAN hosts no
  longer fail with "No route to host" (error 65) when the app is opened from
  Finder or the Dock. If the permission is denied, the error now explains
  where to allow it. (#80, part of #71)
- **High CPU usage while idle** — the pulsing "vault unlocked" and update
  indicators in the sidebar kept the app redrawing continuously, even with
  nothing open. They are now static. (#88)
- **Prompts with emoji** — the terminal now uses the same character widths as
  remote shells, so prompts containing emoji such as ⚡ (zsh's agnoster theme
  as root) no longer shift the cursor or garble line editing. (#90)
- **IP highlighting** — clock times like `14:41:16` are no longer highlighted
  as IPv6 addresses. (#89)
- **Terminal font size unit** — Settings showed the font size in points (pt),
  but the terminal has always used pixels. It now says px; the size of your
  text does not change. (#111)
- **Quick Connect to unsaved hosts** — typing an address such as
  `user@203.0.113.10` or `[2001:db8::1]:2222` in Quick Connect now connects
  instead of failing with "Host not found". Termimus uses your SSH agent if
  one is running and otherwise asks for the password. (#99, closes #94)
- **SFTP browser on Windows: other drives** — the local pane now has a drive
  picker next to the path, so you can browse and transfer files on D:, USB
  sticks and mapped network drives instead of only C:. Going up now stops at
  the root of the current drive. (#107, closes #103)
- **Copying from terminal apps over SSH** — full-screen apps such as OpenCode,
  vim and tmux can now put text on your clipboard from the remote session, so
  choosing Copy inside the app actually reaches your computer. (#106, closes #104)
- **Shift+Enter in terminal apps over SSH** — pressing Shift+Enter (and
  Ctrl+Enter or Alt+Enter) inside apps like OpenCode now inserts a new line
  instead of submitting the prompt, the same way it does in dedicated
  terminals. (#106, closes #105)

### Security

- **Dependency updates** — updated the SSH library and its RSA
  implementation to fix a timing side channel that could leak RSA private
  key material (Marvin Attack), and updated a cookie library used by the app
  framework.

## [0.10.0] - 2026-11-26

### Added

- **SSH agent authentication** — hosts can authenticate with a key held by
  the local SSH agent (`SSH_AUTH_SOCK` on Unix, the OpenSSH agent pipe on
  Windows) instead of a stored password or imported private key. This makes
  Bitwarden Desktop SSH keys work without copying private keys into
  Termimus. Agent errors name the agent endpoint, so a wrong or empty agent
  is easy to spot. (#78)
- **Windows Hello unlock** — the vault can be unlocked with fingerprint,
  face, or PIN on Windows. Previously biometric unlock was macOS-only
  (Touch ID). (#79)
- **Copilot follow-up questions** — a "Follow up" action on Copilot answers
  sends the next question with that answer as context, so questions like
  "and without sudo?" work. Only the earlier prompt and answer are sent,
  never the earlier terminal output. (#83)
- **Terminal-set (OSC) titles** — the title a program sets is shown next to
  the host label in the pane header and in the tab tooltip. A new toggle in
  Settings → Terminal ("Use terminal-set title as tab name", off by default)
  shows it on the tab instead of the host name. (#69)
- **Select to copy, right-click to paste** — a new toggle in Settings →
  Terminal (off by default) copies selected text automatically and pastes
  on right-click. (#58)
- **Keychain key generation** — generate Ed25519, RSA, or ECDSA P-256 key
  pairs from the credential modal. Key cards show key type and fingerprint,
  and identity cards get a "Copy username" action. (#52)
- **Snippet tag filter** — filter snippets by tag, with per-tag counts. (#53)
- **Error boundaries** — a crash in one view now shows a recoverable error
  screen instead of blanking the whole window. (#47)

### Changed

- **Copilot history is per host** — each saved host keeps its own history,
  and a running request on one host no longer blocks others. Explain answers
  render as Markdown with selectable text and Copy / Insert / Run buttons
  per code block; Run goes through the same risk confirmation as generated
  commands. (#81)
- **Keychain, Snippets, Tunnels, and Workspaces pages** share one header,
  search, and card layout. Tunnels can be searched by name, host, or port;
  workspace cards show per-pane online status and missing hosts. (#50, #52,
  #53, #54)
- **Safer deletes** — deleting a credential or host warns when hosts or
  workspace presets still use it. (#47, #52)

### Fixed

- **Old SSH servers** — routers, switches, and Dropbear/vendor servers that
  only offer older key exchange, AES-CBC, or SHA-1 MACs no longer fail with
  "No common Kex algorithm". Modern servers negotiate exactly as before.
  (#74, closes #32)
- **Tunnels: Stop** now closes active forwarded connections, not just the
  listener. (#75, closes #60)
- **Tunnels: half-close** — a target that sends a reply and half-closes the
  connection now still receives the client's follow-up data. (#76,
  closes #61)
- **Tunnels: busy state** — starting or stopping one tunnel no longer shows
  a spinner on the wrong card; tunnels whose host was deleted can't be
  started. (#54)
- **Live sync** — bursts of sync events from the relay no longer get
  silently dropped. Older self-hosted relays keep working. (#77, closes #63)
- **Vault import and sync** — credentials from a backup or sync bundle of a
  different vault are skipped instead of imported as unreadable data. A
  device with an outdated vault stops pushing and offers to restore from the
  server copy. (#66, #73, closes #62)
- **Backup "Replace All" import** is now all-or-nothing: a failed import
  leaves existing data untouched, and a safety snapshot is always written
  first. (#65, closes #59)
- **Workspaces** — launching a preset no longer mounts one session in two
  panes, saving a split no longer substitutes the wrong host for local or
  deleted panes, and presets with unsupported layouts are skipped on import.
  (#46, #48)
- **Connection progress overlay** is usable in small split panes, and its
  Close button only closes that pane's session. (#49)

## [0.9.0] - 2026-11-12

- **AI Terminal Copilot (bring your own key)** — OpenAI-compatible,
  Anthropic, or local Ollama providers; natural language → shell command
  (`Alt+I` / `⌘I` or inline `# prompt`) and error explanations. Commands are
  never auto-executed and secrets are redacted. (#38, #43)
- **Keyboard-interactive 2FA** for terminal, SFTP, and tunnels. (#40,
  closes #39)
- **Remote (`-R`) and dynamic SOCKS5 (`-D`) port forwarding**, with a new
  tunnel setup flow. (#34, #44, closes #31)
- **Cloud-to-cloud SFTP transfers** between two saved hosts. (#36)
- **Simplified Chinese (`zh`)** UI language. (#35, closes #25)
- **Security** — russh 0.50 → 0.65 (22 advisories, including pre-auth DoS)
  and other dependency updates; terminal and SFTP sessions reject
  server-opened forwarded channels. (#41, #44)

[Full release notes](https://github.com/termimus/termimus-ssh/releases/tag/v0.9.0)

## [0.8.0] - 2026-10-31

- **Internationalization** — full English and Bahasa Indonesia UI, with a
  language switcher in Settings → General. (#28)
- **App lock screen** — lock the app from the header padlock. (#21, #26)
- **Offline Nerd Font / Powerline symbols** for p10k, starship, and similar
  prompts. (#27, #29)
- **SFTP polish** — searchable host select, duplicate-file conflict dialog,
  and byte-based transfer progress. (#22)
- **Split and duplicate for local terminal sessions**. (#30)
- **Security hardening** — SFTP download path traversal protection, TOFU
  fails closed, sync secrets in the OS keyring, strict CSP, local shells
  limited to `/etc/shells`, and the sync server requires an auth token by
  default. (#24)
- Closing a tab aborts its in-flight SSH connect and cleans up jump hosts.
  (#20)

[Full release notes](https://github.com/termimus/termimus-ssh/releases/tag/v0.8.0)

## [0.7.0] - 2026-10-09

- **SFTP multi-select and recursive bulk transfers**, inline filter, and
  virtualized lists for very large directories. (#19)
- **SSH keepalives** at TCP and protocol level, so idle sessions and tunnels
  behind NAT or firewalls no longer freeze or drop. (#18)
- **Persistent Home tab** (`Alt+H`) and distraction-free terminal layout.
- Instant tab switching — terminal tabs stay mounted in the background.

[Full release notes](https://github.com/termimus/termimus-ssh/releases/tag/v0.7.0)

## [0.6.2] - 2026-10-02

- Fixed dropdowns being clipped inside scrollable lists.
- Fixed the sync Server URL field making `http://` impossible to type.

[Full release notes](https://github.com/termimus/termimus-ssh/releases/tag/v0.6.2)

## [0.6.1] - 2026-10-02

- Fixed sync to plain-HTTP relays (e.g. LAN IPs) failing with
  `TypeError: Load failed` on Linux; relay requests now go through the Rust
  backend.
- Sync status badge shows accurate states (Ready, Syncing, Connected,
  Connection error) and checks the relay when the tab opens.

[Full release notes](https://github.com/termimus/termimus-ssh/releases/tag/v0.6.1)

## [0.6.0] - 2026-10-02

- **Local terminal (PTY)** — run local shells alongside SSH sessions, with
  split panes, broadcast, and snippets. (#13)
- **Touch ID vault unlock** on macOS. (#11)
- **Terminal themes**, font controls, and keyword highlighting; fonts are
  bundled offline. (#5)
- **Workspace presets stored in SQLite**, included in backups and sync. (#4)
- Vault usability: cancellable unlock prompt, silent manual lock, and an
  unlock prompt when connecting while locked. (#14)
- Sync: last-write-wins for folders and debounced auto-push. (#7)
- macOS fullscreen and `F11` / `Cmd+Ctrl+F` shortcuts. (#9)

[Full release notes](https://github.com/termimus/termimus-ssh/releases/tag/v0.6.0)

## Pre-releases (0.1.0 – 0.5.1)

Early development builds, summarized. See
[GitHub Releases](https://github.com/termimus/termimus-ssh/releases) for
details.

- **0.5.1** (2026-09-30) — SSH ProxyJump / bastion hosts, terminal search
  (`Ctrl+F`), redesigned tab bar with middle-click close, compact host list
  view, duplicate host, Linux distro auto-detection, throttled background
  ping.
- **0.4.7** (2026-09-30) — lower typing latency (`TCP_NODELAY`, zero-delay
  echo with burst coalescing).
- **0.4.6** (2026-09-30) — fixed splitting a new session into an existing
  split layout; workspace name shown on the tab.
- **0.4.5** (2026-09-30) — fixed pasting from other apps on Linux;
  responsive header tab row.
- **0.4.4** (2026-09-29) — fewer terminal re-renders, batched SSH output,
  fixed pane-switch flash.
- **0.4.3** (2026-09-28) — update checker, redesigned connection progress
  overlay, SSH connect reliability fixes.
- **0.4.2** (2026-09-28) — snippet sidebar and sync, terminal shortcuts,
  context menus across the app.
- **0.3.0** (2026-09-28) — self-hosted sync overhaul: restore from sync,
  deletion sync, live sync heartbeat, enforced E2EE, atomic master password
  change.
- **0.2.1** (2026-09-24) — multi-server workspaces with split layout
  presets, input broadcast, tab reordering.
- **0.1.0 / 0.1.1** (2026-09-23) — initial release: SSH terminal, SFTP,
  encrypted keychain, port forwarding, snippets, optional self-hosted sync.

[Unreleased]: https://github.com/termimus/termimus-ssh/compare/v0.10.0...HEAD
[0.10.0]: https://github.com/termimus/termimus-ssh/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/termimus/termimus-ssh/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/termimus/termimus-ssh/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/termimus/termimus-ssh/compare/v0.6.2...v0.7.0
[0.6.2]: https://github.com/termimus/termimus-ssh/compare/v0.6.1...v0.6.2
[0.6.1]: https://github.com/termimus/termimus-ssh/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/termimus/termimus-ssh/compare/v0.5.1...v0.6.0
