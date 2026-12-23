//! Bulk host import from CSV, a plain list of `[user@]host[:port]` lines, or
//! an OpenSSH client config (`~/.ssh/config`, see [`sshconfig`]).
//!
//! Importing is two steps that share [`plan_import`]: the preview shows every
//! row with what will happen to it, and the commit re-plans from the same
//! text and options (the frontend's preview is never trusted as input) and
//! writes the result in one transaction.
//!
//! Secrets are never imported: a password column is ignored with a warning,
//! and keys are referenced by the name of an existing Keychain item.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::db::models::{Folder, Host, KeychainItem};

mod sshconfig;

/// Largest import text accepted, in bytes.
pub const MAX_IMPORT_BYTES: usize = 1024 * 1024;
/// Most data rows accepted in one import.
pub const MAX_IMPORT_ROWS: usize = 5000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ImportFormat {
    Csv,
    List,
    #[serde(rename = "sshconfig")]
    SshConfig,
}

/// What to do with a row whose `address + port + username` already exists.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DuplicatePolicy {
    Skip,
    Update,
    Create,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ImportOptions {
    /// `None` detects the format from the text.
    pub format: Option<ImportFormat>,
    /// Group the imported hosts (and the `group` column's paths) go under.
    pub target_folder_id: Option<String>,
    pub default_username: String,
    pub default_port: u16,
    /// `password`, `private_key` or `agent`, for rows without an auth value.
    pub default_auth: String,
    pub duplicates: DuplicatePolicy,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RowStatus {
    New,
    Update,
    Skip,
    Error,
}

#[derive(Debug, Clone, Serialize)]
pub struct PreviewRow {
    /// 1-based line number in the input, for error messages.
    pub line: usize,
    pub label: String,
    pub address: String,
    pub port: u16,
    pub username: String,
    /// Group path below the target group, e.g. `Prod/DB`.
    pub group: Option<String>,
    pub tags: Vec<String>,
    pub auth_method: String,
    pub key: Option<String>,
    pub jump: Option<String>,
    pub status: RowStatus,
    /// Why a row is skipped or has errors, or other notes about it.
    pub messages: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ImportPreview {
    pub format: ImportFormat,
    pub rows: Vec<PreviewRow>,
    /// File-level notes, e.g. ignored columns.
    pub warnings: Vec<String>,
    pub new_folders: usize,
}

/// What the commit writes: folders first (parents before children), then hosts.
#[derive(Debug, Default)]
pub struct ImportPlan {
    pub folders: Vec<Folder>,
    pub hosts: Vec<Host>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ImportResult {
    pub created: usize,
    pub updated: usize,
    pub skipped: usize,
    pub errors: usize,
    pub folders_created: usize,
}

impl ImportPreview {
    pub fn result(&self) -> ImportResult {
        let count = |s: RowStatus| self.rows.iter().filter(|r| r.status == s).count();
        ImportResult {
            created: count(RowStatus::New),
            updated: count(RowStatus::Update),
            skipped: count(RowStatus::Skip),
            errors: count(RowStatus::Error),
            folders_created: self.new_folders,
        }
    }
}

/// The data an import is planned against.
pub struct Existing<'a> {
    pub hosts: &'a [Host],
    pub folders: &'a [Folder],
    pub keychain: &'a [KeychainItem],
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/// One input row before it is checked against existing data.
#[derive(Debug, Default, Clone, PartialEq)]
struct RawRow {
    line: usize,
    label: Option<String>,
    address: String,
    port: Option<String>,
    username: Option<String>,
    group: Option<String>,
    tags: Vec<String>,
    auth: Option<String>,
    key: Option<String>,
    jump: Option<String>,
    /// Notes from the parser shown with the row, e.g. settings it ignored.
    notes: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Column {
    Label,
    Address,
    Port,
    Username,
    Group,
    Tags,
    Auth,
    Key,
    Jump,
}

fn column_for(header: &str) -> Option<Column> {
    let h = header.trim().to_ascii_lowercase().replace([' ', '-'], "_");
    Some(match h.as_str() {
        "label" | "name" | "alias" => Column::Label,
        "address" | "host" | "hostname" | "ip" => Column::Address,
        "port" => Column::Port,
        "username" | "user" | "login" => Column::Username,
        "group" | "folder" | "path" => Column::Group,
        "tags" | "tag" => Column::Tags,
        "auth" | "auth_method" | "authentication" => Column::Auth,
        "key" | "keychain" | "identity" | "credential" => Column::Key,
        "jump" | "jump_host" | "proxyjump" | "proxy_jump" | "bastion" => Column::Jump,
        _ => return None,
    })
}

fn is_secret_header(header: &str) -> bool {
    let h = header.trim().to_ascii_lowercase();
    ["password", "passwd", "pass", "secret", "passphrase", "private_key", "pem"]
        .contains(&h.as_str())
}

/// Splits CSV text into records of fields (RFC 4180: quoted fields may hold
/// the delimiter, newlines and `""` for a quote). Returns each record with
/// the 1-based line it starts on.
fn split_csv(text: &str, delim: char) -> Result<Vec<(usize, Vec<String>)>, String> {
    let mut records = Vec::new();
    let mut field = String::new();
    let mut fields = Vec::new();
    let mut in_quotes = false;
    let mut line = 1;
    let mut record_line = 1;
    let mut chars = text.chars().peekable();

    while let Some(c) = chars.next() {
        if in_quotes {
            match c {
                '"' if chars.peek() == Some(&'"') => {
                    chars.next();
                    field.push('"');
                }
                '"' => in_quotes = false,
                '\n' => {
                    line += 1;
                    field.push('\n');
                }
                _ => field.push(c),
            }
            continue;
        }
        match c {
            '"' if field.trim().is_empty() => {
                field.clear();
                in_quotes = true;
            }
            c if c == delim => fields.push(std::mem::take(&mut field)),
            '\r' => {}
            '\n' => {
                fields.push(std::mem::take(&mut field));
                records.push((record_line, std::mem::take(&mut fields)));
                line += 1;
                record_line = line;
            }
            _ => field.push(c),
        }
    }
    if in_quotes {
        return Err(format!("Unclosed quote in the record starting on line {record_line}"));
    }
    if !field.is_empty() || !fields.is_empty() {
        fields.push(field);
        records.push((record_line, fields));
    }
    // Blank lines are not records.
    records.retain(|(_, f)| f.iter().any(|v| !v.trim().is_empty()));
    Ok(records)
}

/// `,`, `;` or a tab, whichever splits the header line into more columns.
fn detect_delimiter(header_line: &str) -> char {
    let count = |d: char| header_line.matches(d).count();
    [';', '\t'].into_iter().fold(',', |best, d| if count(d) > count(best) { d } else { best })
}

fn first_content_line(text: &str) -> Option<&str> {
    text.lines().map(str::trim).find(|l| !l.is_empty() && !l.starts_with('#'))
}

/// CSV when the first line is a header naming an address column, an ssh
/// config when it has `Host` blocks with settings; otherwise a plain list.
pub fn detect_format(text: &str) -> ImportFormat {
    if sshconfig::looks_like_ssh_config(text) {
        return ImportFormat::SshConfig;
    }
    let Some(first) = first_content_line(text) else { return ImportFormat::List };
    let delim = detect_delimiter(first);
    if !first.contains(delim) {
        return ImportFormat::List;
    }
    let has_address = first
        .split(delim)
        .any(|h| column_for(h.trim_matches('"')) == Some(Column::Address));
    if has_address { ImportFormat::Csv } else { ImportFormat::List }
}

fn non_empty(s: &str) -> Option<String> {
    let t = s.trim();
    (!t.is_empty()).then(|| t.to_string())
}

fn parse_csv(text: &str, warnings: &mut Vec<String>) -> Result<Vec<RawRow>, String> {
    let header_line = first_content_line(text).unwrap_or("");
    let delim = detect_delimiter(header_line);
    // Records whose first cell starts with `#` are comments (e.g. the
    // instructions in the downloadable template).
    let mut records = split_csv(text, delim)?
        .into_iter()
        .filter(|(_, fields)| !fields.first().is_some_and(|f| f.trim_start().starts_with('#')));
    let Some((_, header)) = records.next() else { return Ok(Vec::new()) };

    let mut columns: Vec<Option<Column>> = Vec::with_capacity(header.len());
    let mut ignored = Vec::new();
    let mut secret_columns = Vec::new();
    for h in &header {
        let col = column_for(h);
        // Two headers for the same thing (e.g. `host` and `ip`): the first one
        // is used, rather than letting the last one overwrite it.
        if col.is_some() && columns.contains(&col) {
            warnings.push(format!(
                "Column {} is ignored: another column already gives the same value",
                h.trim()
            ));
            columns.push(None);
            continue;
        }
        if col.is_none() && !h.trim().is_empty() {
            if is_secret_header(h) {
                secret_columns.push(h.trim().to_string());
            } else {
                ignored.push(h.trim().to_string());
            }
        }
        columns.push(col);
    }
    if !columns.contains(&Some(Column::Address)) {
        return Err("The CSV header has no address column (address, host or hostname)".to_string());
    }
    if !secret_columns.is_empty() {
        warnings.push(format!(
            "Passwords and keys in the file are not imported (column {}). Link a Keychain item in the key column instead.",
            secret_columns.join(", ")
        ));
    }
    if !ignored.is_empty() {
        warnings.push(format!("Unknown columns ignored: {}", ignored.join(", ")));
    }

    let mut rows = Vec::new();
    for (line, fields) in records {
        let mut row = RawRow { line, ..Default::default() };
        for (col, value) in columns.iter().zip(fields.iter()) {
            let Some(col) = col else { continue };
            match col {
                Column::Label => row.label = non_empty(value),
                Column::Address => row.address = value.trim().to_string(),
                Column::Port => row.port = non_empty(value),
                Column::Username => row.username = non_empty(value),
                Column::Group => row.group = non_empty(value),
                Column::Tags => {
                    row.tags = value
                        .split([';', ','])
                        .filter_map(non_empty)
                        .collect()
                }
                Column::Auth => row.auth = non_empty(value),
                Column::Key => row.key = non_empty(value),
                Column::Jump => row.jump = non_empty(value),
            }
        }
        rows.push(row);
    }
    Ok(rows)
}

/// Splits `[user@]host[:port]`. IPv6 is accepted bare (`fe80::1`, no port)
/// or in brackets (`[fe80::1]:2222`).
fn split_target(target: &str) -> (Option<String>, String, Option<String>) {
    let (user, rest) = match target.rfind('@') {
        Some(i) => (non_empty(&target[..i]), &target[i + 1..]),
        None => (None, target),
    };
    if let Some(inner) = rest.strip_prefix('[') {
        if let Some(end) = inner.find(']') {
            let port = inner[end + 1..].strip_prefix(':').and_then(non_empty);
            return (user, inner[..end].to_string(), port);
        }
    }
    if rest.matches(':').count() == 1 {
        let (host, port) = rest.split_once(':').unwrap_or((rest, ""));
        return (user, host.to_string(), non_empty(port));
    }
    (user, rest.to_string(), None)
}

fn parse_list(text: &str) -> Vec<RawRow> {
    let mut rows = Vec::new();
    for (i, line) in text.lines().enumerate() {
        let line_text = line.trim();
        if line_text.is_empty() || line_text.starts_with('#') {
            continue;
        }
        let (target, label) = match line_text.split_once(char::is_whitespace) {
            Some((t, l)) => (t, non_empty(l)),
            None => (line_text, None),
        };
        let (username, address, port) = split_target(target);
        rows.push(RawRow { line: i + 1, label, address, port, username, ..Default::default() });
    }
    rows
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

fn normalize_auth(value: &str) -> Option<&'static str> {
    match value.trim().to_ascii_lowercase().replace([' ', '-'], "_").as_str() {
        "password" | "pass" => Some("password"),
        "private_key" | "key" | "publickey" | "public_key" | "ssh_key" => Some("private_key"),
        "agent" | "ssh_agent" => Some("agent"),
        _ => None,
    }
}

/// A hostname, an IPv4 address or an IPv6 address (with an optional `%zone`).
/// Mostly catches cells holding more than an address, such as `host:port` in
/// a CSV column or a whole comma-separated line read as a list.
fn is_valid_address(address: &str) -> bool {
    if address.contains(':') {
        let ip = address.split('%').next().unwrap_or(address);
        return ip.parse::<std::net::Ipv6Addr>().is_ok();
    }
    !address.contains(|c: char| c.is_whitespace() || "@/,;\"[]".contains(c))
}

fn dup_key(address: &str, port: u16, username: &str) -> (String, u16, String) {
    (address.to_ascii_lowercase(), port, username.to_string())
}

/// Resolves `Prod/DB` below the target group to a folder id, reusing an
/// existing group with the same name (case-insensitive) at each level and
/// planning new ones otherwise.
struct FolderResolver<'a> {
    existing: &'a [Folder],
    planned: Vec<Folder>,
    now: String,
}

impl FolderResolver<'_> {
    fn child(&mut self, parent: Option<&str>, name: &str) -> String {
        let matches = |f: &Folder| {
            f.parent_id.as_deref() == parent && f.name.to_lowercase() == name.to_lowercase()
        };
        // A group whose parent no longer exists is shown at the top level, so
        // it counts as a top-level group here too.
        let orphaned = |f: &Folder| {
            f.parent_id.as_ref().is_some_and(|p| !self.existing.iter().any(|e| &e.id == p))
        };
        if let Some(f) = self.existing.iter().find(|f| {
            matches(f)
                || (parent.is_none() && f.name.to_lowercase() == name.to_lowercase() && orphaned(f))
        }) {
            return f.id.clone();
        }
        if let Some(f) = self.planned.iter().find(|f| matches(f)) {
            return f.id.clone();
        }
        let folder = Folder {
            id: Uuid::new_v4().to_string(),
            name: name.to_string(),
            parent_id: parent.map(str::to_string),
            created_at: self.now.clone(),
            updated_at: self.now.clone(),
        };
        let id = folder.id.clone();
        self.planned.push(folder);
        id
    }

    fn resolve(&mut self, base: Option<&str>, path: &str) -> Option<String> {
        let mut current = base.map(str::to_string);
        for part in path.split('/').map(str::trim).filter(|p| !p.is_empty()) {
            current = Some(self.child(current.as_deref(), part));
        }
        current
    }
}

/// A checked row, before jump hosts are resolved.
struct Checked {
    preview: PreviewRow,
    /// The host this row creates or updates.
    host: Option<Host>,
    jump: Option<String>,
}

fn find_keychain<'a>(items: &'a [KeychainItem], name: &str) -> Result<&'a KeychainItem, String> {
    let exact: Vec<_> = items.iter().filter(|k| k.name == name).collect();
    let found: Vec<_> = if exact.is_empty() {
        items.iter().filter(|k| k.name.eq_ignore_ascii_case(name)).collect()
    } else {
        exact
    };
    match found.as_slice() {
        [one] => Ok(one),
        [] => Err(format!("Keychain item \"{name}\" not found")),
        _ => Err(format!("More than one Keychain item is named \"{name}\"")),
    }
}

