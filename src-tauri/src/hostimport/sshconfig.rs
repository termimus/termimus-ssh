//! Reads hosts out of an OpenSSH client config (`~/.ssh/config`).
//!
//! Every concrete alias of a `Host` line becomes one row, with its settings
//! resolved the way `ssh` does: each `Host` block whose patterns match the
//! alias applies in file order, and the first value obtained for a keyword
//! wins (so `Host *` defaults at the end fill in what is left).
//!
//! Only what Termimus can store is read: `HostName`, `User`, `Port` and
//! `ProxyJump`. `IdentityFile` is reported but not imported (keys belong in
//! the Keychain). `Match` blocks and `Include` are not followed.

use super::RawRow;

/// One `Host` block: its patterns and its `keyword value` lines.
struct Block {
    line: usize,
    patterns: Vec<String>,
    settings: Vec<(String, String)>,
}

/// Splits `Keyword value`, `Keyword=value` or `Keyword = "value"`.
fn split_line(line: &str) -> Option<(String, String)> {
    let line = line.trim();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    let end = line.find(|c: char| c.is_whitespace() || c == '=').unwrap_or(line.len());
    let keyword = line[..end].to_ascii_lowercase();
    let rest = line[end..].trim_start();
    let rest = rest.strip_prefix('=').unwrap_or(rest).trim();
    Some((keyword, rest.to_string()))
}

