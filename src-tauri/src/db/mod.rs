pub mod models;

use parking_lot::ReentrantMutex;
use rusqlite::{params, Connection, OptionalExtension, Result};
use std::fs;
use std::path::PathBuf;
use models::{Folder, Host, Credential, KeychainItem, PortForwardRule, Snippet, KnownHost, BackupBundle, ImportSummary, Tombstone, WorkspacePreset, PresetNode, AiProvider};

const SYNC_VAULT_MISMATCH_KEY: &str = "sync_vault_mismatch";

pub struct Database {
    /// Reentrant so a multi-step operation (e.g. `import_backup_bundle`) can
    /// hold the lock for its whole duration, wrap it in one SQLite transaction,
    /// and still call the regular per-row helpers, which re-lock on the same
    /// thread. Other threads block until the operation commits or rolls back,
    /// so their writes can never leak into (or be rolled back with) it.
    conn: ReentrantMutex<Connection>,
}

impl Database {
    pub fn new() -> Result<Self> {
        let db_path = get_database_path();
        if let Some(parent) = db_path.parent() {
            let _ = fs::create_dir_all(parent);
        }

        let conn = Connection::open(&db_path)?;
        conn.execute_batch("PRAGMA foreign_keys = ON;")?;
        let db = Database {
            conn: ReentrantMutex::new(conn),
        };
        db.init_tables()?;
        Ok(db)
    }