/// Parses `text` and decides, row by row, what an import would do.
pub fn plan_import(
    text: &str,
    options: &ImportOptions,
    existing: &Existing,
    now: &str,
) -> Result<(ImportPreview, ImportPlan), String> {
    if text.len() > MAX_IMPORT_BYTES {
        return Err(format!(
            "The file is too large to import (limit {} KB)",
            MAX_IMPORT_BYTES / 1024
        ));
    }
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let format = options.format.unwrap_or_else(|| detect_format(text));
    let mut warnings = Vec::new();
    let raw_rows = match format {
        ImportFormat::Csv => parse_csv(text, &mut warnings)?,
        ImportFormat::List => parse_list(text),
        ImportFormat::SshConfig => sshconfig::parse_ssh_config(text, &mut warnings),
    };
    if raw_rows.len() > MAX_IMPORT_ROWS {
        return Err(format!("Too many rows to import at once (limit {MAX_IMPORT_ROWS})"));
    }

    let default_auth = normalize_auth(&options.default_auth).unwrap_or("password");
    let default_username = options.default_username.trim();
    let default_port = if options.default_port == 0 { 22 } else { options.default_port };
    if let Some(target) = &options.target_folder_id {
        if !existing.folders.iter().any(|f| &f.id == target) {
            return Err("The target group no longer exists".to_string());
        }
    }

    let existing_by_key: HashMap<_, &Host> = existing
        .hosts
        .iter()
        .map(|h| (dup_key(&h.address, h.port, &h.username), h))
        .collect();
    let mut seen_in_file: HashMap<(String, u16, String), usize> = HashMap::new();
    let mut folders = FolderResolver { existing: existing.folders, planned: Vec::new(), now: now.to_string() };

    let mut checked: Vec<Checked> = Vec::with_capacity(raw_rows.len());
    for raw in raw_rows {
        let mut errors = Vec::new();
        let mut notes = Vec::new();

        let address = raw.address.trim().trim_start_matches('[').trim_end_matches(']').to_string();
        if address.is_empty() {
            errors.push("Address is missing".to_string());
        } else if !is_valid_address(&address) {
            errors.push(format!("\"{address}\" is not a valid address"));
        }

        let port = match raw.port.as_deref() {
            None => default_port,
            Some(p) => match p.parse::<u16>() {
                Ok(n) if n > 0 => n,
                _ => {
                    errors.push(format!("\"{p}\" is not a valid port"));
                    default_port
                }
            },
        };

        let username = raw.username.clone().unwrap_or_else(|| default_username.to_string());
        if username.is_empty() {
            errors.push("Username is missing (set a default username)".to_string());
        }

        let key = dup_key(&address, port, &username);
        let existing_host = existing_by_key.get(&key).copied();
        let updates = existing_host.filter(|_| options.duplicates == DuplicatePolicy::Update);

        let mut credential_id = None;
        let mut auth = match raw.auth.as_deref() {
            None => None,
            Some(a) => match normalize_auth(a) {
                Some(n) => Some(n),
                None => {
                    errors.push(format!("Unknown auth method \"{a}\" (use password, private_key or agent)"));
                    None
                }
            },
        };
        if let Some(name) = &raw.key {
            match find_keychain(existing.keychain, name) {
                Ok(item) => {
                    let kind = match item.kind.as_str() {
                        "private_key" => Some("private_key"),
                        "password" => Some("password"),
                        _ => None,
                    };
                    match (kind, auth) {
                        (None, _) => errors.push(format!(
                            "Keychain item \"{name}\" is a public key; SSH login needs a private key"
                        )),
                        (Some(k), Some(a)) if a != k => errors.push(format!(
                            "Keychain item \"{name}\" does not match auth method {a}"
                        )),
                        (Some(k), _) => {
                            auth = Some(k);
                            credential_id = Some(item.id.clone());
                        }
                    }
                }
                Err(e) => errors.push(e),
            }
        }
        // An update keeps the saved login unless the row states another one.
        let auth_method = auth
            .or(updates.map(|h| h.auth_method.as_str()))
            .unwrap_or(default_auth);
        let keeps_login = updates.is_some_and(|h| h.auth_method == auth_method);
        if auth_method == "private_key" && raw.key.is_none() && !keeps_login {
            errors.push("Key login needs a Keychain item in the key column".to_string());
        }

        let label = raw.label.clone().unwrap_or_else(|| address.clone());
        let mut status = if errors.is_empty() { RowStatus::New } else { RowStatus::Error };
        if status != RowStatus::Error {
            if let Some(first_line) = seen_in_file.get(&key) {
                status = RowStatus::Skip;
                notes.push(format!("Same host as line {first_line}"));
            } else if let Some(h) = existing_host {
                match options.duplicates {
                    DuplicatePolicy::Skip => {
                        status = RowStatus::Skip;
                        notes.push(format!("Already saved as \"{}\"", h.label));
                    }
                    DuplicatePolicy::Update => {
                        status = RowStatus::Update;
                        notes.push(format!("Updates \"{}\"", h.label));
                    }
                    DuplicatePolicy::Create => {
                        notes.push(format!("Already saved as \"{}\"; imported as a new host", h.label));
                    }
                }
            }
            seen_in_file.entry(key).or_insert(raw.line);
        }

        // Groups are only planned for rows that will be written.
        let writes = matches!(status, RowStatus::New | RowStatus::Update);
        let folder_id = if writes {
            match &raw.group {
                Some(path) => folders.resolve(options.target_folder_id.as_deref(), path),
                None => options.target_folder_id.clone(),
            }
        } else {
            None
        };

        let host = match (status, existing_host) {
            (RowStatus::New, _) => Some(Host {
                id: Uuid::new_v4().to_string(),
                folder_id,
                label: label.clone(),
                address: address.clone(),
                port,
                username: username.clone(),
                auth_method: auth_method.to_string(),
                credential_id,
                tags: raw.tags.clone(),
                last_connected_at: None,
                os_icon: None,
                jump_host_id: None,
                created_at: now.to_string(),
                updated_at: now.to_string(),
            }),
            (RowStatus::Update, Some(h)) => {
                // Only what the row states changes; empty cells keep the
                // saved value.
                let mut updated = h.clone();
                if raw.label.is_some() {
                    updated.label = label.clone();
                }
                if raw.group.is_some() || options.target_folder_id.is_some() {
                    updated.folder_id = folder_id;
                }
                if !raw.tags.is_empty() {
                    updated.tags = raw.tags.clone();
                }
                if raw.key.is_some() || !keeps_login {
                    updated.auth_method = auth_method.to_string();
                    updated.credential_id = credential_id;
                }
                updated.updated_at = now.to_string();
                Some(updated)
            }
            _ => None,
        };

        let mut messages = errors;
        messages.extend(notes);
        messages.extend(raw.notes.iter().cloned());
        checked.push(Checked {
            preview: PreviewRow {
                line: raw.line,
                label,
                address,
                port,
                username,
                group: raw.group.clone(),
                tags: raw.tags.clone(),
                auth_method: auth_method.to_string(),
                key: raw.key.clone(),
                jump: raw.jump.clone(),
                status,
                messages,
            },
            host,
            jump: raw.jump,
        });
    }

    resolve_jumps(&mut checked, existing.hosts);

    // Folders only needed by rows that ended up with errors are dropped.
    let used: std::collections::HashSet<String> = checked
        .iter()
        .filter_map(|c| c.host.as_ref().and_then(|h| h.folder_id.clone()))
        .collect();
    let planned_folders = keep_needed_folders(folders.planned, &used);

    let preview = ImportPreview {
        format,
        rows: checked.iter().map(|c| c.preview.clone()).collect(),
        warnings,
        new_folders: planned_folders.len(),
    };
    let plan = ImportPlan {
        folders: planned_folders,
        hosts: checked.into_iter().filter_map(|c| c.host).collect(),
    };
    Ok((preview, plan))
}