/// Splits a value into words, honouring quotes. Like OpenSSH, a word that
/// starts with an unquoted `#` begins a comment.
fn words(value: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    for c in value.chars() {
        match (quote, c) {
            (Some(q), c) if c == q => quote = None,
            (Some(_), c) => cur.push(c),
            (None, '"' | '\'') => quote = Some(c),
            (None, '#') if cur.is_empty() => break,
            (None, c) if c.is_whitespace() => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            (None, c) => cur.push(c),
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn first_word(value: &str) -> String {
    words(value).into_iter().next().unwrap_or_default()
}

/// `ssh_config` patterns: `*` matches any run, `?` one character.
fn glob(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.to_lowercase().chars().collect();
    let t: Vec<char> = text.to_lowercase().chars().collect();
    let (mut pi, mut ti) = (0, 0);
    let (mut star, mut mark) = (None, 0);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            pi += 1;
            mark = ti;
        } else if let Some(s) = star {
            pi = s + 1;
            mark += 1;
            ti = mark;
        } else {
            return false;
        }
    }
    p[pi..].iter().all(|&c| c == '*')
}

/// A block applies when a positive pattern matches and no negated one does.
fn block_matches(patterns: &[String], alias: &str) -> bool {
    let mut matched = false;
    for p in patterns {
        if let Some(neg) = p.strip_prefix('!') {
            if glob(neg, alias) {
                return false;
            }
        } else if glob(p, alias) {
            matched = true;
        }
    }
    matched
}

fn is_concrete(pattern: &str) -> bool {
    !pattern.contains(['*', '?', '!'])
}

/// Expands the `%h` (alias) and `%%` tokens `HostName` may contain.
fn expand_hostname(value: &str, alias: &str) -> String {
    value.replace("%%", "\u{0}").replace("%h", alias).replace('\u{0}', "%")
}

/// The host part of a `ProxyJump` hop (`[user@]host[:port]`), which is
/// matched against host labels.
fn jump_target(value: &str) -> Option<String> {
    let first = first_word(value);
    if first.is_empty() || first.eq_ignore_ascii_case("none") {
        return None;
    }
    let hop = first.split(',').next().unwrap_or(&first);
    let host = hop.rsplit('@').next().unwrap_or(hop);
    let host = match host.strip_prefix('[') {
        Some(inner) => inner.split(']').next().unwrap_or(inner),
        None if host.matches(':').count() == 1 => host.split(':').next().unwrap_or(host),
        None => host,
    };
    Some(host.to_string())
}

pub(super) fn parse_ssh_config(text: &str, warnings: &mut Vec<String>) -> Vec<RawRow> {
    let mut blocks: Vec<Block> = Vec::new();
    // Settings before the first `Host` line apply to every host.
    let mut global = Block { line: 0, patterns: vec!["*".into()], settings: Vec::new() };
    let mut in_match = false;
    let mut skipped_match = false;
    let mut includes = Vec::new();

    for (i, raw) in text.lines().enumerate() {
        let Some((keyword, value)) = split_line(raw) else { continue };
        match keyword.as_str() {
            "host" => {
                in_match = false;
                blocks.push(Block { line: i + 1, patterns: words(&value), settings: Vec::new() });
            }
            "match" => {
                in_match = true;
                skipped_match = true;
            }
            "include" => includes.push(value),
            _ if in_match => {}
            _ => {
                let target = blocks.last_mut().unwrap_or(&mut global);
                target.settings.push((keyword, value));
            }
        }
    }
    if skipped_match {
        warnings.push("Match blocks are not supported and were skipped.".to_string());
    }
    if !includes.is_empty() {
        warnings.push(format!(
            "Included files are not read: {}. Import them separately.",
            includes.join(", ")
        ));
    }

    let mut ordered = vec![global];
    ordered.extend(blocks);

    let mut rows = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut skipped_patterns = false;
    for block in &ordered[1..] {
        for alias in &block.patterns {
            if !is_concrete(alias) {
                skipped_patterns = true;
                continue;
            }
            if !seen.insert(alias.to_lowercase()) {
                continue;
            }

            let get = |key: &str| -> Option<String> {
                ordered
                    .iter()
                    .filter(|b| block_matches(&b.patterns, alias))
                    .flat_map(|b| b.settings.iter())
                    .find(|(k, _)| k == key)
                    .map(|(_, v)| v.clone())
            };
            let hostname = get("hostname").map(|v| expand_hostname(&first_word(&v), alias));
            let user = get("user").map(|v| first_word(&v));
            let port = get("port").map(|v| first_word(&v));
            let jump = get("proxyjump").and_then(|v| jump_target(&v));
            let identity = get("identityfile").map(|v| first_word(&v));
            let proxy_command = get("proxycommand");

            let mut notes = Vec::new();
            if let Some(file) = identity {
                notes.push(format!(
                    "IdentityFile {file} is not imported: add the key to the Keychain or use the SSH agent"
                ));
            }
            if proxy_command.is_some() {
                notes.push("ProxyCommand is not supported and was ignored".to_string());
            }
            if get("proxyjump").is_some_and(|v| first_word(&v).contains(',')) {
                notes.push("Only the first ProxyJump hop is used".to_string());
            }

            rows.push(RawRow {
                line: block.line,
                label: Some(alias.clone()),
                address: hostname.unwrap_or_else(|| alias.clone()),
                port,
                username: user,
                jump,
                notes,
                ..Default::default()
            });
        }
    }
    if skipped_patterns {
        warnings.push(
            "Host patterns with wildcards (such as Host *) only provide defaults and are not imported as hosts."
                .to_string(),
        );
    }
    rows
}

/// An ssh_config has `Host` lines and at least one host setting keyword.
pub(super) fn looks_like_ssh_config(text: &str) -> bool {
    let mut has_host = false;
    let mut has_setting = false;
    for line in text.lines() {
        if let Some((k, v)) = split_line(line) {
            match k.as_str() {
                "host" if !v.is_empty() => has_host = true,
                "hostname" | "user" | "port" | "proxyjump" | "identityfile" => has_setting = true,
                _ => {}
            }
        }
    }
    has_host && has_setting
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn glob_and_negation() {
        assert!(glob("*", "web"));
        assert!(glob("web-*", "web-01"));
        assert!(glob("db?", "db1"));
        assert!(!glob("db?", "db10"));
        assert!(glob("*.EXAMPLE.com", "a.example.com"));
        assert!(block_matches(&["*".into(), "!bastion".into()], "web"));
        assert!(!block_matches(&["*".into(), "!bastion".into()], "bastion"));
    }

    #[test]
    fn resolves_settings_like_ssh() {
        let text = "\
User fallback

Host bastion
    HostName 203.0.113.10
    User ops

Host web web-alias
    HostName=%h.internal
    Port 2222
    ProxyJump ops@bastion:22
    IdentityFile \"~/.ssh/web key\"

Host *.lan db?
    User lan

Host db1
    HostName 10.0.0.21

Host *
    User everyone
    Port 22
    IdentityFile ~/.ssh/id_ed25519
";
        let mut warnings = Vec::new();
        let rows = parse_ssh_config(text, &mut warnings);
        let summary: Vec<_> = rows
            .iter()
            .map(|r| (r.label.clone().unwrap(), r.address.clone(), r.username.clone(), r.port.clone(), r.jump.clone()))
            .collect();
        assert_eq!(
            summary,
            vec![
                ("bastion".into(), "203.0.113.10".into(), Some("fallback".into()), Some("22".into()), None),
                ("web".into(), "web.internal".into(), Some("fallback".into()), Some("2222".into()), Some("bastion".into())),
                ("web-alias".into(), "web-alias.internal".into(), Some("fallback".into()), Some("2222".into()), Some("bastion".into())),
                ("db1".into(), "10.0.0.21".into(), Some("fallback".into()), Some("22".into()), None),
            ]
        );
        assert!(rows[1].notes.iter().any(|n| n.contains("~/.ssh/web key")));
        assert!(rows[0].notes.iter().any(|n| n.contains("id_ed25519")));
        assert!(warnings.iter().any(|w| w.contains("wildcards")));
    }

    #[test]
    fn match_blocks_and_includes_are_reported() {
        let text = "Include ~/.ssh/config.d/*\nHost a\n  HostName 10.0.0.1\nMatch host a\n  User ignored\nHost b\n  User bee\n";
        let mut warnings = Vec::new();
        let rows = parse_ssh_config(text, &mut warnings);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].username, None);
        assert_eq!(rows[1].username.as_deref(), Some("bee"));
        assert_eq!(warnings.len(), 2);
    }

    #[test]
    fn trailing_comments_and_single_quotes() {
        let text = "Host web # production 'web\n  HostName 10.0.0.1 # old: 10.0.0.9\n  User 'my user'\nHost a#b\n";
        let rows = parse_ssh_config(text, &mut Vec::new());
        let labels: Vec<_> = rows.iter().map(|r| r.label.as_deref().unwrap()).collect();
        assert_eq!(labels, vec!["web", "a#b"]);
        assert_eq!(rows[0].address, "10.0.0.1");
        assert_eq!(rows[0].username.as_deref(), Some("my user"));
    }

    #[test]
    fn detection() {
        assert!(looks_like_ssh_config("Host web\n  HostName 10.0.0.1\n"));
        assert!(!looks_like_ssh_config("root@10.0.0.1\nhost.example web\n"));
        assert!(!looks_like_ssh_config("Host web\n"));
    }

    #[test]
    fn jump_targets() {
        assert_eq!(jump_target("ops@bastion:2222"), Some("bastion".into()));
        assert_eq!(jump_target("bastion,inner"), Some("bastion".into()));
        assert_eq!(jump_target("[2001:db8::1]:22"), Some("2001:db8::1".into()));
        assert_eq!(jump_target("none"), None);
    }
}