    /// Fresh in-memory database with the full schema, for unit tests.
    #[cfg(test)]
    pub fn open_in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch("PRAGMA foreign_keys = ON;")?;
        let db = Database { conn: ReentrantMutex::new(conn) };
        db.init_tables()?;
        Ok(db)
    }

    fn init_tables(&self) -> Result<()> {
        let conn = self.conn.lock();

        conn.execute_batch(
            "
            CREATE TABLE IF NOT EXISTS vault_meta (
                key TEXT PRIMARY KEY,
                value BLOB NOT NULL
            );

            CREATE TABLE IF NOT EXISTS folders (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                parent_id TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL DEFAULT ''
            );

            CREATE TABLE IF NOT EXISTS credentials (
                id TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                ciphertext BLOB NOT NULL,
                nonce BLOB NOT NULL,
                passphrase_ciphertext BLOB,
                passphrase_nonce BLOB,
                name TEXT NOT NULL DEFAULT '',
                key_type TEXT NOT NULL DEFAULT '',
                public_key TEXT NOT NULL DEFAULT '',
                fingerprint TEXT NOT NULL DEFAULT '',
                username TEXT,
                created_at TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL DEFAULT ''
            );

            CREATE TABLE IF NOT EXISTS hosts (
                id TEXT PRIMARY KEY,
                folder_id TEXT,
                label TEXT NOT NULL,
                address TEXT NOT NULL,
                port INTEGER NOT NULL,
                username TEXT NOT NULL,
                auth_method TEXT NOT NULL,
                credential_id TEXT,
                tags TEXT NOT NULL DEFAULT '[]',
                last_connected_at TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                FOREIGN KEY(folder_id) REFERENCES folders(id) ON DELETE SET NULL,
                FOREIGN KEY(credential_id) REFERENCES credentials(id) ON DELETE SET NULL
            );

            CREATE TABLE IF NOT EXISTS port_forwards (
                id TEXT PRIMARY KEY,
                host_id TEXT NOT NULL,
                label TEXT NOT NULL,
                forward_type TEXT NOT NULL DEFAULT 'local',
                local_address TEXT NOT NULL DEFAULT '127.0.0.1',
                local_port INTEGER NOT NULL,
                remote_address TEXT NOT NULL DEFAULT '127.0.0.1',
                remote_port INTEGER NOT NULL,
                created_at TEXT NOT NULL,
                FOREIGN KEY(host_id) REFERENCES hosts(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS snippets (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                command TEXT NOT NULL,
                tags TEXT NOT NULL DEFAULT '[]',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS workspace_presets (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                description TEXT,
                layout TEXT NOT NULL,
                nodes TEXT NOT NULL DEFAULT '[]',
                broadcast_on_launch BOOLEAN NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS known_hosts (
                address TEXT NOT NULL,
                port INTEGER NOT NULL,
                key_type TEXT NOT NULL,
                fingerprint TEXT NOT NULL,
                first_seen_at TEXT NOT NULL,
                last_seen_at TEXT NOT NULL,
                PRIMARY KEY (address, port)
            );

            CREATE TABLE IF NOT EXISTS tombstones (
                entity_type TEXT NOT NULL,
                entity_id TEXT NOT NULL,
                deleted_at TEXT NOT NULL,
                PRIMARY KEY (entity_type, entity_id)
            );

            CREATE TABLE IF NOT EXISTS ai_providers (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                provider_type TEXT NOT NULL DEFAULT 'openai_compatible',
                base_url TEXT NOT NULL,
                model_name TEXT NOT NULL,
                credential_id TEXT,
                is_active INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL DEFAULT '',
                FOREIGN KEY(credential_id) REFERENCES credentials(id) ON DELETE SET NULL
            );
            ",
        )?;

        // Ensure columns added in Keychain update exist on existing databases
        let _ = conn.execute("ALTER TABLE credentials ADD COLUMN name TEXT NOT NULL DEFAULT ''", []);
        let _ = conn.execute("ALTER TABLE credentials ADD COLUMN key_type TEXT NOT NULL DEFAULT ''", []);
        let _ = conn.execute("ALTER TABLE credentials ADD COLUMN public_key TEXT NOT NULL DEFAULT ''", []);
        let _ = conn.execute("ALTER TABLE credentials ADD COLUMN fingerprint TEXT NOT NULL DEFAULT ''", []);
        let _ = conn.execute("ALTER TABLE credentials ADD COLUMN username TEXT", []);
        let _ = conn.execute("ALTER TABLE credentials ADD COLUMN created_at TEXT NOT NULL DEFAULT ''", []);
        let _ = conn.execute("ALTER TABLE credentials ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''", []);
        let _ = conn.execute("ALTER TABLE hosts ADD COLUMN last_connected_at TEXT", []);
        // v0.4.8+: auto-detected OS icon per host
        let _ = conn.execute("ALTER TABLE hosts ADD COLUMN os_icon TEXT", []);
        // v0.5.0: bastion / jump host proxyjump
        let _ = conn.execute("ALTER TABLE hosts ADD COLUMN jump_host_id TEXT", []);
        // folders updated_at
        let _ = conn.execute("ALTER TABLE folders ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''", []);
        let _ = conn.execute("UPDATE folders SET updated_at = created_at WHERE updated_at = ''", []);

        Ok(())
    }

    pub fn record_tombstone(&self, entity_type: &str, entity_id: &str) -> Result<()> {
        let conn = self.conn.lock();
        let now = chrono::Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO tombstones (entity_type, entity_id, deleted_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(entity_type, entity_id) DO UPDATE SET deleted_at=excluded.deleted_at",
            params![entity_type, entity_id, now],
        )?;
        Ok(())
    }

    pub fn save_tombstone(&self, tombstone: &Tombstone) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO tombstones (entity_type, entity_id, deleted_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(entity_type, entity_id) DO UPDATE SET deleted_at=MAX(deleted_at, excluded.deleted_at)",
            params![tombstone.entity_type, tombstone.entity_id, tombstone.deleted_at],
        )?;
        Ok(())
    }

    pub fn list_tombstones(&self) -> Result<Vec<Tombstone>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare("SELECT entity_type, entity_id, deleted_at FROM tombstones")?;
        let rows = stmt.query_map([], |row| {
            Ok(Tombstone {
                entity_type: row.get(0)?,
                entity_id: row.get(1)?,
                deleted_at: row.get(2)?,
            })
        })?;
        let mut list = Vec::new();
        for r in rows {
            list.push(r?);
        }
        Ok(list)
    }

    pub fn is_tombstoned(&self, entity_type: &str, entity_id: &str) -> Result<Option<String>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare("SELECT deleted_at FROM tombstones WHERE entity_type = ?1 AND entity_id = ?2")?;
        let mut rows = stmt.query(params![entity_type, entity_id])?;
        if let Some(row) = rows.next()? {
            Ok(Some(row.get(0)?))
        } else {
            Ok(None)
        }
    }

    pub fn remove_tombstone(&self, entity_type: &str, entity_id: &str) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute("DELETE FROM tombstones WHERE entity_type = ?1 AND entity_id = ?2", params![entity_type, entity_id])?;
        Ok(())
    }

    pub fn list_hosts(&self) -> Result<Vec<Host>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
            "SELECT id, folder_id, label, address, port, username, auth_method, credential_id, tags, last_connected_at, os_icon, jump_host_id, created_at, updated_at FROM hosts ORDER BY label ASC"
        )?;

        let hosts = stmt.query_map([], |row| {
            let tags_str: String = row.get(8)?;
            let tags: Vec<String> = serde_json::from_str(&tags_str).unwrap_or_default();
            Ok(Host {
                id: row.get(0)?,
                folder_id: row.get(1)?,
                label: row.get(2)?,
                address: row.get(3)?,
                port: row.get(4)?,
                username: row.get(5)?,
                auth_method: row.get(6)?,
                credential_id: row.get(7)?,
                tags,
                last_connected_at: row.get(9)?,
                os_icon: row.get(10)?,
                jump_host_id: row.get(11)?,
                created_at: row.get(12)?,
                updated_at: row.get(13)?,
            })
        })?.filter_map(|r| r.ok()).collect();

        Ok(hosts)
    }

    pub fn get_host(&self, id: &str) -> Result<Option<Host>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
            "SELECT id, folder_id, label, address, port, username, auth_method, credential_id, tags, last_connected_at, os_icon, jump_host_id, created_at, updated_at FROM hosts WHERE id = ?1"
        )?;

        let mut rows = stmt.query(params![id])?;
        if let Some(row) = rows.next()? {
            let tags_str: String = row.get(8)?;
            let tags: Vec<String> = serde_json::from_str(&tags_str).unwrap_or_default();
            Ok(Some(Host {
                id: row.get(0)?,
                folder_id: row.get(1)?,
                label: row.get(2)?,
                address: row.get(3)?,
                port: row.get(4)?,
                username: row.get(5)?,
                auth_method: row.get(6)?,
                credential_id: row.get(7)?,
                tags,
                last_connected_at: row.get(9)?,
                os_icon: row.get(10)?,
                jump_host_id: row.get(11)?,
                created_at: row.get(12)?,
                updated_at: row.get(13)?,
            }))
        } else {
            Ok(None)
        }
    }

    pub fn save_host(&self, host: &Host) -> Result<()> {
        let conn = self.conn.lock();
        let tags_str = serde_json::to_string(&host.tags).unwrap_or_else(|_| "[]".to_string());

        conn.execute(
            "INSERT INTO hosts (id, folder_id, label, address, port, username, auth_method, credential_id, tags, last_connected_at, os_icon, jump_host_id, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
             ON CONFLICT(id) DO UPDATE SET
                folder_id=excluded.folder_id,
                label=excluded.label,
                address=excluded.address,
                port=excluded.port,
                username=excluded.username,
                auth_method=excluded.auth_method,
                credential_id=excluded.credential_id,
                tags=excluded.tags,
                os_icon=COALESCE(excluded.os_icon, hosts.os_icon),
                jump_host_id=excluded.jump_host_id,
                updated_at=excluded.updated_at",
            params![
                host.id,
                host.folder_id,
                host.label,
                host.address,
                host.port,
                host.username,
                host.auth_method,
                host.credential_id,
                tags_str,
                host.last_connected_at,
                host.os_icon,
                host.jump_host_id,
                host.created_at,
                host.updated_at,
            ],
        )?;

        Ok(())
    }

    pub fn update_host_os_icon(&self, id: &str, os_icon: &str) -> Result<()> {
        let conn = self.conn.lock();
        let now = chrono::Utc::now().to_rfc3339();
        conn.execute(
            "UPDATE hosts SET os_icon = ?1, updated_at = ?2 WHERE id = ?3",
            params![os_icon, now, id],
        )?;
        Ok(())
    }

    pub fn delete_host(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock();
        let _ = conn.execute("UPDATE hosts SET jump_host_id = NULL WHERE jump_host_id = ?1", params![id]);
        conn.execute("DELETE FROM hosts WHERE id = ?1", params![id])?;
        let now = chrono::Utc::now().to_rfc3339();
        let _ = conn.execute(
            "INSERT INTO tombstones (entity_type, entity_id, deleted_at) VALUES ('host', ?1, ?2)
             ON CONFLICT(entity_type, entity_id) DO UPDATE SET deleted_at=excluded.deleted_at",
            params![id, now],
        );
        Ok(())
    }

    pub fn touch_host_last_connected(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock();
        let now = chrono::Utc::now().to_rfc3339();
        conn.execute(
            "UPDATE hosts SET last_connected_at = ?1 WHERE id = ?2",
            params![now, id],
        )?;
        Ok(())
    }

    pub fn save_credential(&self, cred: &Credential) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO credentials (id, kind, ciphertext, nonce, passphrase_ciphertext, passphrase_nonce, name, key_type, public_key, fingerprint, username, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(id) DO UPDATE SET
                kind=excluded.kind,
                ciphertext=excluded.ciphertext,
                nonce=excluded.nonce,
                passphrase_ciphertext=excluded.passphrase_ciphertext,
                passphrase_nonce=excluded.passphrase_nonce,
                name=excluded.name,
                key_type=excluded.key_type,
                public_key=excluded.public_key,
                fingerprint=excluded.fingerprint,
                username=excluded.username,
                updated_at=excluded.updated_at",
            params![
                cred.id,
                cred.kind,
                cred.ciphertext,
                cred.nonce,
                cred.passphrase_ciphertext,
                cred.passphrase_nonce,
                cred.name,
                cred.key_type,
                cred.public_key,
                cred.fingerprint,
                cred.username,
                cred.created_at,
                cred.updated_at,
            ],
        )?;
        Ok(())
    }

    /// Atomically commit a vault re-keying operation:
    /// Updates salt, verifier_ciphertext, verifier_nonce, and all re-encrypted credentials
    /// in a single SQLite transaction so the database is never left in a partial state.
    pub fn rekey_vault(
        &self,
        new_salt: &[u8],
        new_verifier_ct: &[u8],
        new_verifier_nonce: &[u8],
        updated_credentials: &[Credential],
    ) -> Result<()> {
        let conn = self.conn.lock();
        let tx = conn.unchecked_transaction()?;

        tx.execute(
            "INSERT INTO vault_meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params!["salt", new_salt],
        )?;
        tx.execute(
            "INSERT INTO vault_meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params!["verifier_ciphertext", new_verifier_ct],
        )?;
        tx.execute(
            "INSERT INTO vault_meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params!["verifier_nonce", new_verifier_nonce],
        )?;

        for cred in updated_credentials {
            tx.execute(
                "UPDATE credentials SET ciphertext = ?1, nonce = ?2, passphrase_ciphertext = ?3, passphrase_nonce = ?4, updated_at = ?5 WHERE id = ?6",
                params![
                    cred.ciphertext,
                    cred.nonce,
                    cred.passphrase_ciphertext,
                    cred.passphrase_nonce,
                    cred.updated_at,
                    cred.id,
                ],
            )?;
        }

        tx.commit()?;
        Ok(())
    }

    pub fn get_credential(&self, id: &str) -> Result<Option<Credential>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
            "SELECT id, kind, ciphertext, nonce, passphrase_ciphertext, passphrase_nonce, name, key_type, public_key, fingerprint, username, created_at, updated_at FROM credentials WHERE id = ?1"
        )?;

        let mut rows = stmt.query(params![id])?;
        if let Some(row) = rows.next()? {
            Ok(Some(Credential {
                id: row.get(0)?,
                kind: row.get(1)?,
                ciphertext: row.get(2)?,
                nonce: row.get(3)?,
                passphrase_ciphertext: row.get(4)?,
                passphrase_nonce: row.get(5)?,
                name: row.get(6)?,
                key_type: row.get(7)?,
                public_key: row.get(8)?,
                fingerprint: row.get(9)?,
                username: row.get(10)?,
                created_at: row.get(11)?,
                updated_at: row.get(12)?,
            }))
        } else {
            Ok(None)
        }
    }

    pub fn list_credentials(&self) -> Result<Vec<Credential>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
            "SELECT id, kind, ciphertext, nonce, passphrase_ciphertext, passphrase_nonce, name, key_type, public_key, fingerprint, username, created_at, updated_at FROM credentials ORDER BY name ASC"
        )?;
        let list = stmt.query_map([], |row| {
            Ok(Credential {
                id: row.get(0)?,
                kind: row.get(1)?,
                ciphertext: row.get(2)?,
                nonce: row.get(3)?,
                passphrase_ciphertext: row.get(4)?,
                passphrase_nonce: row.get(5)?,
                name: row.get(6)?,
                key_type: row.get(7)?,
                public_key: row.get(8)?,
                fingerprint: row.get(9)?,
                username: row.get(10)?,
                created_at: row.get(11)?,
                updated_at: row.get(12)?,
            })
        })?.filter_map(|r| r.ok()).collect();
        Ok(list)
    }

    pub fn delete_credential(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute("DELETE FROM credentials WHERE id = ?1", params![id])?;
        let now = chrono::Utc::now().to_rfc3339();
        let _ = conn.execute(
            "INSERT INTO tombstones (entity_type, entity_id, deleted_at) VALUES ('credential', ?1, ?2)
             ON CONFLICT(entity_type, entity_id) DO UPDATE SET deleted_at=excluded.deleted_at",
            params![id, now],
        );
        Ok(())
    }

    /// Returns all named Keychain entries (omits old unlabelled anonymous credentials
    /// that were auto-created per host without names).
    pub fn list_keychain_items(&self) -> Result<Vec<KeychainItem>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
            "SELECT id, kind, name, key_type, public_key, fingerprint, username, created_at, updated_at
             FROM credentials
             WHERE name != ''
               AND kind IN ('private_key', 'public_key', 'password')
             ORDER BY name ASC",
        )?;
        let items = stmt
            .query_map([], |row| {
                Ok(KeychainItem {
                    id: row.get(0)?,
                    kind: row.get(1)?,
                    name: row.get(2)?,
                    key_type: row.get(3)?,
                    public_key: row.get(4)?,
                    fingerprint: row.get(5)?,
                    username: row.get(6)?,
                    created_at: row.get(7)?,
                    updated_at: row.get(8)?,
                })
            })?
            .filter_map(|r| r.ok())
            .collect();
        Ok(items)
    }

    /// Writes a bulk host import in one transaction: the folders (parents
    /// before children), then the hosts. Either everything is saved or, on
    /// any error, nothing is.
    pub fn import_hosts(&self, folders: &[Folder], hosts: &[Host]) -> Result<()> {
        let conn = self.conn.lock();
        let tx = conn.unchecked_transaction()?;
        for folder in folders {
            self.save_folder(folder)?;
        }
        for host in hosts {
            self.save_host(host)?;
        }
        tx.commit()
    }

    pub fn list_folders(&self) -> Result<Vec<Folder>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare("SELECT id, name, parent_id, created_at, updated_at FROM folders ORDER BY name ASC")?;
        let folders = stmt.query_map([], |row| {
            let created_at: String = row.get(3)?;
            let updated_at: String = row.get(4).unwrap_or_else(|_| created_at.clone());
            let updated_at = if updated_at.is_empty() { created_at.clone() } else { updated_at };
            Ok(Folder {
                id: row.get(0)?,
                name: row.get(1)?,
                parent_id: row.get(2)?,
                created_at,
                updated_at,
            })
        })?.filter_map(|r| r.ok()).collect();

        Ok(folders)
    }

    pub fn get_folder(&self, id: &str) -> Result<Option<Folder>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare("SELECT id, name, parent_id, created_at, updated_at FROM folders WHERE id = ?1")?;
        let mut rows = stmt.query(params![id])?;
        if let Some(row) = rows.next()? {
            let created_at: String = row.get(3)?;
            let updated_at: String = row.get(4).unwrap_or_else(|_| created_at.clone());
            let updated_at = if updated_at.is_empty() { created_at.clone() } else { updated_at };
            Ok(Some(Folder {
                id: row.get(0)?,
                name: row.get(1)?,
                parent_id: row.get(2)?,
                created_at,
                updated_at,
            }))
        } else {
            Ok(None)
        }
    }

    pub fn save_folder(&self, folder: &Folder) -> Result<()> {
        let conn = self.conn.lock();
        let updated_at = if folder.updated_at.is_empty() {
            chrono::Utc::now().to_rfc3339()
        } else {
            folder.updated_at.clone()
        };
        conn.execute(
            "INSERT INTO folders (id, name, parent_id, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(id) DO UPDATE SET
                name=excluded.name,
                parent_id=excluded.parent_id,
                updated_at=excluded.updated_at",
            params![folder.id, folder.name, folder.parent_id, folder.created_at, updated_at],
        )?;
        Ok(())
    }

    /// Checks that `parent_id` is a valid parent for folder `id` (or for a new
    /// folder when `id` is `None`): the parent must exist, and must not be the
    /// folder itself or one of its descendants, which would create a cycle.
    pub fn validate_folder_parent(&self, id: Option<&str>, parent_id: &str) -> std::result::Result<(), String> {
        let parents = self.folder_parent_map().map_err(|e| e.to_string())?;
        if !parents.contains_key(parent_id) {
            return Err("Parent group not found".to_string());
        }
        let Some(id) = id else { return Ok(()) };
        let mut current = Some(parent_id.to_string());
        let mut steps = 0;
        while let Some(cur) = current {
            if cur == id {
                return Err("A group cannot be moved inside itself or one of its subgroups".to_string());
            }
            steps += 1;
            if steps > parents.len() {
                // Existing data already contains a cycle above this point;
                // it doesn't involve `id`, so this move is still safe.
                break;
            }
            current = parents.get(&cur).cloned().flatten();
        }
        Ok(())
    }

    fn folder_parent_map(&self) -> Result<std::collections::HashMap<String, Option<String>>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare("SELECT id, parent_id FROM folders")?;
        let map = stmt
            .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)))?
            .filter_map(|r| r.ok())
            .collect();
        Ok(map)
    }

    /// Breaks any parent cycle between folders (possible when two devices
    /// concurrently nest groups inside each other and then sync) by moving
    /// one folder of each cycle to the top level. Deterministic: the folder
    /// with the smallest id in the walk order is detached.
    fn break_folder_cycles(&self) -> Result<usize> {
        let mut parents = self.folder_parent_map()?;
        let mut ids: Vec<String> = parents.keys().cloned().collect();
        ids.sort();
        let mut broken = 0;
        for start in &ids {
            let mut seen = std::collections::HashSet::new();
            let mut current = Some(start.clone());
            while let Some(cur) = current {
                if !seen.insert(cur.clone()) {
                    // Only `start` is detached; if the cycle doesn't pass
                    // through it, a later iteration starting inside it will.
                    if cur == *start {
                        parents.insert(start.clone(), None);
                        let conn = self.conn.lock();
                        conn.execute("UPDATE folders SET parent_id = NULL WHERE id = ?1", params![start])?;
                        broken += 1;
                    }
                    break;
                }
                current = parents.get(&cur).cloned().flatten();
            }
        }
        Ok(broken)
    }

    /// Deletes a folder. Its subgroups and hosts move up to the deleted
    /// folder's parent (or to the top level), so nothing inside is lost.
    pub fn delete_folder(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock();
        let now = chrono::Utc::now().to_rfc3339();
        let parent_id: Option<String> = conn
            .query_row("SELECT parent_id FROM folders WHERE id = ?1", params![id], |row| row.get(0))
            .optional()?
            .flatten();
        // Don't bump updated_at: rows merge last-write-wins as a whole, so a
        // bump would beat unsynced edits to these rows on other devices.
        // Peers on this version apply the same move when they receive the
        // folder's tombstone (0.10.0 and older move the contents to the top
        // level instead), and a merge never lets a stale bundle point these
        // rows back at the deleted folder.
        let _ = conn.execute(
            "UPDATE hosts SET folder_id = ?2 WHERE folder_id = ?1",
            params![id, parent_id],
        );
        let _ = conn.execute(
            "UPDATE folders SET parent_id = ?2 WHERE parent_id = ?1",
            params![id, parent_id],
        );
        conn.execute("DELETE FROM folders WHERE id = ?1", params![id])?;
        let _ = conn.execute(
            "INSERT INTO tombstones (entity_type, entity_id, deleted_at) VALUES ('folder', ?1, ?2)
             ON CONFLICT(entity_type, entity_id) DO UPDATE SET deleted_at=excluded.deleted_at",
            params![id, now],
        );
        Ok(())
    }

    pub fn list_port_forwards(&self) -> Result<Vec<PortForwardRule>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
            "SELECT id, host_id, label, forward_type, local_address, local_port, remote_address, remote_port, created_at FROM port_forwards ORDER BY label ASC"
        )?;

        let rules = stmt.query_map([], |row| {
            Ok(PortForwardRule {
                id: row.get(0)?,
                host_id: row.get(1)?,
                label: row.get(2)?,
                forward_type: row.get(3)?,
                local_address: row.get(4)?,
                local_port: row.get(5)?,
                remote_address: row.get(6)?,
                remote_port: row.get(7)?,
                created_at: row.get(8)?,
            })
        })?.filter_map(|r| r.ok()).collect();

        Ok(rules)
    }

    pub fn get_port_forward(&self, id: &str) -> Result<Option<PortForwardRule>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
            "SELECT id, host_id, label, forward_type, local_address, local_port, remote_address, remote_port, created_at FROM port_forwards WHERE id = ?1"
        )?;

        let mut rows = stmt.query(params![id])?;
        if let Some(row) = rows.next()? {
            Ok(Some(PortForwardRule {
                id: row.get(0)?,
                host_id: row.get(1)?,
                label: row.get(2)?,
                forward_type: row.get(3)?,
                local_address: row.get(4)?,
                local_port: row.get(5)?,
                remote_address: row.get(6)?,
                remote_port: row.get(7)?,
                created_at: row.get(8)?,
            }))
        } else {
            Ok(None)
        }
    }

    pub fn save_port_forward(&self, rule: &PortForwardRule) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO port_forwards (id, host_id, label, forward_type, local_address, local_port, remote_address, remote_port, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(id) DO UPDATE SET
                host_id=excluded.host_id,
                label=excluded.label,
                forward_type=excluded.forward_type,
                local_address=excluded.local_address,
                local_port=excluded.local_port,
                remote_address=excluded.remote_address,
                remote_port=excluded.remote_port",
            params![
                rule.id,
                rule.host_id,
                rule.label,
                rule.forward_type,
                rule.local_address,
                rule.local_port,
                rule.remote_address,
                rule.remote_port,
                rule.created_at,
            ],
        )?;
        Ok(())
    }

    pub fn delete_port_forward(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute("DELETE FROM port_forwards WHERE id = ?1", params![id])?;
        let now = chrono::Utc::now().to_rfc3339();
        let _ = conn.execute(
            "INSERT INTO tombstones (entity_type, entity_id, deleted_at) VALUES ('port_forward', ?1, ?2)
             ON CONFLICT(entity_type, entity_id) DO UPDATE SET deleted_at=excluded.deleted_at",
            params![id, now],
        );
        Ok(())
    }

    pub fn list_snippets(&self) -> Result<Vec<Snippet>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
            "SELECT id, title, command, tags, created_at, updated_at FROM snippets ORDER BY title ASC"
        )?;

        let snippets = stmt.query_map([], |row| {
            let tags_str: String = row.get(3)?;
            let tags: Vec<String> = serde_json::from_str(&tags_str).unwrap_or_default();
            Ok(Snippet {
                id: row.get(0)?,
                title: row.get(1)?,
                command: row.get(2)?,
                tags,
                created_at: row.get(4)?,
                updated_at: row.get(5)?,
            })
        })?.filter_map(|r| r.ok()).collect();

        Ok(snippets)
    }

    pub fn save_snippet(&self, snippet: &Snippet) -> Result<()> {
        let conn = self.conn.lock();
        let tags_str = serde_json::to_string(&snippet.tags).unwrap_or_else(|_| "[]".to_string());

        conn.execute(
            "INSERT INTO snippets (id, title, command, tags, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(id) DO UPDATE SET
                title=excluded.title,
                command=excluded.command,
                tags=excluded.tags,
                updated_at=excluded.updated_at",
            params![
                snippet.id,
                snippet.title,
                snippet.command,
                tags_str,
                snippet.created_at,
                snippet.updated_at,
            ],
        )?;
        Ok(())
    }

    pub fn delete_snippet(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute("DELETE FROM snippets WHERE id = ?1", params![id])?;
        let now = chrono::Utc::now().to_rfc3339();
        let _ = conn.execute(
            "INSERT INTO tombstones (entity_type, entity_id, deleted_at) VALUES ('snippet', ?1, ?2)
             ON CONFLICT(entity_type, entity_id) DO UPDATE SET deleted_at=excluded.deleted_at",
            params![id, now],
        );
        Ok(())
    }

    pub fn get_snippet(&self, id: &str) -> Result<Option<Snippet>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
            "SELECT id, title, command, tags, created_at, updated_at FROM snippets WHERE id = ?1"
        )?;
        let mut rows = stmt.query(params![id])?;
        if let Some(row) = rows.next()? {
            let tags_str: String = row.get(3)?;
            let tags: Vec<String> = serde_json::from_str(&tags_str).unwrap_or_default();
            Ok(Some(Snippet {
                id: row.get(0)?,
                title: row.get(1)?,
                command: row.get(2)?,
                tags,
                created_at: row.get(4)?,
                updated_at: row.get(5)?,
            }))
        } else {
            Ok(None)
        }
    }

    pub fn list_workspace_presets(&self) -> Result<Vec<WorkspacePreset>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
            "SELECT id, name, description, layout, nodes, broadcast_on_launch, created_at, updated_at FROM workspace_presets ORDER BY name COLLATE NOCASE ASC"
        )?;

        let presets = stmt.query_map([], |row| {
            let nodes_str: String = row.get(4)?;
            let nodes: Vec<PresetNode> = serde_json::from_str(&nodes_str).unwrap_or_default();
            Ok(WorkspacePreset {
                id: row.get(0)?,
                name: row.get(1)?,
                description: row.get(2)?,
                layout: row.get(3)?,
                nodes,
                broadcast_on_launch: row.get(5)?,
                created_at: row.get(6)?,
                updated_at: row.get(7)?,
            })
        })?.filter_map(|r| r.ok()).collect();

        Ok(presets)
    }

    pub fn get_workspace_preset(&self, id: &str) -> Result<Option<WorkspacePreset>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
            "SELECT id, name, description, layout, nodes, broadcast_on_launch, created_at, updated_at FROM workspace_presets WHERE id = ?1"
        )?;
        let mut rows = stmt.query(params![id])?;
        if let Some(row) = rows.next()? {
            let nodes_str: String = row.get(4)?;
            let nodes: Vec<PresetNode> = serde_json::from_str(&nodes_str).unwrap_or_default();
            Ok(Some(WorkspacePreset {
                id: row.get(0)?,
                name: row.get(1)?,
                description: row.get(2)?,
                layout: row.get(3)?,
                nodes,
                broadcast_on_launch: row.get(5)?,
                created_at: row.get(6)?,
                updated_at: row.get(7)?,
            }))
        } else {
            Ok(None)
        }
    }

    pub fn save_workspace_preset(&self, preset: &WorkspacePreset) -> Result<()> {
        let conn = self.conn.lock();
        let nodes_str = serde_json::to_string(&preset.nodes).unwrap_or_else(|_| "[]".to_string());

        conn.execute(
            "INSERT INTO workspace_presets (id, name, description, layout, nodes, broadcast_on_launch, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(id) DO UPDATE SET
                name=excluded.name,
                description=excluded.description,
                layout=excluded.layout,
                nodes=excluded.nodes,
                broadcast_on_launch=excluded.broadcast_on_launch,
                updated_at=excluded.updated_at",
            params![
                preset.id,
                preset.name,
                preset.description,
                preset.layout,
                nodes_str,
                preset.broadcast_on_launch,
                preset.created_at,
                preset.updated_at,
            ],
        )?;
        Ok(())
    }

    pub fn delete_workspace_preset(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute("DELETE FROM workspace_presets WHERE id = ?1", params![id])?;
        let now = chrono::Utc::now().to_rfc3339();
        let _ = conn.execute(
            "INSERT INTO tombstones (entity_type, entity_id, deleted_at) VALUES ('workspace_preset', ?1, ?2)
             ON CONFLICT(entity_type, entity_id) DO UPDATE SET deleted_at=excluded.deleted_at",
            params![id, now],
        );
        Ok(())
    }

    pub fn list_ai_providers(&self) -> Result<Vec<AiProvider>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
            "SELECT id, name, provider_type, base_url, model_name, credential_id, is_active, created_at, updated_at FROM ai_providers ORDER BY name ASC"
        )?;

        let providers = stmt.query_map([], |row| {
            let is_active_int: i32 = row.get(6)?;
            Ok(AiProvider {
                id: row.get(0)?,
                name: row.get(1)?,
                provider_type: row.get(2)?,
                base_url: row.get(3)?,
                model_name: row.get(4)?,
                credential_id: row.get(5)?,
                is_active: is_active_int != 0,
                created_at: row.get(7)?,
                updated_at: row.get(8)?,
            })
        })?.filter_map(|r| r.ok()).collect();

        Ok(providers)
    }

    pub fn get_ai_provider(&self, id: &str) -> Result<Option<AiProvider>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
            "SELECT id, name, provider_type, base_url, model_name, credential_id, is_active, created_at, updated_at FROM ai_providers WHERE id = ?1"
        )?;
        let mut rows = stmt.query(params![id])?;
        if let Some(row) = rows.next()? {
            let is_active_int: i32 = row.get(6)?;
            Ok(Some(AiProvider {
                id: row.get(0)?,
                name: row.get(1)?,
                provider_type: row.get(2)?,
                base_url: row.get(3)?,
                model_name: row.get(4)?,
                credential_id: row.get(5)?,
                is_active: is_active_int != 0,
                created_at: row.get(7)?,
                updated_at: row.get(8)?,
            }))
        } else {
            Ok(None)
        }
    }

    pub fn get_active_ai_provider(&self) -> Result<Option<AiProvider>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
            "SELECT id, name, provider_type, base_url, model_name, credential_id, is_active, created_at, updated_at FROM ai_providers WHERE is_active = 1 LIMIT 1"
        )?;
        let mut rows = stmt.query([])?;
        if let Some(row) = rows.next()? {
            let is_active_int: i32 = row.get(6)?;
            Ok(Some(AiProvider {
                id: row.get(0)?,
                name: row.get(1)?,
                provider_type: row.get(2)?,
                base_url: row.get(3)?,
                model_name: row.get(4)?,
                credential_id: row.get(5)?,
                is_active: is_active_int != 0,
                created_at: row.get(7)?,
                updated_at: row.get(8)?,
            }))
        } else {
            // If none explicitly active, return first available
            let mut stmt2 = conn.prepare(
                "SELECT id, name, provider_type, base_url, model_name, credential_id, is_active, created_at, updated_at FROM ai_providers ORDER BY created_at ASC LIMIT 1"
            )?;
            let mut rows2 = stmt2.query([])?;
            if let Some(row) = rows2.next()? {
                let is_active_int: i32 = row.get(6)?;
                Ok(Some(AiProvider {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    provider_type: row.get(2)?,
                    base_url: row.get(3)?,
                    model_name: row.get(4)?,
                    credential_id: row.get(5)?,
                    is_active: is_active_int != 0,
                    created_at: row.get(7)?,
                    updated_at: row.get(8)?,
                }))
            } else {
                Ok(None)
            }
        }
    }

    pub fn save_ai_provider(&self, provider: &AiProvider) -> Result<()> {
        let conn = self.conn.lock();
        let is_active_int = if provider.is_active { 1 } else { 0 };

        // If this provider is marked active, deactivate others
        if provider.is_active {
            let _ = conn.execute("UPDATE ai_providers SET is_active = 0 WHERE id != ?1", params![provider.id]);
        }

        conn.execute(
            "INSERT INTO ai_providers (id, name, provider_type, base_url, model_name, credential_id, is_active, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(id) DO UPDATE SET
                name=excluded.name,
                provider_type=excluded.provider_type,
                base_url=excluded.base_url,
                model_name=excluded.model_name,
                credential_id=excluded.credential_id,
                is_active=excluded.is_active,
                updated_at=excluded.updated_at",
            params![
                provider.id,
                provider.name,
                provider.provider_type,
                provider.base_url,
                provider.model_name,
                provider.credential_id,
                is_active_int,
                provider.created_at,
                provider.updated_at,
            ],
        )?;
        Ok(())
    }

    pub fn set_active_ai_provider(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute("UPDATE ai_providers SET is_active = 0", [])?;
        conn.execute("UPDATE ai_providers SET is_active = 1 WHERE id = ?1", params![id])?;
        Ok(())
    }

    pub fn delete_ai_provider(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute("DELETE FROM ai_providers WHERE id = ?1", params![id])?;
        let now = chrono::Utc::now().to_rfc3339();
        let _ = conn.execute(
            "INSERT INTO tombstones (entity_type, entity_id, deleted_at) VALUES ('ai_provider', ?1, ?2)
             ON CONFLICT(entity_type, entity_id) DO UPDATE SET deleted_at=excluded.deleted_at",
            params![id, now],
        );
        Ok(())
    }

    pub fn get_known_host(&self, address: &str, port: u16) -> Result<Option<KnownHost>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
            "SELECT address, port, key_type, fingerprint, first_seen_at, last_seen_at FROM known_hosts WHERE address = ?1 AND port = ?2"
        )?;
        let mut rows = stmt.query(params![address, port])?;
        if let Some(row) = rows.next()? {
            Ok(Some(KnownHost {
                address: row.get(0)?,
                port: row.get(1)?,
                key_type: row.get(2)?,
                fingerprint: row.get(3)?,
                first_seen_at: row.get(4)?,
                last_seen_at: row.get(5)?,
            }))
        } else {
            Ok(None)
        }
    }

    pub fn save_known_host(&self, entry: &KnownHost) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO known_hosts (address, port, key_type, fingerprint, first_seen_at, last_seen_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(address, port) DO UPDATE SET
                key_type=excluded.key_type,
                fingerprint=excluded.fingerprint,
                last_seen_at=excluded.last_seen_at",
            params![
                entry.address,
                entry.port,
                entry.key_type,
                entry.fingerprint,
                entry.first_seen_at,
                entry.last_seen_at,
            ],
        )?;
        Ok(())
    }

    pub fn delete_known_host(&self, address: &str, port: u16) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute(
            "DELETE FROM known_hosts WHERE address = ?1 AND port = ?2",
            params![address, port],
        )?;
        Ok(())
    }

    /// Replaces the trusted key of `address:port` after the user accepted a
    /// changed host key, but only while the stored fingerprint is still
    /// `old_fingerprint`: if the entry changed or vanished in the meantime,
    /// nothing is written and `false` is returned. The new key counts as
    /// first seen now.
    pub fn replace_known_host_key(
        &self,
        address: &str,
        port: u16,
        old_fingerprint: &str,
        key_type: &str,
        new_fingerprint: &str,
        now: &str,
    ) -> Result<bool> {
        let conn = self.conn.lock();
        let changed = conn.execute(
            "UPDATE known_hosts
             SET key_type = ?4, fingerprint = ?5, first_seen_at = ?6, last_seen_at = ?6
             WHERE address = ?1 AND port = ?2 AND fingerprint = ?3",
            params![address, port, old_fingerprint, key_type, new_fingerprint, now],
        )?;
        Ok(changed == 1)
    }

    pub fn list_known_hosts(&self) -> Result<Vec<KnownHost>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
            "SELECT address, port, key_type, fingerprint, first_seen_at, last_seen_at FROM known_hosts ORDER BY last_seen_at DESC"
        )?;
        let list = stmt.query_map([], |row| {
            Ok(KnownHost {
                address: row.get(0)?,
                port: row.get(1)?,
                key_type: row.get(2)?,
                fingerprint: row.get(3)?,
                first_seen_at: row.get(4)?,
                last_seen_at: row.get(5)?,
            })
        })?.filter_map(|r| r.ok()).collect();
        Ok(list)
    }

    // Vault metadata: salt & verification token to confirm correct master password
    pub fn get_vault_meta(&self, key: &str) -> Result<Option<Vec<u8>>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare("SELECT value FROM vault_meta WHERE key = ?1")?;
        let mut rows = stmt.query(params![key])?;
        if let Some(row) = rows.next()? {
            Ok(Some(row.get(0)?))
        } else {
            Ok(None)
        }
    }

    pub fn set_vault_meta(&self, key: &str, value: &[u8]) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO vault_meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    /// True when `bundle` carries vault metadata identical to this database's,
    /// i.e. its credential ciphertext was produced with the same vault key.
    /// A bundle without vault metadata can't be verified and never matches.
    pub fn bundle_vault_matches(&self, bundle: &BackupBundle) -> Result<bool> {
        let (Some(salt), Some(ct)) = (&bundle.vault_salt, &bundle.vault_verifier_ciphertext) else {
            return Ok(false);
        };
        Ok(self.get_vault_meta("salt")?.as_ref() == Some(salt)
            && self.get_vault_meta("verifier_ciphertext")?.as_ref() == Some(ct))
    }

    /// Whether the local vault has been set up (has a salt).
    pub fn vault_initialized(&self) -> Result<bool> {
        Ok(self.get_vault_meta("salt")?.is_some())
    }

    /// Persisted "the sync server's vault differs from ours" flag. While set,
    /// sync pushes are refused so this device can't overwrite the server with
    /// a bundle encrypted under a stale vault key. Stored in `vault_meta` so it
    /// survives restarts and is cleared by "Reset Vault".
    pub fn sync_vault_mismatch(&self) -> Result<bool> {
        Ok(self.get_vault_meta(SYNC_VAULT_MISMATCH_KEY)?.is_some())
    }

    pub fn set_sync_vault_mismatch(&self, mismatch: bool) -> Result<()> {
        if mismatch {
            self.set_vault_meta(SYNC_VAULT_MISMATCH_KEY, b"1")
        } else {
            let conn = self.conn.lock();
            conn.execute("DELETE FROM vault_meta WHERE key = ?1", params![SYNC_VAULT_MISMATCH_KEY])?;
            Ok(())
        }
    }

    /// Hard-wipe all credentials and vault metadata (used for "Reset Vault").
    pub fn reset_vault(&self) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute_batch(
            "DELETE FROM credentials;
             DELETE FROM vault_meta;
             UPDATE hosts SET credential_id = NULL;",
        )?;
        Ok(())
    }

    /// Build a full snapshot of every table for export. Credential fields stay
    /// as their AES-256-GCM ciphertext/nonce — nothing here is plaintext.
    pub fn export_backup_bundle(&self, app_version: &str) -> Result<BackupBundle> {
        let vault_salt = self.get_vault_meta("salt")?;
        let vault_verifier_ciphertext = self.get_vault_meta("verifier_ciphertext")?;
        let vault_verifier_nonce = self.get_vault_meta("verifier_nonce")?;

        Ok(BackupBundle {
            format_version: 1,
            app_version: app_version.to_string(),
            exported_at: chrono::Utc::now().to_rfc3339(),
            vault_salt,
            vault_verifier_ciphertext,
            vault_verifier_nonce,
            folders: self.list_folders()?,
            credentials: self.list_credentials()?,
            hosts: self.list_hosts()?,
            port_forwards: self.list_port_forwards()?,
            snippets: self.list_snippets()?,
            known_hosts: self.list_known_hosts()?,
            tombstones: self.list_tombstones()?,
            workspace_presets: self.list_workspace_presets()?,
            ai_providers: self.list_ai_providers()?,
        })
    }

    /// Restore a backup bundle. When `replace_all` is true, every table this
    /// bundle covers is wiped first so the import produces an exact copy;
    /// otherwise rows are merged/upserted by their existing primary keys.
    ///
    /// The whole import (wipe, vault metadata, every row) runs in a single
    /// SQLite transaction: if any step fails, the database is rolled back to
    /// exactly what it was before the call. Callers that want an on-disk
    /// safety snapshot for a successful-but-unwanted Replace All must write it
    /// *before* calling this (see `commands::backup_import`).
    pub fn import_backup_bundle(&self, bundle: &BackupBundle, replace_all: bool) -> Result<ImportSummary> {
        // Hold the (reentrant) lock for the whole import so no other thread's
        // writes interleave with the transaction; the helpers called below
        // re-lock on this same thread and share the same connection.
        let conn = self.conn.lock();
        let tx = conn.unchecked_transaction()?;
        // Any `?` error drops `tx`, which rolls everything back.
        let summary = self.import_backup_bundle_inner(bundle, replace_all)?;
        tx.commit()?;
        Ok(summary)
    }

    fn import_backup_bundle_inner(&self, bundle: &BackupBundle, replace_all: bool) -> Result<ImportSummary> {
        {
            let conn = self.conn.lock();
            if replace_all {
                conn.execute_batch(
                    "DELETE FROM tombstones;
                     DELETE FROM known_hosts;
                     DELETE FROM snippets;
                     DELETE FROM workspace_presets;
                     DELETE FROM ai_providers;
                     DELETE FROM port_forwards;
                     DELETE FROM hosts;
                     DELETE FROM credentials;
                     DELETE FROM folders;",
                )?;
            }
        }

        let mut vault_meta_restored = false;
        if let (Some(salt), Some(ct), Some(nonce)) = (
            &bundle.vault_salt,
            &bundle.vault_verifier_ciphertext,
            &bundle.vault_verifier_nonce,
        ) {
            if replace_all {
                // replace_all: always restore vault metadata so credentials encrypted
                // with the backup's master password are actually usable after import.
                self.set_vault_meta("salt", salt)?;
                self.set_vault_meta("verifier_ciphertext", ct)?;
                self.set_vault_meta("verifier_nonce", nonce)?;
                vault_meta_restored = true;
            } else if self.get_vault_meta("salt")?.is_none() {
                // Merge into an uninitialized vault: safe to adopt the backup's meta.
                self.set_vault_meta("salt", salt)?;
                self.set_vault_meta("verifier_ciphertext", ct)?;
                self.set_vault_meta("verifier_nonce", nonce)?;
                vault_meta_restored = true;
            }
            // Merge into an already-initialized vault: keep existing vault_meta so
            // credentials already in the vault remain readable.
        }

        // Credential ciphertext is only usable if it was encrypted under the
        // same vault key as this database. The key is Argon2id(password, salt)
        // and the salt is random per vault (and regenerated on every master
        // password change), so a differing salt/verifier means a different
        // key even when the master password is the same. Importing such
        // ciphertext would yield credentials that can never be decrypted and,
        // during a merge, could overwrite working local copies via LWW.
        let credentials_compatible = self.bundle_vault_matches(bundle)?;

        // Process incoming tombstones during merge or replace
        for ts in &bundle.tombstones {
            self.save_tombstone(ts)?;
            if !replace_all {
                match ts.entity_type.as_str() {
                    "host" => {
                        if let Ok(Some(local)) = self.get_host(&ts.entity_id) {
                            if local.updated_at <= ts.deleted_at {
                                let conn = self.conn.lock();
                                let _ = conn.execute("UPDATE hosts SET jump_host_id = NULL WHERE jump_host_id = ?1", params![&ts.entity_id]);
                                let _ = conn.execute("DELETE FROM hosts WHERE id = ?1", params![&ts.entity_id]);
                            }
                        }
                    }
                    "folder" => {
                        if let Ok(Some(local)) = self.get_folder(&ts.entity_id) {
                            let local_time = if !local.updated_at.is_empty() { &local.updated_at } else { &local.created_at };
                            if local_time <= &ts.deleted_at {
                                // Same as a local delete: contents move up to the
                                // deleted folder's parent rather than to the top level.
                                let conn = self.conn.lock();
                                let _ = conn.execute("UPDATE hosts SET folder_id = ?2 WHERE folder_id = ?1", params![&ts.entity_id, &local.parent_id]);
                                let _ = conn.execute("UPDATE folders SET parent_id = ?2 WHERE parent_id = ?1", params![&ts.entity_id, &local.parent_id]);
                                let _ = conn.execute("DELETE FROM folders WHERE id = ?1", params![&ts.entity_id]);
                            }
                        } else {
                            let conn = self.conn.lock();
                            let _ = conn.execute("UPDATE hosts SET folder_id = NULL WHERE folder_id = ?1", params![&ts.entity_id]);
                            let _ = conn.execute("UPDATE folders SET parent_id = NULL WHERE parent_id = ?1", params![&ts.entity_id]);
                        }
                    }
                    "credential" => {
                        let conn = self.conn.lock();
                        let _ = conn.execute("DELETE FROM credentials WHERE id = ?1", params![&ts.entity_id]);
                    }
                    "snippet" => {
                        if let Ok(Some(local)) = self.get_snippet(&ts.entity_id) {
                            if local.updated_at <= ts.deleted_at {
                                let conn = self.conn.lock();
                                let _ = conn.execute("DELETE FROM snippets WHERE id = ?1", params![&ts.entity_id]);
                            }
                        }
                    }
                    "workspace_preset" => {
                        if let Ok(Some(local)) = self.get_workspace_preset(&ts.entity_id) {
                            if local.updated_at <= ts.deleted_at {
                                let conn = self.conn.lock();
                                let _ = conn.execute("DELETE FROM workspace_presets WHERE id = ?1", params![&ts.entity_id]);
                            }
                        }
                    }
                    "ai_provider" => {
                        if let Ok(Some(local)) = self.get_ai_provider(&ts.entity_id) {
                            if local.updated_at <= ts.deleted_at {
                                let conn = self.conn.lock();
                                let _ = conn.execute("DELETE FROM ai_providers WHERE id = ?1", params![&ts.entity_id]);
                            }
                        }
                    }
                    "port_forward" => {
                        let conn = self.conn.lock();
                        let _ = conn.execute("DELETE FROM port_forwards WHERE id = ?1", params![&ts.entity_id]);
                    }
                    _ => {}
                }
            }
        }

        // A folder this device deleted, which this bundle doesn't bring back.
        // Deleting a folder moves its contents up without bumping them, so a
        // bundle pushed by a device that hadn't pulled the delete yet still
        // points rows at the deleted folder, with the same timestamp. Such a
        // stale link must not undo the local move (it would otherwise be
        // dropped and the row would land at the top level).
        let deleted_folder = |fid: &str| -> bool {
            if replace_all {
                return false;
            }
            let Ok(Some(del_at)) = self.is_tombstoned("folder", fid) else { return false };
            !bundle.folders.iter().any(|f| {
                let t = if !f.updated_at.is_empty() { &f.updated_at } else { &f.created_at };
                f.id == fid && t > &del_at
            })
        };

        for folder in &bundle.folders {
            let mut folder = folder.clone();
            if let Some(pid) = folder.parent_id.clone() {
                if deleted_folder(&pid) {
                    folder.parent_id = self.get_folder(&folder.id)?.and_then(|local| local.parent_id);
                }
            }
            let folder = &folder;
            if !replace_all {
                let incoming_time = if !folder.updated_at.is_empty() { &folder.updated_at } else { &folder.created_at };
                if let Ok(Some(del_at)) = self.is_tombstoned("folder", &folder.id) {
                    if incoming_time <= &del_at {
                        continue;
                    } else {
                        let _ = self.remove_tombstone("folder", &folder.id);
                    }
                }
                if let Ok(Some(local)) = self.get_folder(&folder.id) {
                    let local_time = if !local.updated_at.is_empty() { &local.updated_at } else { &local.created_at };
                    if local_time > incoming_time {
                        continue;
                    }
                }
            }
            self.save_folder(folder)?;
        }
        let mut credentials_imported: usize = 0;
        let credentials_skipped_incompatible = if credentials_compatible { 0 } else { bundle.credentials.len() };
        for cred in &bundle.credentials {
            if !credentials_compatible {
                break;
            }
            if !replace_all {
                let cred_time = if !cred.updated_at.is_empty() { &cred.updated_at } else { &cred.created_at };
                if let Ok(Some(del_at)) = self.is_tombstoned("credential", &cred.id) {
                    if cred_time <= &del_at {
                        continue;
                    } else {
                        let _ = self.remove_tombstone("credential", &cred.id);
                    }
                }
                if let Ok(Some(local)) = self.get_credential(&cred.id) {
                    let local_time = if !local.updated_at.is_empty() { &local.updated_at } else { &local.created_at };
                    if local_time > cred_time {
                        continue;
                    }
                }
            }
            self.save_credential(cred)?;
            credentials_imported += 1;
        }
        for host in &bundle.hosts {
            if !replace_all {
                if let Ok(Some(del_at)) = self.is_tombstoned("host", &host.id) {
                    if host.updated_at <= del_at {
                        continue;
                    } else {
                        let _ = self.remove_tombstone("host", &host.id);
                    }
                }
                if let Ok(Some(local)) = self.get_host(&host.id) {
                    if local.updated_at > host.updated_at {
                        continue;
                    }
                }
            }
            // A host may point at a folder or credential that is neither in
            // the bundle nor locally (hand-edited backup, skipped tombstoned
            // credential, ...). With foreign_keys=ON that would fail the
            // insert and abort the whole import, so drop the dangling link.
            let mut host = host.clone();
            if let Some(fid) = host.folder_id.clone() {
                if deleted_folder(&fid) {
                    host.folder_id = self.get_host(&host.id)?.and_then(|local| local.folder_id);
                }
            }
            if let Some(ref fid) = host.folder_id {
                if self.get_folder(fid)?.is_none() {
                    host.folder_id = None;
                }
            }
            if let Some(ref cid) = host.credential_id {
                if self.get_credential(cid)?.is_none() {
                    host.credential_id = None;
                }
            }
            self.save_host(&host)?;
        }
        for rule in &bundle.port_forwards {
            if !replace_all {
                if let Ok(Some(del_at)) = self.is_tombstoned("port_forward", &rule.id) {
                    if rule.created_at <= del_at {
                        continue;
                    } else {
                        let _ = self.remove_tombstone("port_forward", &rule.id);
                    }
                }
            }
            // A rule is meaningless without its host (and the FK would abort
            // the import), so skip rules whose host didn't make it in.
            if self.get_host(&rule.host_id)?.is_none() {
                continue;
            }
            self.save_port_forward(rule)?;
        }
        for snippet in &bundle.snippets {
            if !replace_all {
                if let Ok(Some(del_at)) = self.is_tombstoned("snippet", &snippet.id) {
                    if snippet.updated_at <= del_at {
                        continue;
                    } else {
                        let _ = self.remove_tombstone("snippet", &snippet.id);
                    }
                }
                if let Ok(Some(local)) = self.get_snippet(&snippet.id) {
                    if local.updated_at > snippet.updated_at {
                        continue;
                    }
                }
            }
            self.save_snippet(snippet)?;
        }

        let mut workspace_presets_imported: usize = 0;
        for preset in &bundle.workspace_presets {
            // Bundles come from files and the sync server, so they may carry a
            // layout this version can't render or launch: skip those presets
            // rather than store unusable rows.
            if !WorkspacePreset::is_known_layout(&preset.layout) {
                continue;
            }
            if !replace_all {
                if let Ok(Some(del_at)) = self.is_tombstoned("workspace_preset", &preset.id) {
                    if preset.updated_at <= del_at {
                        continue;
                    } else {
                        let _ = self.remove_tombstone("workspace_preset", &preset.id);
                    }
                }
                if let Ok(Some(local)) = self.get_workspace_preset(&preset.id) {
                    if local.updated_at > preset.updated_at {
                        continue;
                    }
                }
            }
            self.save_workspace_preset(preset)?;
            workspace_presets_imported += 1;
        }

        let mut ai_providers_imported: usize = 0;
        for provider in &bundle.ai_providers {
            if !replace_all {
                if let Ok(Some(del_at)) = self.is_tombstoned("ai_provider", &provider.id) {
                    if provider.updated_at <= del_at {
                        continue;
                    } else {
                        let _ = self.remove_tombstone("ai_provider", &provider.id);
                    }
                }
                if let Ok(Some(local)) = self.get_ai_provider(&provider.id) {
                    if local.updated_at > provider.updated_at {
                        continue;
                    }
                }
            }
            let mut provider = provider.clone();
            // The referenced API-key credential may have been skipped (tombstoned /
            // newer local copy missing) — with foreign_keys=ON a dangling id would
            // fail the insert and abort the whole import, so drop the link instead.
            if let Some(ref cid) = provider.credential_id {
                if !matches!(self.get_credential(cid), Ok(Some(_))) {
                    provider.credential_id = None;
                }
            }
            // During a merge, don't let an imported "active" flag steal activation
            // from the provider the user currently has selected locally.
            if !replace_all && provider.is_active {
                if let Ok(Some(local_active)) = self.get_active_ai_provider() {
                    if local_active.is_active && local_active.id != provider.id {
                        provider.is_active = false;
                    }
                }
            }
            if let Err(e) = self.save_ai_provider(&provider) {
                eprintln!("Skipping AI provider {} during import: {e}", provider.id);
                continue;
            }
            ai_providers_imported += 1;
        }

        // Post-import cleanup: ensure referential consistency if any parent entity was deleted
        {
            let conn = self.conn.lock();
            let _ = conn.execute(
                "UPDATE hosts SET folder_id = NULL WHERE folder_id IS NOT NULL AND folder_id NOT IN (SELECT id FROM folders)",
                [],
            );
            let _ = conn.execute(
                "UPDATE hosts SET jump_host_id = NULL WHERE jump_host_id IS NOT NULL AND jump_host_id NOT IN (SELECT id FROM hosts)",
                [],
            );
            let _ = conn.execute(
                "UPDATE folders SET parent_id = NULL WHERE parent_id IS NOT NULL AND parent_id NOT IN (SELECT id FROM folders)",
                [],
            );
        }
        // Concurrent nesting on two devices can merge into a parent cycle.
        self.break_folder_cycles()?;

        // TOFU / MITM protection: during a merge, never overwrite an existing
        // trusted fingerprint with a different one from the backup — that would
        // silently defeat host-key verification for servers the user has already
        // connected to. Only import new entries or entries whose fingerprint
        // already matches what we trust.
        let mut known_hosts_imported: usize = 0;
        let mut known_hosts_conflicts: usize = 0;
        for kh in &bundle.known_hosts {
            if replace_all {
                // Table was wiped above; safe to insert verbatim.
                self.save_known_host(kh)?;
                known_hosts_imported += 1;
            } else {
                let existing = self.get_known_host(&kh.address, kh.port)?;
                match existing {
                    None => {
                        self.save_known_host(kh)?;
                        known_hosts_imported += 1;
                    }
                    Some(ref trusted) if trusted.fingerprint == kh.fingerprint => {
                        // Same fingerprint — just refresh last_seen_at.
                        self.save_known_host(kh)?;
                        known_hosts_imported += 1;
                    }
                    Some(_) => {
                        // Fingerprint mismatch: skip this entry to protect the user
                        // from a tampered backup poisoning their TOFU trust store.
                        known_hosts_conflicts += 1;
                    }
                }
            }
        }

        Ok(ImportSummary {
            folders: bundle.folders.len(),
            credentials: credentials_imported,
            credentials_skipped_incompatible,
            hosts: bundle.hosts.len(),
            port_forwards: bundle.port_forwards.len(),
            snippets: bundle.snippets.len(),
            known_hosts: known_hosts_imported,
            known_hosts_conflicts,
            workspace_presets: workspace_presets_imported,
            ai_providers: ai_providers_imported,
            vault_meta_restored,
            safety_snapshot_path: None, // filled in by the command layer
        })
    }
}