/// Points each row's jump host at a saved host or at another row of the
/// file, matched by label (case-insensitive). A row whose jump host has
/// errors gets an error too, repeated until nothing changes.
fn resolve_jumps(rows: &mut [Checked], saved: &[Host]) {
    // Indexed by lowercase label and by address: files may have thousands of
    // rows.
    let mut rows_by_label: HashMap<String, Vec<usize>> = HashMap::new();
    let mut rows_by_key: HashMap<_, Vec<usize>> = HashMap::new();
    for (i, row) in rows.iter().enumerate() {
        let r = &row.preview;
        rows_by_label.entry(r.label.to_lowercase()).or_default().push(i);
        rows_by_key.entry(dup_key(&r.address, r.port, &r.username)).or_default().push(i);
    }
    let mut saved_by_label: HashMap<String, Vec<&Host>> = HashMap::new();
    let mut saved_by_key: HashMap<_, Vec<&Host>> = HashMap::new();
    for h in saved {
        saved_by_label.entry(h.label.to_lowercase()).or_default().push(h);
        saved_by_key.entry(dup_key(&h.address, h.port, &h.username)).or_default().push(h);
    }
    loop {
        let mut changed = false;
        for i in 0..rows.len() {
            // Rows with errors, and skipped rows, write nothing.
            let Some(own_id) = rows[i].host.as_ref().map(|h| h.id.clone()) else { continue };
            let Some(jump) = rows[i].jump.clone() else { continue };

            let in_file = rows_by_label.get(&jump.to_lowercase()).map_or(&[][..], Vec::as_slice);
            let target: Result<Option<String>, String> = match in_file {
                [j] if *j == i => Err("A host cannot be its own jump host".to_string()),
                [j] => match (&rows[*j].preview.status, &rows[*j].host) {
                    (RowStatus::Error, _) => Err(format!(
                        "Jump host \"{jump}\" on line {} has errors",
                        rows[*j].preview.line
                    )),
                    (_, Some(h)) => Ok(Some(h.id.clone())),
                    // A skipped duplicate: use the host it duplicates, an
                    // earlier row of the file or else a saved host.
                    (_, None) => {
                        let r = &rows[*j].preview;
                        Ok(rows_by_key
                            .get(&dup_key(&r.address, r.port, &r.username))
                            .into_iter()
                            .flatten()
                            .find_map(|&k| rows[k].host.as_ref())
                            .map(|h| h.id.clone()))
                    }
                },
                [] => Ok(None),
                _ => Err(format!("More than one row is labelled \"{jump}\"")),
            };
            let target = match target {
                Ok(Some(id)) => Ok(id),
                Ok(None) => {
                    let row = in_file.first().map(|&j| &rows[j].preview);
                    let candidates: Vec<&Host> = match row {
                        // Skipped row: the saved host with its address.
                        Some(r) => saved_by_key.get(&dup_key(&r.address, r.port, &r.username)),
                        None => saved_by_label.get(&jump.to_lowercase()),
                    }
                    .cloned()
                    .unwrap_or_default();
                    match candidates.as_slice() {
                        [h] => Ok(h.id.clone()),
                        [] => Err(format!("Jump host \"{jump}\" not found")),
                        _ => Err(format!("More than one saved host is labelled \"{jump}\"")),
                    }
                }
                Err(e) => Err(e),
            };

            // The same host can also be reached through another label.
            let target = target.and_then(|id| {
                if id == own_id { Err("A host cannot be its own jump host".to_string()) } else { Ok(id) }
            });

            match target {
                Ok(id) => {
                    if let Some(h) = rows[i].host.as_mut() {
                        h.jump_host_id = Some(id);
                    }
                }
                Err(e) => {
                    let row = &mut rows[i];
                    row.preview.status = RowStatus::Error;
                    row.preview.messages.insert(0, e);
                    row.host = None;
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }
}

/// Keeps the planned folders that a written host uses, plus their planned
/// ancestors, in creation order (parents before children).
fn keep_needed_folders(planned: Vec<Folder>, used: &std::collections::HashSet<String>) -> Vec<Folder> {
    let by_id: HashMap<&str, &Folder> = planned.iter().map(|f| (f.id.as_str(), f)).collect();
    let mut needed = std::collections::HashSet::new();
    for id in used {
        let mut cur = by_id.get(id.as_str()).copied();
        while let Some(f) = cur {
            if !needed.insert(f.id.clone()) {
                break;
            }
            cur = f.parent_id.as_deref().and_then(|p| by_id.get(p).copied());
        }
    }
    planned.into_iter().filter(|f| needed.contains(&f.id)).collect()
}

#[cfg(test)]
mod tests;