fn get_database_path() -> PathBuf {
    let base_dir = dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("termimus");
    base_dir.join("termimus.db")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_db() -> Database {
        Database::open_in_memory().unwrap()
    }

    fn import_host(id: &str, folder_id: Option<&str>) -> Host {
        Host {
            id: id.into(),
            folder_id: folder_id.map(Into::into),
            label: id.into(),
            address: "10.0.0.1".into(),
            port: 22,
            username: "root".into(),
            auth_method: "password".into(),
            credential_id: None,
            tags: vec![],
            last_connected_at: None,
            os_icon: None,
            jump_host_id: None,
            created_at: T0.into(),
            updated_at: T0.into(),
        }
    }

    #[test]
    fn import_hosts_writes_folders_and_hosts() {
        let db = test_db();
        db.import_hosts(&[folder("g1")], &[import_host("h1", Some("g1")), import_host("h2", None)])
            .unwrap();
        assert_eq!(db.list_folders().unwrap().len(), 1);
        assert_eq!(db.list_hosts().unwrap().len(), 2);
    }

    #[test]
    fn import_hosts_is_all_or_nothing() {
        let db = test_db();
        // The second host's folder does not exist (folder_id is a foreign
        // key), so the write fails after the folder and first host.
        let result = db.import_hosts(
            &[folder("g1")],
            &[import_host("h1", Some("g1")), import_host("h2", Some("missing"))],
        );
        assert!(result.is_err());
        assert!(db.list_folders().unwrap().is_empty());
        assert!(db.list_hosts().unwrap().is_empty());
    }

    fn known_host(fingerprint: &str) -> KnownHost {
        KnownHost {
            address: "10.0.0.5".into(),
            port: 22,
            key_type: "ssh-rsa".into(),
            fingerprint: fingerprint.into(),
            first_seen_at: "2026-01-01T00:00:00+00:00".into(),
            last_seen_at: "2026-01-01T00:00:00+00:00".into(),
        }
    }

    #[test]
    fn replace_known_host_key_swaps_the_trusted_key() {
        let db = test_db();
        db.save_known_host(&known_host("SHA256:old")).unwrap();

        let now = "2026-02-01T00:00:00+00:00";
        assert!(db
            .replace_known_host_key("10.0.0.5", 22, "SHA256:old", "ssh-ed25519", "SHA256:new", now)
            .unwrap());

        let kh = db.get_known_host("10.0.0.5", 22).unwrap().unwrap();
        assert_eq!(kh.fingerprint, "SHA256:new");
        assert_eq!(kh.key_type, "ssh-ed25519");
        assert_eq!(kh.first_seen_at, now);
        assert_eq!(kh.last_seen_at, now);
    }

    #[test]
    fn replace_known_host_key_refuses_when_the_stored_key_differs() {
        let db = test_db();
        db.save_known_host(&known_host("SHA256:other")).unwrap();

        // The dialog showed "SHA256:old", but the entry has changed since.
        assert!(!db
            .replace_known_host_key("10.0.0.5", 22, "SHA256:old", "ssh-ed25519", "SHA256:new", "now")
            .unwrap());
        let kh = db.get_known_host("10.0.0.5", 22).unwrap().unwrap();
        assert_eq!(kh.fingerprint, "SHA256:other");

        // No entry at all (e.g. removed in Known Hosts): nothing is created.
        assert!(!db
            .replace_known_host_key("10.0.0.9", 22, "SHA256:old", "ssh-ed25519", "SHA256:new", "now")
            .unwrap());
        assert!(db.get_known_host("10.0.0.9", 22).unwrap().is_none());
    }

    const T0: &str = "2026-01-01T00:00:00+00:00";
    const T1: &str = "2026-02-01T00:00:00+00:00";

    fn folder(id: &str) -> Folder {
        Folder { id: id.into(), name: id.into(), parent_id: None, created_at: T0.into(), updated_at: T0.into() }
    }

    fn credential(id: &str) -> Credential {
        Credential {
            id: id.into(),
            kind: "password".into(),
            ciphertext: vec![1, 2, 3],
            nonce: vec![4, 5, 6],
            passphrase_ciphertext: None,
            passphrase_nonce: None,
            name: id.into(),
            key_type: String::new(),
            public_key: String::new(),
            fingerprint: String::new(),
            username: None,
            created_at: T0.into(),
            updated_at: T0.into(),
        }
    }

    fn host(id: &str, folder_id: Option<&str>, credential_id: Option<&str>) -> Host {
        Host {
            id: id.into(),
            folder_id: folder_id.map(Into::into),
            label: id.into(),
            address: "10.0.0.1".into(),
            port: 22,
            username: "root".into(),
            auth_method: "password".into(),
            credential_id: credential_id.map(Into::into),
            tags: vec![],
            last_connected_at: None,
            os_icon: None,
            jump_host_id: None,
            created_at: T0.into(),
            updated_at: T1.into(),
        }
    }

    fn port_forward(id: &str, host_id: &str) -> PortForwardRule {
        PortForwardRule {
            id: id.into(),
            host_id: host_id.into(),
            label: id.into(),
            forward_type: "local".into(),
            local_address: "127.0.0.1".into(),
            local_port: 8080,
            remote_address: "127.0.0.1".into(),
            remote_port: 80,
            created_at: T0.into(),
        }
    }

    fn snippet(id: &str) -> Snippet {
        Snippet { id: id.into(), title: id.into(), command: "ls".into(), tags: vec![], created_at: T0.into(), updated_at: T0.into() }
    }

    fn bundle() -> BackupBundle {
        BackupBundle {
            format_version: 1,
            app_version: "test".into(),
            exported_at: T0.into(),
            vault_salt: None,
            vault_verifier_ciphertext: None,
            vault_verifier_nonce: None,
            folders: vec![],
            credentials: vec![],
            hosts: vec![],
            port_forwards: vec![],
            snippets: vec![],
            known_hosts: vec![],
            tombstones: vec![],
            workspace_presets: vec![],
            ai_providers: vec![],
        }
    }

    fn with_vault(mut b: BackupBundle, salt: &[u8], ct: &[u8]) -> BackupBundle {
        b.vault_salt = Some(salt.to_vec());
        b.vault_verifier_ciphertext = Some(ct.to_vec());
        b.vault_verifier_nonce = Some(b"nonce".to_vec());
        b
    }

    /// DB with one folder, credential, host and vault salt "old-salt".
    fn seeded_db() -> Database {
        let db = test_db();
        db.save_folder(&folder("f-old")).unwrap();
        db.save_credential(&credential("c-old")).unwrap();
        db.save_host(&host("h-old", Some("f-old"), Some("c-old"))).unwrap();
        db.set_vault_meta("salt", b"old-salt").unwrap();
        db.set_vault_meta("verifier_ciphertext", b"old-ct").unwrap();
        db.set_vault_meta("verifier_nonce", b"old-nonce").unwrap();
        db
    }

    #[test]
    fn failed_replace_all_rolls_back_everything() {
        let db = seeded_db();
        // Make the import fail late: after the wipe, the vault-meta swap and
        // the host inserts have already happened inside the transaction.
        db.conn
            .lock()
            .execute_batch(
                "CREATE TEMP TRIGGER fail_snippet BEFORE INSERT ON snippets
                 BEGIN SELECT RAISE(ABORT, 'boom'); END;",
            )
            .unwrap();

        let mut b = bundle();
        b.vault_salt = Some(b"new-salt".to_vec());
        b.vault_verifier_ciphertext = Some(b"new-ct".to_vec());
        b.vault_verifier_nonce = Some(b"new-nonce".to_vec());
        b.hosts = vec![host("h-new", None, None)];
        b.snippets = vec![snippet("s-new")];

        assert!(db.import_backup_bundle(&b, true).is_err());

        let hosts = db.list_hosts().unwrap();
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].id, "h-old");
        assert_eq!(db.list_folders().unwrap().len(), 1);
        assert_eq!(db.list_credentials().unwrap().len(), 1);
        assert_eq!(db.get_vault_meta("salt").unwrap().as_deref(), Some(&b"old-salt"[..]));
        assert_eq!(db.get_vault_meta("verifier_ciphertext").unwrap().as_deref(), Some(&b"old-ct"[..]));
    }

    #[test]
    fn replace_all_drops_dangling_references_instead_of_failing() {
        // The exact reproduction from issue #59: a host pointing at a
        // nonexistent folder must not abort the import.
        let db = seeded_db();
        let mut b = bundle();
        b.hosts = vec![host("h-new", Some("missing-folder"), Some("missing-cred"))];
        b.port_forwards = vec![port_forward("pf-ok", "h-new"), port_forward("pf-orphan", "missing-host")];

        db.import_backup_bundle(&b, true).unwrap();

        let hosts = db.list_hosts().unwrap();
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].id, "h-new");
        assert_eq!(hosts[0].folder_id, None);
        assert_eq!(hosts[0].credential_id, None);
        let rules = db.list_port_forwards().unwrap();
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].id, "pf-ok");
    }

    #[test]
    fn merge_with_tombstoned_credential_still_imports_host() {
        let db = test_db();
        db.set_vault_meta("salt", b"s").unwrap();
        db.set_vault_meta("verifier_ciphertext", b"v").unwrap();
        let mut b = with_vault(bundle(), b"s", b"v");
        // The credential was deleted after its last update, so the merge
        // skips it — but a host in the same bundle still references it.
        b.tombstones = vec![Tombstone { entity_type: "credential".into(), entity_id: "c1".into(), deleted_at: T1.into() }];
        b.credentials = vec![credential("c1")];
        b.hosts = vec![host("h1", None, Some("c1"))];

        db.import_backup_bundle(&b, false).unwrap();

        assert!(db.get_credential("c1").unwrap().is_none());
        let h = db.get_host("h1").unwrap().unwrap();
        assert_eq!(h.credential_id, None);
    }

    #[test]
    fn successful_replace_all_commits() {
        let db = seeded_db();
        let mut b = with_vault(bundle(), b"new-salt", b"new-ct");
        b.folders = vec![folder("f-new")];
        b.credentials = vec![credential("c-new")];
        b.hosts = vec![host("h-new", Some("f-new"), Some("c-new"))];
        b.snippets = vec![snippet("s-new")];

        db.import_backup_bundle(&b, true).unwrap();

        let hosts = db.list_hosts().unwrap();
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].folder_id.as_deref(), Some("f-new"));
        assert_eq!(hosts[0].credential_id.as_deref(), Some("c-new"));
        assert_eq!(db.list_snippets().unwrap().len(), 1);
    }
    // ── Issue #62: credentials from a different vault ──────────────────────

    #[test]
    fn merge_from_different_vault_skips_credentials_and_keeps_local_ones() {
        let db = seeded_db();
        // Same credential id, newer timestamp (as after a master password
        // change on another device), but encrypted under another vault key.
        let mut foreign = credential("c-old");
        foreign.ciphertext = vec![9, 9, 9];
        foreign.updated_at = T1.into();
        let mut b = with_vault(bundle(), b"other-salt", b"other-ct");
        b.credentials = vec![foreign, credential("c-foreign")];
        b.snippets = vec![snippet("s-new")];

        let summary = db.import_backup_bundle(&b, false).unwrap();

        assert_eq!(summary.credentials, 0);
        assert_eq!(summary.credentials_skipped_incompatible, 2);
        // The working local credential was NOT overwritten by LWW.
        assert_eq!(db.get_credential("c-old").unwrap().unwrap().ciphertext, vec![1, 2, 3]);
        assert!(db.get_credential("c-foreign").unwrap().is_none());
        // Non-secret data still merges, and local vault meta is untouched.
        assert_eq!(db.list_snippets().unwrap().len(), 1);
        assert_eq!(db.get_vault_meta("salt").unwrap().as_deref(), Some(&b"old-salt"[..]));
    }

    #[test]
    fn merge_from_same_vault_imports_credentials() {
        let db = seeded_db();
        let mut b = with_vault(bundle(), b"old-salt", b"old-ct");
        b.credentials = vec![credential("c-new")];

        let summary = db.import_backup_bundle(&b, false).unwrap();

        assert_eq!(summary.credentials, 1);
        assert_eq!(summary.credentials_skipped_incompatible, 0);
        assert!(db.get_credential("c-new").unwrap().is_some());
    }

    #[test]
    fn bundle_without_vault_meta_never_imports_credentials() {
        let db = seeded_db();
        let mut b = bundle();
        b.credentials = vec![credential("c-new")];
        b.hosts = vec![host("h-new", None, Some("c-new"))];

        let summary = db.import_backup_bundle(&b, true).unwrap();

        assert_eq!(summary.credentials_skipped_incompatible, 1);
        assert!(db.get_credential("c-new").unwrap().is_none());
        assert_eq!(db.get_host("h-new").unwrap().unwrap().credential_id, None);
    }

    #[test]
    fn merge_into_uninitialized_vault_adopts_bundle_vault() {
        let db = test_db();
        let mut b = with_vault(bundle(), b"s", b"v");
        b.credentials = vec![credential("c1")];

        let summary = db.import_backup_bundle(&b, false).unwrap();

        assert!(summary.vault_meta_restored);
        assert_eq!(summary.credentials, 1);
    }

    #[test]
    fn sync_vault_mismatch_flag_round_trips() {
        let db = seeded_db();
        assert!(!db.sync_vault_mismatch().unwrap());
        db.set_sync_vault_mismatch(true).unwrap();
        assert!(db.sync_vault_mismatch().unwrap());
        db.set_sync_vault_mismatch(false).unwrap();
        assert!(!db.sync_vault_mismatch().unwrap());
        // Clearing an unset flag is a no-op, not an error.
        db.set_sync_vault_mismatch(false).unwrap();
    }

    fn child(id: &str, parent: &str) -> Folder {
        Folder { parent_id: Some(parent.into()), ..folder(id) }
    }

    #[test]
    fn validate_folder_parent_rejects_cycles_and_missing_parents() {
        let db = test_db();
        db.save_folder(&folder("a")).unwrap();
        db.save_folder(&child("b", "a")).unwrap();
        db.save_folder(&child("c", "b")).unwrap();

        // Valid: a new folder or an unrelated move.
        assert!(db.validate_folder_parent(None, "c").is_ok());
        assert!(db.validate_folder_parent(Some("c"), "a").is_ok());
        // Invalid: itself, a descendant, or a missing parent.
        assert!(db.validate_folder_parent(Some("a"), "a").is_err());
        assert!(db.validate_folder_parent(Some("a"), "c").is_err());
        assert!(db.validate_folder_parent(None, "missing").is_err());
    }

    #[test]
    fn delete_folder_moves_contents_to_its_parent() {
        let db = test_db();
        db.save_folder(&folder("a")).unwrap();
        db.save_folder(&child("b", "a")).unwrap();
        db.save_folder(&child("c", "b")).unwrap();
        db.save_host(&host("h1", Some("b"), None)).unwrap();

        db.delete_folder("b").unwrap();

        let c = db.get_folder("c").unwrap().unwrap();
        assert_eq!(c.parent_id.as_deref(), Some("a"));
        assert_eq!(c.updated_at, T0, "the move must not bump updated_at");
        let h = db.get_host("h1").unwrap().unwrap();
        assert_eq!(h.folder_id.as_deref(), Some("a"));
        assert_eq!(h.updated_at, T1, "the move must not bump updated_at");

        // Deleting a top-level folder moves its contents to the top level.
        db.delete_folder("a").unwrap();
        assert_eq!(db.get_folder("c").unwrap().unwrap().parent_id, None);
        assert_eq!(db.get_host("h1").unwrap().unwrap().folder_id, None);
    }

    #[test]
    fn merge_tombstone_moves_contents_to_deleted_folders_parent() {
        let db = test_db();
        db.save_folder(&folder("a")).unwrap();
        db.save_folder(&child("b", "a")).unwrap();
        db.save_folder(&child("c", "b")).unwrap();
        db.save_host(&host("h1", Some("b"), None)).unwrap();

        let mut b = bundle();
        b.tombstones = vec![Tombstone { entity_type: "folder".into(), entity_id: "b".into(), deleted_at: T1.into() }];
        db.import_backup_bundle(&b, false).unwrap();

        assert!(db.get_folder("b").unwrap().is_none());
        assert_eq!(db.get_folder("c").unwrap().unwrap().parent_id.as_deref(), Some("a"));
        assert_eq!(db.get_host("h1").unwrap().unwrap().folder_id.as_deref(), Some("a"));
    }

    #[test]
    fn merge_breaks_folder_parent_cycles() {
        let db = test_db();
        // Two devices nested a and b inside each other concurrently.
        let mut b = bundle();
        b.folders = vec![child("a", "b"), child("b", "a"), child("c", "a")];
        db.import_backup_bundle(&b, false).unwrap();

        let a = db.get_folder("a").unwrap().unwrap();
        let bf = db.get_folder("b").unwrap().unwrap();
        // Exactly one of the pair is detached; the other stays nested in it.
        assert_eq!(a.parent_id, None);
        assert_eq!(bf.parent_id.as_deref(), Some("a"));
        assert_eq!(db.get_folder("c").unwrap().unwrap().parent_id.as_deref(), Some("a"));
    }

    #[test]
    fn deleting_a_group_elsewhere_keeps_unsynced_host_edits() {
        // This device: h1 sits in group g (inside p) and was edited at T2,
        // after the last sync.
        const T2: &str = "2026-03-01T00:00:00+00:00";
        const T3: &str = "2026-04-01T00:00:00+00:00";
        let db = test_db();
        db.save_folder(&folder("p")).unwrap();
        db.save_folder(&child("g", "p")).unwrap();
        db.save_host(&Host { label: "edited".into(), updated_at: T2.into(), ..host("h1", Some("g"), None) }).unwrap();

        // Another device deleted g at T3. Its copy of h1 moved to p but kept
        // its old timestamp.
        let mut b = bundle();
        b.folders = vec![folder("p")];
        b.hosts = vec![host("h1", Some("p"), None)];
        b.tombstones = vec![Tombstone { entity_type: "folder".into(), entity_id: "g".into(), deleted_at: T3.into() }];
        db.import_backup_bundle(&b, false).unwrap();

        let h = db.get_host("h1").unwrap().unwrap();
        assert_eq!(h.label, "edited", "the local edit must survive");
        assert_eq!(h.folder_id.as_deref(), Some("p"), "the host still moves up to the parent");
    }

    #[test]
    fn stale_bundle_does_not_undo_a_local_group_delete() {
        // This device deleted g (inside p): h1 and subgroup c moved up to p.
        let db = test_db();
        db.save_folder(&folder("p")).unwrap();
        db.save_folder(&child("g", "p")).unwrap();
        db.save_folder(&child("c", "g")).unwrap();
        db.save_host(&host("h1", Some("g"), None)).unwrap();
        db.delete_folder("g").unwrap();

        // A device that never saw the delete pushes its full, older snapshot.
        let mut b = bundle();
        b.folders = vec![folder("p"), child("g", "p"), child("c", "g")];
        b.hosts = vec![host("h1", Some("g"), None)];
        db.import_backup_bundle(&b, false).unwrap();

        assert!(db.get_folder("g").unwrap().is_none(), "the delete stands");
        assert_eq!(db.get_folder("c").unwrap().unwrap().parent_id.as_deref(), Some("p"));
        assert_eq!(db.get_host("h1").unwrap().unwrap().folder_id.as_deref(), Some("p"));
    }

    #[test]
    fn replace_all_restores_nested_groups() {
        let db = seeded_db();
        let mut b = bundle();
        // Subgroups listed before their parents, plus one whose parent is
        // missing from the bundle.
        b.folders = vec![child("c", "b"), child("b", "a"), folder("a"), child("orphan", "gone")];
        b.hosts = vec![host("h1", Some("c"), None)];

        db.import_backup_bundle(&b, true).unwrap();

        assert_eq!(db.list_folders().unwrap().len(), 4);
        assert_eq!(db.get_folder("a").unwrap().unwrap().parent_id, None);
        assert_eq!(db.get_folder("b").unwrap().unwrap().parent_id.as_deref(), Some("a"));
        assert_eq!(db.get_folder("c").unwrap().unwrap().parent_id.as_deref(), Some("b"));
        // A dangling parent is dropped, not fatal: the group becomes top-level.
        assert_eq!(db.get_folder("orphan").unwrap().unwrap().parent_id, None);
        assert_eq!(db.get_host("h1").unwrap().unwrap().folder_id.as_deref(), Some("c"));
    }
}
