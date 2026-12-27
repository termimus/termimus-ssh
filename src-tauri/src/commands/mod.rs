use crate::db::models::{Folder, Host, HostInput, Credential, KeychainItem, KeychainKeyInput, KeychainIdentityInput, PortForwardRule, PortForwardInput, ForwardType, Snippet, SnippetInput, KnownHost, BackupBundle, EncryptedBackupEnvelope, ImportSummary, WorkspacePreset, WorkspacePresetInput, AiProvider, AiProviderInput};
use crate::db::Database;
use crate::pty::PtyManager;
use crate::sftp::{self, FileEntry, SftpManager};
use crate::ssh::{SessionManager, SshAuth};
use crate::tunnel::TunnelManager;
use crate::vault::VaultManager;
use crate::ai::AiClient;
use chrono::Utc;
use keyring::Entry as KeyringEntry;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, State};
use uuid::Uuid;
use zeroize::Zeroizing;

pub struct AppState {
    pub db: Arc<Database>,
    pub vault: Arc<VaultManager>,
    pub ssh: Arc<SessionManager>,
    pub sftp: Arc<SftpManager>,
    pub tunnel: Arc<TunnelManager>,
    pub pty: Arc<PtyManager>,
    pub ai: Arc<AiClient>,
}

#[derive(Serialize)]
pub struct VaultStatus {
    pub is_initialized: bool,
    pub is_unlocked: bool,
}

#[tauri::command]
pub fn vault_status(state: State<AppState>) -> Result<VaultStatus, String> {
    let is_initialized = state
        .db
        .get_vault_meta("salt")
        .map_err(|e| e.to_string())?
        .is_some();
    let is_unlocked = state.vault.is_unlocked();
    Ok(VaultStatus {
        is_initialized,
        is_unlocked,
    })
}

#[tauri::command]
pub fn vault_setup(state: State<AppState>, password: String) -> Result<(), String> {
    if password.len() < 4 {
        return Err("Password must be at least 4 characters long".to_string());
    }
    let salt = VaultManager::generate_salt();
    let key = VaultManager::derive_key(&password, &salt)?;

    state
        .db
        .set_vault_meta("salt", &salt)
        .map_err(|e| e.to_string())?;

    state.vault.set_key(&key);
    let (ciphertext, nonce) = state.vault.encrypt(VaultManager::verification_payload())?;
    state
        .db
        .set_vault_meta("verifier_ciphertext", &ciphertext)
        .map_err(|e| e.to_string())?;
    state
        .db
        .set_vault_meta("verifier_nonce", &nonce)
        .map_err(|e| e.to_string())?;

    Ok(())
}

#[tauri::command]
pub fn vault_unlock(state: State<AppState>, password: String) -> Result<bool, String> {
    let salt = state
        .db
        .get_vault_meta("salt")
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Vault has not been initialized yet".to_string())?;

    let verifier_ct = state
        .db
        .get_vault_meta("verifier_ciphertext")
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Corrupted vault state: verifier missing".to_string())?;

    let verifier_nonce = state
        .db
        .get_vault_meta("verifier_nonce")
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Corrupted vault state: nonce missing".to_string())?;

    let key = VaultManager::derive_key(&password, &salt)?;
    state.vault.set_key(&key);

    match state.vault.decrypt(&verifier_ct, &verifier_nonce) {
        Ok(decrypted) if decrypted == VaultManager::verification_payload() => Ok(true),
        _ => {
            state.vault.lock();
            Err("Incorrect master password".to_string())
        }
    }
}

#[tauri::command]
pub fn vault_lock(state: State<AppState>) -> Result<(), String> {
    state.vault.lock();
    Ok(())
}

// ── OS Keyring helpers ──────────────────────────────────────────────────────
// Service + username identifiers used for every keyring entry.
const KEYRING_SERVICE: &str = "termimus";
const KEYRING_USER: &str = "vault-derived-key";

/// Persist the current in-memory derived key into the OS keyring (KWallet /
/// macOS Keychain / Windows Credential Manager). The key is hex-encoded so it
/// survives any keyring backend that only stores UTF-8 strings.
/// The vault MUST be unlocked before calling this.
#[tauri::command]
pub fn vault_keyring_save(state: State<AppState>) -> Result<(), String> {
    if !state.vault.is_unlocked() {
        return Err("Vault is locked — unlock it first before enabling OS Keyring.".to_string());
    }
    let hex_key = state.vault.export_key_hex()?;
    let entry = KeyringEntry::new(KEYRING_SERVICE, KEYRING_USER)
        .map_err(|e| format!("Keyring init failed: {e}"))?;
    entry
        .set_password(&hex_key)
        .map_err(|e| format!("Failed to save key to OS keyring: {e}"))?;
    Ok(())
}

/// Internal helper to unlock the vault from a stored OS Keyring entry.
pub(crate) fn unlock_from_keyring_internal(state: &AppState) -> Result<bool, String> {
    let entry = KeyringEntry::new(KEYRING_SERVICE, KEYRING_USER)
        .map_err(|e| format!("Keyring init failed: {e}"))?;

    let hex_key = match entry.get_password() {
        Ok(k) => Zeroizing::new(k),
        Err(keyring::Error::NoEntry) => return Ok(false),
        Err(e) => return Err(format!("Keyring read failed: {e}")),
    };

    // Decode hex → 32-byte key
    if hex_key.len() != 64 {
        return Err("Keyring entry is corrupted (unexpected length).".to_string());
    }
    let mut key_bytes = Zeroizing::new([0u8; 32]);
    for (i, chunk) in hex_key.as_bytes().chunks(2).enumerate() {
        let byte_str = std::str::from_utf8(chunk).map_err(|_| "Invalid hex in keyring".to_string())?;
        key_bytes[i] = u8::from_str_radix(byte_str, 16)
            .map_err(|_| "Invalid hex in keyring".to_string())?;
    }

    // Verify the key is correct against the stored verifier before trusting it.
    state.vault.set_key(&key_bytes);
    let verifier_ct = state
        .db
        .get_vault_meta("verifier_ciphertext")
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Corrupted vault state: verifier missing".to_string())?;
    let verifier_nonce = state
        .db
        .get_vault_meta("verifier_nonce")
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Corrupted vault state: nonce missing".to_string())?;

    match state.vault.decrypt(&verifier_ct, &verifier_nonce) {
        Ok(decrypted) if decrypted == VaultManager::verification_payload() => Ok(true),
        _ => {
            // Key is stale (e.g. master password was changed elsewhere) — clear it.
            state.vault.lock();
            let _ = entry.delete_credential();
            Ok(false)
        }
    }
}

/// Try to load the derived key from the OS keyring and unlock the vault
/// silently. Returns `true` if successful, `false` if the keyring has no
/// stored key (e.g. first run or keyring cleared). Hard errors (keyring
/// daemon unavailable) are surfaced as `Err`.
#[tauri::command]
pub fn vault_keyring_unlock(state: State<AppState>) -> Result<bool, String> {
    unlock_from_keyring_internal(&state)
}

/// Check if a vault key is currently stored in the OS keyring.
#[tauri::command]
pub fn vault_keyring_has_key() -> Result<bool, String> {
    let entry = KeyringEntry::new(KEYRING_SERVICE, KEYRING_USER)
        .map_err(|e| format!("Keyring init failed: {e}"))?;
    match entry.get_password().map(Zeroizing::new) {
        Ok(_) => Ok(true),
        Err(keyring::Error::NoEntry) => Ok(false),
        Err(e) => Err(format!("Keyring read failed: {e}")),
    }
}

/// Check whether biometric hardware (e.g. Touch ID on macOS, Windows Hello
/// on Windows) is supported and enrolled.
///
/// Async so the check runs off the main thread: on Windows, `is_supported()`
/// blocks on `CheckAvailabilityAsync().join()`, which would freeze the UI if
/// called from a sync Tauri command.
#[tauri::command]
pub async fn vault_biometric_supported() -> bool {
    tokio::task::spawn_blocking(crate::biometric::is_supported)
        .await
        .unwrap_or(false)
}

/// Authenticate with biometric hardware (Touch ID) and unlock the vault
/// using the key persisted in the OS keyring.
#[tauri::command]
pub async fn vault_biometric_unlock(state: State<'_, AppState>) -> Result<bool, String> {
    // Off the async runtime: on Windows `is_supported()` blocks on
    // `CheckAvailabilityAsync().join()`.
    let supported = tokio::task::spawn_blocking(crate::biometric::is_supported)
        .await
        .unwrap_or(false);
    if !supported {
        return Err("Biometric authentication is not supported or enrolled on this device.".to_string());
    }

    let has_key = vault_keyring_has_key().unwrap_or(false);
    if !has_key {
        return Err("No saved vault key found in OS Keyring. Please unlock with master password first to enable biometric unlock.".to_string());
    }

    let authenticated = tokio::task::spawn_blocking(|| {
        crate::biometric::authenticate("Unlock Termimus Vault")
    })
    .await
    .map_err(|e| format!("Biometric auth task error: {e}"))??;

    if !authenticated {
        return Ok(false);
    }

    unlock_from_keyring_internal(&state)
}

/// Remove the stored key from the OS keyring (when user disables the feature
/// or changes master password).
#[tauri::command]
pub fn vault_keyring_clear() -> Result<(), String> {
    let entry = KeyringEntry::new(KEYRING_SERVICE, KEYRING_USER)
        .map_err(|e| format!("Keyring init failed: {e}"))?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("Failed to clear keyring entry: {e}")),
    }
}

/// Change the master password: verifies the old password, re-derives a new
/// key, re-encrypts every credential, updates the verifier, and clears any
/// stale keyring entry so the user must re-enable OS Keyring with the new key.
#[tauri::command]
pub fn vault_change_password(
    state: State<AppState>,
    old_password: String,
    new_password: String,
) -> Result<(), String> {
    if new_password.len() < 4 {
        return Err("New password must be at least 4 characters.".to_string());
    }

    // 1. Verify old password against stored verifier.
    let salt = state
        .db
        .get_vault_meta("salt")
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Vault not initialized".to_string())?;
    let old_key = VaultManager::derive_key(&old_password, &salt)?;

    let verifier_ct = state
        .db
        .get_vault_meta("verifier_ciphertext")
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Corrupted vault state".to_string())?;
    let verifier_nonce = state
        .db
        .get_vault_meta("verifier_nonce")
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Corrupted vault state".to_string())?;

    match VaultManager::decrypt_with_key(&old_key, &verifier_ct, &verifier_nonce) {
        Ok(decrypted) if decrypted == VaultManager::verification_payload() => {}
        _ => {
            return Err("Current password is incorrect.".to_string());
        }
    }

    // 2. Derive new key with a fresh salt.
    let new_salt = VaultManager::generate_salt();
    let new_key = VaultManager::derive_key(&new_password, &new_salt)?;

    // 3. Re-encrypt every decryptable credential with the new key.
    let credentials = state.db.list_credentials().map_err(|e| e.to_string())?;
    let mut updated_credentials = Vec::new();

    for mut cred in credentials {
        // Try decrypting credential with old_key. If an orphaned/incompatible entry exists
        // (e.g. from an earlier interrupted re-encryption), safely skip it rather than bricking
        // the user from ever changing their master password.
        match VaultManager::decrypt_with_key(&old_key, &cred.ciphertext, &cred.nonce) {
            Ok(plaintext) => {
                let (new_ct, new_nonce) = VaultManager::encrypt_with_key(&new_key, &plaintext)?;
                cred.ciphertext = new_ct;
                cred.nonce = new_nonce;

                // Re-encrypt passphrase if present.
                if let (Some(pp_ct), Some(pp_nonce)) = (&cred.passphrase_ciphertext, &cred.passphrase_nonce) {
                    if let Ok(pp_plain) = VaultManager::decrypt_with_key(&old_key, pp_ct, pp_nonce) {
                        let (new_pp_ct, new_pp_nonce) = VaultManager::encrypt_with_key(&new_key, &pp_plain)?;
                        cred.passphrase_ciphertext = Some(new_pp_ct);
                        cred.passphrase_nonce = Some(new_pp_nonce);
                    }
                }

                cred.updated_at = chrono::Utc::now().to_rfc3339();
                updated_credentials.push(cred);
            }
            Err(e) => {
                eprintln!("[Vault] Warning: skipping undecryptable credential during re-keying (id: {}): {}", cred.id, e);
            }
        }
    }

    // 4. Generate new verifier payload with new key.
    let (new_verifier_ct, new_verifier_nonce) =
        VaultManager::encrypt_with_key(&new_key, VaultManager::verification_payload())?;

    // 5. Atomically commit salt, verifiers, and re-encrypted credentials in one SQLite transaction.
    state
        .db
        .rekey_vault(
            &new_salt,
            &new_verifier_ct,
            &new_verifier_nonce,
            &updated_credentials,
        )
        .map_err(|e| e.to_string())?;

    // 6. Update in-memory vault key so ongoing operations remain unlocked.
    state.vault.set_key(&new_key);

    // 7. Clear stale keyring entry so user must re-enable with new key.
    let _ = vault_keyring_clear();

    Ok(())
}

/// Hard-reset the vault: wipes all credentials and vault metadata so the user
/// can set a new master password. This is a destructive operation — all SSH
/// keys and passwords stored in the vault are permanently lost.
#[tauri::command]
pub fn vault_reset(state: State<AppState>) -> Result<(), String> {
    state.vault.lock();
    // Clear keyring entry.
    let _ = vault_keyring_clear();
    // Wipe all credential data and vault meta.
    state.db.reset_vault().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn host_list(state: State<AppState>) -> Result<Vec<Host>, String> {
    state.db.list_hosts().map_err(|e| e.to_string())
}

/// The credential an edited host keeps when the form gave no new one: the
/// saved credential, unless the password was `cleared` or it is of another
/// kind than the login method (a private key must never be sent as a password).
fn kept_credential(db: &Database, existing: &Host, auth_method: &str, cleared: bool) -> Result<Option<String>, String> {
    let Some(id) = &existing.credential_id else { return Ok(None) };
    if auth_method == "agent" {
        return Ok(Some(id.clone()));
    }
    let kind = db.get_credential(id).map_err(|e| e.to_string())?.map(|c| c.kind);
    Ok((!cleared && kind.as_deref() == Some(auth_method)).then(|| id.clone()))
}

#[tauri::command]
pub fn host_save(state: State<AppState>, input: HostInput, host_id: Option<String>) -> Result<Host, String> {
    let now = Utc::now().to_rfc3339();
    let id = host_id.unwrap_or_else(|| Uuid::new_v4().to_string());
    let existing = state.db.get_host(&id).map_err(|e| e.to_string())?;

    // A Keychain item was picked from the dropdown — link directly to it,
    // no new anonymous credential needed.
    let mut credential_id = input.credential_id;
    // An empty password (rather than none) means the field was cleared: the
    // user wants to be asked when connecting.
    let password_cleared =
        input.auth_method == "password" && input.secret.as_deref().is_some_and(|s| s.trim().is_empty());

    if credential_id.is_none() {
        if let Some(secret) = input.secret {
            if !secret.trim().is_empty() {
                if !state.vault.is_unlocked() {
                    return Err("Vault must be unlocked to save credentials".to_string());
                }
                let (ciphertext, nonce) = state.vault.encrypt(secret.as_bytes())?;
                let (passphrase_ciphertext, passphrase_nonce) = match input.passphrase {
                    Some(p) if !p.trim().is_empty() => {
                        let (ct, n) = state.vault.encrypt(p.as_bytes())?;
                        (Some(ct), Some(n))
                    }
                    _ => (None, None),
                };

                let cred_id = if let Some(existing_cred_id) = existing.as_ref().and_then(|h| h.credential_id.as_ref()) {
                    if let Ok(Some(existing_cred)) = state.db.get_credential(existing_cred_id) {
                        if existing_cred.name.is_empty() {
                            existing_cred_id.clone()
                        } else {
                            Uuid::new_v4().to_string()
                        }
                    } else {
                        Uuid::new_v4().to_string()
                    }
                } else {
                    Uuid::new_v4().to_string()
                };

                let cred = Credential {
                    id: cred_id,
                    kind: input.auth_method.clone(),
                    ciphertext,
                    nonce,
                    passphrase_ciphertext,
                    passphrase_nonce,
                    // Anonymous one-off credential, not shown in the Keychain list.
                    name: String::new(),
                    key_type: String::new(),
                    public_key: String::new(),
                    fingerprint: String::new(),
                    username: None,
                    created_at: now.clone(),
                    updated_at: now.clone(),
                };
                state.db.save_credential(&cred).map_err(|e| e.to_string())?;
                credential_id = Some(cred.id);
            }
        }
    }

    let created_at = existing.as_ref().map(|h| h.created_at.clone()).unwrap_or_else(|| now.clone());

    if credential_id.is_none() {
        if let Some(h) = &existing {
            credential_id = kept_credential(&state.db, h, &input.auth_method, password_cleared)?;
        }
    }

    let last_connected_at = existing.as_ref().and_then(|h| h.last_connected_at.clone());
    let os_icon = if input.os_icon.is_some() {
        input.os_icon
    } else {
        existing.as_ref().and_then(|h| h.os_icon.clone())
    };
    let jump_host_id = input.jump_host_id;

    let host = Host {
        id,
        folder_id: input.folder_id,
        label: input.label,
        address: input.address,
        port: input.port,
        username: input.username,
        auth_method: input.auth_method,
        credential_id,
        tags: input.tags,
        last_connected_at,
        os_icon,
        jump_host_id,
        created_at,
        updated_at: now,
    };

    state.db.save_host(&host).map_err(|e| e.to_string())?;

    // A cleared one-off password belongs to this host only: remove it.
    if password_cleared && host.credential_id.is_none() {
        if let Some(old_id) = existing.and_then(|h| h.credential_id) {
            let old = state.db.get_credential(&old_id).map_err(|e| e.to_string())?;
            if old.is_some_and(|c| c.name.is_empty() && c.kind == "password") {
                state.db.delete_credential(&old_id).map_err(|e| e.to_string())?;
            }
        }
    }
    Ok(host)
}

#[tauri::command]
pub fn host_delete(state: State<AppState>, id: String) -> Result<(), String> {
    state.db.delete_host(&id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn folder_list(state: State<AppState>) -> Result<Vec<Folder>, String> {
    state.db.list_folders().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn folder_save(
    state: State<AppState>,
    name: String,
    parent_id: Option<String>,
    id: Option<String>,
) -> Result<Folder, String> {
    let parent_id = parent_id.filter(|p| !p.is_empty());
    if let Some(pid) = &parent_id {
        state.db.validate_folder_parent(id.as_deref(), pid)?;
    }
    let now = Utc::now().to_rfc3339();
    let (id, created_at) = if let Some(fid) = id {
        let existing = state.db.get_folder(&fid).map_err(|e| e.to_string())?;
        let cat = existing.map(|f| f.created_at).unwrap_or_else(|| now.clone());
        (fid, cat)
    } else {
        (Uuid::new_v4().to_string(), now.clone())
    };
    let folder = Folder {
        id,
        name,
        parent_id,
        created_at,
        updated_at: now,
    };
    state.db.save_folder(&folder).map_err(|e| e.to_string())?;
    Ok(folder)
}

#[tauri::command]
pub fn folder_delete(state: State<AppState>, id: String) -> Result<(), String> {
    state.db.delete_folder(&id).map_err(|e| e.to_string())
}

fn resolve_host_auth(state: &AppState, host: &Host) -> Result<SshAuth, String> {
    match host.auth_method.as_str() {
        "password" => {
            // No stored password (e.g. an imported host, or the field was
            // left empty): log in like `ssh user@host`, with the SSH agent
            // if one is running, otherwise by asking the user.
            let Some(cred_id) = &host.credential_id else {
                return Ok(SshAuth::Interactive);
            };
            let cred = state
                .db
                .get_credential(cred_id)
                .map_err(|e| e.to_string())?
                .ok_or_else(|| "Credential record not found".to_string())?;
            let bytes = state.vault.decrypt(&cred.ciphertext, &cred.nonce)?;
            let secret =
                String::from_utf8(bytes).map_err(|e| format!("Invalid utf-8 password: {e}"))?;
            Ok(SshAuth::Password(secret))
        }
        "private_key" => {
            let (pem, passphrase) = if let Some(cred_id) = &host.credential_id {
                let cred = state
                    .db
                    .get_credential(cred_id)
                    .map_err(|e| e.to_string())?
                    .ok_or_else(|| "Credential record not found".to_string())?;

                if cred.kind == "public_key" {
                    return Err(format!(
                        "Keychain item '{}' is a Public Key only (starts with ssh-rsa/ssh-ed25519). SSH login requires your matching Private Key (which starts with '-----BEGIN ... PRIVATE KEY-----', e.g. from ~/.ssh/id_rsa or ~/.ssh/id_ed25519 without .pub).",
                        cred.name
                    ));
                }

                let pem_bytes = state.vault.decrypt(&cred.ciphertext, &cred.nonce)?;
                let pem_str = String::from_utf8(pem_bytes).map_err(|e| format!("Invalid utf-8 PEM: {e}"))?;

                if crate::sshkey::is_public_key_text(&pem_str) {
                    return Err("The configured key is an OpenSSH Public Key (starts with ssh-rsa/ssh-ed25519). SSH client login requires the Private Key (starts with '-----BEGIN ... PRIVATE KEY-----'), not the public key.".to_string());
                }

                let pp = match (&cred.passphrase_ciphertext, &cred.passphrase_nonce) {
                    (Some(ct), Some(n)) => {
                        let bytes = state.vault.decrypt(ct, n)?;
                        Some(String::from_utf8(bytes).map_err(|e| format!("Invalid passphrase: {e}"))?)
                    }
                    _ => None,
                };
                (pem_str, pp)
            } else {
                return Err("No private key configured for this host".to_string());
            };
            Ok(SshAuth::PrivateKey { pem, passphrase })
        }
        // No credential is needed: the local SSH agent (e.g. Bitwarden,
        // 1Password, or the system OpenSSH agent) holds the key and signs
        // the login challenge. No private key material is read or stored.
        "agent" => Ok(SshAuth::Agent),
        _ => Err(format!("Unsupported auth method: {}", host.auth_method)),
    }
}

#[tauri::command]
pub async fn ssh_connect(
    app: AppHandle,
    state: State<'_, AppState>,
    host_id: String,
    session_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let host = state
        .db
        .get_host(&host_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Host not found".to_string())?;

    let auth = resolve_host_auth(&state, &host)?;

    let jump_host = if let Some(ref jid) = host.jump_host_id {
        let jump = state
            .db
            .get_host(jid)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "Jump Host / Bastion server not found".to_string())?;
        let jump_auth = resolve_host_auth(&state, &jump)?;
        Some(crate::ssh::JumpHostConfig {
            address: jump.address,
            port: jump.port,
            username: jump.username,
            auth: jump_auth,
        })
    } else {
        None
    };

    let result = state
        .ssh
        .connect(
            app,
            state.db.clone(),
            session_id,
            Some(host_id.clone()),
            host.address,
            host.port,
            host.username,
            auth,
            cols,
            rows,
            jump_host,
        )
        .await;

    if result.is_ok() {
        let _ = state.db.touch_host_last_connected(&host_id);
    }

    result
}

/// Where a Quick Connect session to an unsaved host connects.
#[derive(Debug, Deserialize)]
pub struct AdhocTarget {
    pub address: String,
    pub port: u16,
    pub username: String,
}

/// Quick Connect to a host that is not saved: there is no host row and no
/// stored credential, so the login uses the SSH agent if one is running and
/// otherwise asks the user for a password (or keyboard-interactive answers).
/// Host key verification goes through `SshClientHandler` like every
/// connection.
#[tauri::command]
pub async fn ssh_connect_adhoc(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    target: AdhocTarget,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let address = target.address.trim().to_string();
    let username = target.username.trim().to_string();
    let port = target.port;
    if address.is_empty() {
        return Err("No host address given".to_string());
    }
    if username.is_empty() {
        return Err("No username given".to_string());
    }
    if port == 0 {
        return Err("Invalid port".to_string());
    }

    state
        .ssh
        .connect(
            app,
            state.db.clone(),
            session_id,
            None,
            address,
            port,
            username,
            crate::ssh::SshAuth::Interactive,
            cols,
            rows,
            None,
        )
        .await
}

#[tauri::command]
pub async fn ssh_write(
    state: State<'_, AppState>,
    session_id: String,
    data: Vec<u8>,
) -> Result<(), String> {
    state.ssh.write(&session_id, data).await
}

#[tauri::command]
pub async fn ssh_resize(
    state: State<'_, AppState>,
    session_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    state.ssh.resize(&session_id, cols, rows).await
}

#[tauri::command]
pub async fn ssh_disconnect(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    state.ssh.disconnect(&session_id).await
}

// ================= LOCAL PTY COMMANDS =================

#[tauri::command]
pub fn local_pty_default_shell() -> String {
    PtyManager::detect_default_shell()
}

#[tauri::command]
pub async fn local_pty_spawn(
    state: State<'_, AppState>,
    app: AppHandle,
    session_id: String,
    cols: u16,
    rows: u16,
    shell: Option<String>,
) -> Result<String, String> {
    state.pty.spawn(app, session_id, cols, rows, shell).await
}

#[tauri::command]
pub async fn local_pty_write(
    state: State<'_, AppState>,
    session_id: String,
    data: Vec<u8>,
) -> Result<(), String> {
    state.pty.write(&session_id, &data).await
}

#[tauri::command]
pub async fn local_pty_resize(
    state: State<'_, AppState>,
    session_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    state.pty.resize(&session_id, cols, rows).await
}

#[tauri::command]
pub async fn local_pty_kill(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    state.pty.kill(&session_id).await
}

// ================= SSH KEY COMMANDS =================

#[derive(Debug, Clone, Serialize)]
pub struct GeneratedKeyPairDto {
    pub private_key_pem: String,
    pub public_key_openssh: String,
}

/// Generates a brand new SSH key pair (Ed25519, RSA or ECDSA) for use as a
/// host's private key. Returns both halves so the UI can show the public
/// key immediately for copying onto the remote server; the private key is
/// only persisted (encrypted) once the user saves the host.
#[tauri::command]
pub fn key_generate(algorithm: String, comment: String) -> Result<GeneratedKeyPairDto, String> {
    let pair = crate::sshkey::generate_keypair(&algorithm, &comment)?;
    Ok(GeneratedKeyPairDto {
        private_key_pem: pair.private_key_pem,
        public_key_openssh: pair.public_key_openssh,
    })
}

/// Derives the OpenSSH public key line from a private key PEM the user
/// pasted or imported, so it can be copied onto the remote server's
/// `~/.ssh/authorized_keys` without ever needing the public key stored
/// separately.
#[tauri::command]
pub fn key_derive_public(pem: String, passphrase: Option<String>) -> Result<String, String> {
    crate::sshkey::derive_public_key(&pem, passphrase.as_deref())
}

// ================= KEYCHAIN COMMANDS =================
//
// The Keychain is a Termius-style library of reusable, named credentials
// (SSH keys and password identities). A host's `credential_id` links to
// one of these instead of every host owning its own copy — pick once,
// reuse across every server.

#[tauri::command]
pub fn keychain_list(state: State<AppState>) -> Result<Vec<KeychainItem>, String> {
    state
        .db
        .list_keychain_items()
        .map_err(|e| e.to_string())
}

/// Saves (or updates, if `item_id` is given) a named SSH key in the Keychain.
/// The algorithm badge, OpenSSH public key and fingerprint are re-derived
/// server-side from the PEM so the UI never has to trust client-supplied values.
#[tauri::command]
pub fn keychain_save_key(
    state: State<AppState>,
    input: KeychainKeyInput,
    item_id: Option<String>,
) -> Result<KeychainItem, String> {
    if !state.vault.is_unlocked() {
        return Err("Vault must be unlocked to save Keychain items".to_string());
    }
    if input.name.trim().is_empty() {
        return Err("Key name is required".to_string());
    }

    let existing = if let Some(ref id) = item_id {
        state.db.get_credential(id).map_err(|e| e.to_string())?
    } else {
        None
    };

    let (kind, ciphertext, nonce, passphrase_ciphertext, passphrase_nonce, key_type, public_key, fingerprint) =
        if input.private_key_pem.trim().is_empty() {
            if let Some(ref c) = existing {
                (
                    c.kind.clone(),
                    c.ciphertext.clone(),
                    c.nonce.clone(),
                    c.passphrase_ciphertext.clone(),
                    c.passphrase_nonce.clone(),
                    c.key_type.clone(),
                    c.public_key.clone(),
                    c.fingerprint.clone(),
                )
            } else {
                return Err("Private key is required".to_string());
            }
        } else {
            let details = crate::sshkey::inspect_key(&input.private_key_pem, input.passphrase.as_deref())?;
            let kind = if details.is_public_key_only {
                "public_key".to_string()
            } else {
                "private_key".to_string()
            };

            let (ciphertext, nonce) = state.vault.encrypt(input.private_key_pem.as_bytes())?;
            let (passphrase_ciphertext, passphrase_nonce) = match &input.passphrase {
                Some(p) if !p.trim().is_empty() => {
                    let (ct, n) = state.vault.encrypt(p.as_bytes())?;
                    (Some(ct), Some(n))
                }
                _ => (None, None),
            };
            (
                kind,
                ciphertext,
                nonce,
                passphrase_ciphertext,
                passphrase_nonce,
                details.algorithm,
                details.public_key,
                details.fingerprint,
            )
        };

    let now = Utc::now().to_rfc3339();
    let id = item_id.unwrap_or_else(|| Uuid::new_v4().to_string());
    let created_at = existing.map(|c| c.created_at).unwrap_or_else(|| now.clone());

    let cred = Credential {
        id,
        kind,
        ciphertext,
        nonce,
        passphrase_ciphertext,
        passphrase_nonce,
        name: input.name.trim().to_string(),
        key_type,
        public_key,
        fingerprint,
        username: input.username.filter(|u| !u.trim().is_empty()),
        created_at,
        updated_at: now,
    };
    state.db.save_credential(&cred).map_err(|e| e.to_string())?;
    Ok(KeychainItem::from(&cred))
}

/// Saves (or updates, if `item_id` is given) a named password identity in the Keychain.
#[tauri::command]
pub fn keychain_save_identity(
    state: State<AppState>,
    input: KeychainIdentityInput,
    item_id: Option<String>,
) -> Result<KeychainItem, String> {
    if !state.vault.is_unlocked() {
        return Err("Vault must be unlocked to save Keychain items".to_string());
    }
    if input.name.trim().is_empty() {
        return Err("Identity name is required".to_string());
    }
    if input.password.is_empty() {
        return Err("Password is required".to_string());
    }

    let (ciphertext, nonce) = state.vault.encrypt(input.password.as_bytes())?;

    let now = Utc::now().to_rfc3339();
    let id = item_id.unwrap_or_else(|| Uuid::new_v4().to_string());
    let existing = state.db.get_credential(&id).map_err(|e| e.to_string())?;
    let created_at = existing.map(|c| c.created_at).unwrap_or_else(|| now.clone());

    let cred = Credential {
        id,
        kind: "password".to_string(),
        ciphertext,
        nonce,
        passphrase_ciphertext: None,
        passphrase_nonce: None,
        name: input.name.trim().to_string(),
        key_type: String::new(),
        public_key: String::new(),
        fingerprint: String::new(),
        username: input.username.filter(|u| !u.trim().is_empty()),
        created_at,
        updated_at: now,
    };
    state.db.save_credential(&cred).map_err(|e| e.to_string())?;
    Ok(KeychainItem::from(&cred))
}

#[tauri::command]
pub fn keychain_delete(state: State<AppState>, id: String) -> Result<(), String> {
    state.db.delete_credential(&id).map_err(|e| e.to_string())
}

/// Returns the OpenSSH public key for a stored Keychain SSH key, so it can
/// be copied without re-deriving it from ciphertext on every render.
#[tauri::command]
pub fn keychain_get_public_key(state: State<AppState>, id: String) -> Result<String, String> {
    let cred = state
        .db
        .get_credential(&id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Keychain item not found".to_string())?;
    if cred.public_key.is_empty() {
        return Err("This Keychain item has no public key".to_string());
    }
    Ok(cred.public_key)
}

#[derive(serde::Serialize)]
pub struct DecryptedKeyDetails {
    pub private_key_pem: String,
    pub passphrase: Option<String>,
}

/// Returns the decrypted private key and passphrase for a stored Keychain SSH key.
#[tauri::command]
pub fn keychain_get_private_key(state: State<AppState>, id: String) -> Result<DecryptedKeyDetails, String> {
    if !state.vault.is_unlocked() {
        return Err("Vault must be unlocked to view key".to_string());
    }
    let cred = state
        .db
        .get_credential(&id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Keychain item not found".to_string())?;

    let bytes = state.vault.decrypt(&cred.ciphertext, &cred.nonce)?;
    let private_key_pem = String::from_utf8(bytes).map_err(|e| format!("Invalid utf-8 PEM: {e}"))?;

    let passphrase = match (&cred.passphrase_ciphertext, &cred.passphrase_nonce) {
        (Some(ct), Some(n)) => {
            let pb = state.vault.decrypt(ct, n)?;
            Some(String::from_utf8(pb).map_err(|e| format!("Invalid utf-8 passphrase: {e}"))?)
        }
        _ => None,
    };

    Ok(DecryptedKeyDetails {
        private_key_pem,
        passphrase,
    })
}

/// Returns the decrypted password for a host (used to populate the host edit form).
#[tauri::command]
pub fn host_get_password(state: State<AppState>, host_id: String) -> Result<String, String> {
    if !state.vault.is_unlocked() {
        return Err("Vault must be unlocked to view password".to_string());
    }
    let host = state
        .db
        .get_host(&host_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Host not found".to_string())?;

    if let Some(cred_id) = &host.credential_id {
        let cred = state
            .db
            .get_credential(cred_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "Credential record not found".to_string())?;

        let bytes = state.vault.decrypt(&cred.ciphertext, &cred.nonce)?;
        String::from_utf8(bytes).map_err(|e| format!("Invalid utf-8 password: {e}"))
    } else {
        Ok(String::new())
    }
}

/// Returns the decrypted secret for a Keychain item (used to view saved password identity).
#[tauri::command]
pub fn credential_get_secret(state: State<AppState>, id: String) -> Result<String, String> {
    if !state.vault.is_unlocked() {
        return Err("Vault must be unlocked to view credentials".to_string());
    }
    let cred = state
        .db
        .get_credential(&id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Credential record not found".to_string())?;

    let bytes = state.vault.decrypt(&cred.ciphertext, &cred.nonce)?;
    String::from_utf8(bytes).map_err(|e| format!("Invalid utf-8 secret: {e}"))
}

/// Answers (or cancels, with `responses = None`) a keyboard-interactive
/// password/OTP prompt raised by an in-flight SSH, SFTP or tunnel connection.
#[tauri::command]
pub fn ssh_auth_prompt_respond(request_id: String, responses: Option<Vec<String>>) -> Result<(), String> {
    crate::ssh::answer_auth_prompt(&request_id, responses)
}

// ================= SFTP COMMANDS =================

#[tauri::command]
pub async fn sftp_connect(
    app: AppHandle,
    state: State<'_, AppState>,
    host_id: String,
    session_id: String,
) -> Result<String, String> {
    let host = state
        .db
        .get_host(&host_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Host not found".to_string())?;

    let auth = resolve_host_auth(&state, &host)?;

    state
        .sftp
        .connect(
            app,
            state.db.clone(),
            session_id,
            host_id,
            host.address,
            host.port,
            host.username,
            auth,
        )
        .await
}

#[tauri::command]
pub async fn sftp_list(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
) -> Result<Vec<FileEntry>, String> {
    state.sftp.list(&session_id, &path).await
}

#[tauri::command]
pub async fn sftp_mkdir(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
) -> Result<(), String> {
    state.sftp.mkdir(&session_id, &path).await
}

#[tauri::command]
pub async fn sftp_delete(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
    is_dir: bool,
) -> Result<(), String> {
    state.sftp.delete(&session_id, &path, is_dir).await
}

#[tauri::command]
pub async fn sftp_rename(
    state: State<'_, AppState>,
    session_id: String,
    old_path: String,
    new_path: String,
) -> Result<(), String> {
    state.sftp.rename(&session_id, &old_path, &new_path).await
}

/// Byte-level progress for a single file transfer, emitted as
/// `sftp-transfer-progress` so the frontend can render a percentage bar.
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct TransferProgressEvent {
    session_id: String,
    path: String,
    bytes_done: u64,
    bytes_total: u64,
}

#[tauri::command]
pub async fn sftp_upload(
    state: State<'_, AppState>,
    app: AppHandle,
    session_id: String,
    local_path: String,
    remote_path: String,
) -> Result<(), String> {
    state
        .sftp
        .upload_file(&session_id, &local_path, &remote_path, &|done, total| {
            let _ = app.emit(
                "sftp-transfer-progress",
                TransferProgressEvent {
                    session_id: session_id.clone(),
                    path: local_path.clone(),
                    bytes_done: done,
                    bytes_total: total,
                },
            );
        })
        .await
}

#[tauri::command]
pub async fn sftp_download(
    state: State<'_, AppState>,
    app: AppHandle,
    session_id: String,
    remote_path: String,
    local_path: String,
) -> Result<(), String> {
    state
        .sftp
        .download_file(&session_id, &remote_path, &local_path, &|done, total| {
            let _ = app.emit(
                "sftp-transfer-progress",
                TransferProgressEvent {
                    session_id: session_id.clone(),
                    path: remote_path.clone(),
                    bytes_done: done,
                    bytes_total: total,
                },
            );
        })
        .await
}

#[tauri::command]
pub async fn sftp_transfer_remote(
    state: State<'_, AppState>,
    app: AppHandle,
    src_session_id: String,
    src_path: String,
    dst_session_id: String,
    dst_path: String,
) -> Result<(), String> {
    state
        .sftp
        .transfer_remote_to_remote(
            &src_session_id,
            &src_path,
            &dst_session_id,
            &dst_path,
            &|done, total| {
                let _ = app.emit(
                    "sftp-transfer-progress",
                    TransferProgressEvent {
                        session_id: src_session_id.clone(),
                        path: src_path.clone(),
                        bytes_done: done,
                        bytes_total: total,
                    },
                );
            },
        )
        .await
}

#[tauri::command]
pub async fn sftp_disconnect(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    state.sftp.disconnect(&session_id).await
}

#[tauri::command]
pub async fn sftp_read_file(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
) -> Result<String, String> {
    state.sftp.read_text_file(&session_id, &path).await
}

#[tauri::command]
pub async fn sftp_write_file(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
    content: String,
) -> Result<(), String> {
    state.sftp.write_text_file(&session_id, &path, &content).await
}

/// Stats a batch of remote paths (missing entries -> null) so the frontend can
/// detect name collisions before starting a transfer.
#[tauri::command]
pub async fn sftp_stat_many(
    state: State<'_, AppState>,
    session_id: String,
    paths: Vec<String>,
) -> Result<Vec<Option<FileEntry>>, String> {
    state.sftp.stat_many(&session_id, &paths).await
}

/// Stats a batch of local paths (missing entries -> null), the download-side
/// counterpart of `sftp_stat_many`.
#[tauri::command]
pub async fn local_stat_many(paths: Vec<String>) -> Result<Vec<Option<FileEntry>>, String> {
    run_blocking(move || sftp::stat_local_paths(&paths)).await
}

// Local filesystem helpers.
// These can block on slow disks (network mounts, huge directories), so they
// run on the blocking pool instead of the main thread to keep the UI alive.
async fn run_blocking<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    match tauri::async_runtime::spawn_blocking(f).await {
        Ok(result) => result,
        Err(e) => Err(format!("Background task failed: {e}")),
    }
}

#[tauri::command]
pub fn local_home_dir() -> String {
    sftp::get_user_home()
}

#[tauri::command]
pub fn local_drives() -> Vec<String> {
    sftp::list_local_drives()
}

/// Installed monospaced font families. Reads every font file's header, so it
/// runs on the blocking pool.
#[tauri::command]
pub async fn list_monospace_fonts() -> Result<Vec<String>, String> {
    run_blocking(|| Ok(crate::fonts::monospace_families())).await
}

#[tauri::command]
pub async fn local_list(path: Option<String>) -> Result<Vec<FileEntry>, String> {
    let p = match path {
        Some(s) if !s.trim().is_empty() => Path::new(&s).to_path_buf(),
        _ => Path::new(&sftp::get_user_home()).to_path_buf(),
    };
    run_blocking(move || sftp::list_local_directory(&p)).await
}

#[tauri::command]
pub async fn local_read_file(path: String) -> Result<String, String> {
    run_blocking(move || sftp::read_local_text_file(Path::new(&path))).await
}

#[tauri::command]
pub async fn local_write_file(path: String, content: String) -> Result<(), String> {
    run_blocking(move || sftp::write_local_text_file(Path::new(&path), &content)).await
}

#[tauri::command]
pub async fn local_mkdir(path: String) -> Result<(), String> {
    run_blocking(move || {
        std::fs::create_dir_all(&path).map_err(|e| format!("Failed to create local directory: {e}"))
    })
    .await
}

#[tauri::command]
pub async fn local_delete(path: String, is_dir: bool) -> Result<(), String> {
    run_blocking(move || {
        if is_dir {
            std::fs::remove_dir_all(&path).map_err(|e| format!("Failed to delete local folder: {e}"))
        } else {
            std::fs::remove_file(&path).map_err(|e| format!("Failed to delete local file: {e}"))
        }
    })
    .await
}

// ================= TUNNEL COMMANDS =================

#[tauri::command]
pub fn tunnel_rule_list(state: State<AppState>) -> Result<Vec<PortForwardRule>, String> {
    state.db.list_port_forwards().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn tunnel_rule_save(
    state: State<AppState>,
    input: PortForwardInput,
    rule_id: Option<String>,
) -> Result<PortForwardRule, String> {
    let now = Utc::now().to_rfc3339();
    let id = rule_id.unwrap_or_else(|| Uuid::new_v4().to_string());

    let existing = state.db.get_port_forward(&id).map_err(|e| e.to_string())?;
    let created_at = existing.map(|r| r.created_at).unwrap_or(now);

    let rule = PortForwardRule {
        id,
        host_id: input.host_id,
        label: input.label,
        forward_type: input.forward_type,
        local_address: input.local_address,
        local_port: input.local_port,
        remote_address: input.remote_address,
        remote_port: input.remote_port,
        created_at,
    };

    state.db.save_port_forward(&rule).map_err(|e| e.to_string())?;
    Ok(rule)
}

#[tauri::command]
pub fn tunnel_rule_delete(state: State<AppState>, id: String) -> Result<(), String> {
    state.db.delete_port_forward(&id).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn tunnel_start(
    app: AppHandle,
    state: State<'_, AppState>,
    rule_id: String,
) -> Result<(), String> {
    let rule = state
        .db
        .get_port_forward(&rule_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Port forwarding rule not found".to_string())?;

    let host = state
        .db
        .get_host(&rule.host_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Target host not found".to_string())?;

    let auth = resolve_host_auth(&state, &host)?;

    match ForwardType::from_str(&rule.forward_type) {
        ForwardType::Dynamic => {
            state
                .tunnel
                .start_dynamic_forward(
                    app,
                    state.db.clone(),
                    rule_id,
                    host.address,
                    host.port,
                    host.username,
                    auth,
                    rule.local_address,
                    rule.local_port,
                )
                .await
        }
        ForwardType::Local => {
            state
                .tunnel
                .start_local_forward(
                    app,
                    state.db.clone(),
                    rule_id,
                    host.address,
                    host.port,
                    host.username,
                    auth,
                    rule.local_address,
                    rule.local_port,
                    rule.remote_address,
                    rule.remote_port,
                )
                .await
        }
        // For -R rules, remote_* is the listener bound on the SSH server and
        // local_* is the destination dialed from this machine.
        ForwardType::Remote => {
            state
                .tunnel
                .start_remote_forward(
                    app,
                    state.db.clone(),
                    rule_id,
                    host.address,
                    host.port,
                    host.username,
                    auth,
                    rule.remote_address,
                    rule.remote_port,
                    rule.local_address,
                    rule.local_port,
                )
                .await
        }
    }
}

#[tauri::command]
pub async fn tunnel_stop(
    state: State<'_, AppState>,
    rule_id: String,
) -> Result<(), String> {
    state.tunnel.stop(&rule_id).await
}

#[tauri::command]
pub async fn tunnel_active_list(
    state: State<'_, AppState>,
) -> Result<Vec<String>, String> {
    Ok(state.tunnel.list_active().await)
}

// ================= SNIPPET COMMANDS =================

#[tauri::command]
pub fn snippet_list(state: State<AppState>) -> Result<Vec<Snippet>, String> {
    state.db.list_snippets().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn snippet_save(
    state: State<AppState>,
    input: SnippetInput,
    snippet_id: Option<String>,
) -> Result<Snippet, String> {
    let now = Utc::now().to_rfc3339();
    let id = snippet_id.unwrap_or_else(|| Uuid::new_v4().to_string());

    let existing = state.db.list_snippets()
        .map_err(|e| e.to_string())?
        .into_iter()
        .find(|s| s.id == id);
    let created_at = existing.map(|s| s.created_at).unwrap_or(now.clone());

    let snippet = Snippet {
        id,
        title: input.title,
        command: input.command,
        tags: input.tags,
        created_at,
        updated_at: now,
    };

    state.db.save_snippet(&snippet).map_err(|e| e.to_string())?;
    Ok(snippet)
}

#[tauri::command]
pub fn snippet_delete(state: State<AppState>, id: String) -> Result<(), String> {
    state.db.delete_snippet(&id).map_err(|e| e.to_string())
}

// ================= WORKSPACE PRESET COMMANDS =================


#[tauri::command]
pub fn workspace_preset_list(state: State<AppState>) -> Result<Vec<WorkspacePreset>, String> {
    state.db.list_workspace_presets().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn workspace_preset_save(
    state: State<AppState>,
    input: WorkspacePresetInput,
    preset_id: Option<String>,
) -> Result<WorkspacePreset, String> {
    if !WorkspacePreset::is_known_layout(&input.layout) {
        return Err(format!("Unknown workspace layout: {}", input.layout));
    }

    let now = Utc::now().to_rfc3339();
    let id = preset_id.unwrap_or_else(|| format!("preset-{}", Uuid::new_v4()));

    let existing = state.db.get_workspace_preset(&id).map_err(|e| e.to_string())?;
    let created_at = existing.map(|p| p.created_at).unwrap_or(now.clone());

    let preset = WorkspacePreset {
        id,
        name: input.name,
        description: input.description,
        layout: input.layout,
        nodes: input.nodes,
        broadcast_on_launch: input.broadcast_on_launch.unwrap_or(false),
        created_at,
        updated_at: now,
    };

    state.db.save_workspace_preset(&preset).map_err(|e| e.to_string())?;
    Ok(preset)
}

#[tauri::command]
pub fn workspace_preset_delete(state: State<AppState>, id: String) -> Result<(), String> {
    state.db.delete_workspace_preset(&id).map_err(|e| e.to_string())
}

// ================= PING / LATENCY COMMANDS =================

#[derive(Serialize, Clone)]
pub struct PingResult {
    pub host_id: String,
    pub latency_ms: Option<u32>,
    pub online: bool,
}

async fn tcp_ping_one(address: String, port: u16) -> Option<u32> {
    let start = std::time::Instant::now();
    let addr = format!("{address}:{port}");
    let connect_fut = tokio::net::TcpStream::connect(&addr);

    match tokio::time::timeout(std::time::Duration::from_millis(2500), connect_fut).await {
        Ok(Ok(_stream)) => Some(start.elapsed().as_millis() as u32),
        _ => None,
    }
}

#[tauri::command]
pub async fn ping_host(address: String, port: u16) -> Result<Option<u32>, String> {
    Ok(tcp_ping_one(address, port).await)
}

#[tauri::command]
pub async fn ping_hosts(
    state: State<'_, AppState>,
) -> Result<Vec<PingResult>, String> {
    let hosts = state.db.list_hosts().map_err(|e| e.to_string())?;

    // Throttled concurrency pool: at most 8 simultaneous TCP connects
    // to prevent router congestion, socket exhaustion, or triggering firewall rate limits.
    let semaphore = Arc::new(tokio::sync::Semaphore::new(8));
    let mut handles = Vec::new();

    for host in hosts {
        let host_id = host.id.clone();
        let address = host.address.clone();
        let port = host.port;
        let sem = semaphore.clone();

        handles.push(tokio::spawn(async move {
            let _permit = sem.acquire().await;
            let latency_ms = tcp_ping_one(address, port).await;
            PingResult {
                host_id,
                online: latency_ms.is_some(),
                latency_ms,
            }
        }));
    }

    let mut results = Vec::new();
    for handle in handles {
        if let Ok(result) = handle.await {
            results.push(result);
        }
    }

    Ok(results)
}

// ================= KNOWN HOSTS / KEY FINGERPRINT COMMANDS =================

#[tauri::command]
pub fn known_host_list(state: State<AppState>) -> Result<Vec<KnownHost>, String> {
    state.db.list_known_hosts().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn known_host_delete(
    state: State<AppState>,
    address: String,
    port: u16,
) -> Result<(), String> {
    state.db.delete_known_host(&address, port).map_err(|e| e.to_string())
}

/// Trusts a server's new host key after the user confirmed the "host key
/// changed" dialog. Only replaces the entry while it still holds
/// `old_fingerprint`, the key the dialog showed, so a stale dialog can never
/// overwrite a newer decision. The next connection is verified against
/// `new_fingerprint` as usual.
#[tauri::command]
pub fn known_host_trust_new_key(
    state: State<AppState>,
    address: String,
    port: u16,
    old_fingerprint: String,
    new_key_type: String,
    new_fingerprint: String,
) -> Result<(), String> {
    let now = chrono::Utc::now().to_rfc3339();
    let replaced = state
        .db
        .replace_known_host_key(&address, port, &old_fingerprint, &new_key_type, &new_fingerprint, &now)
        .map_err(|e| e.to_string())?;
    if replaced {
        Ok(())
    } else {
        Err("The trusted key for this host changed in the meantime. Connect again to review it.".to_string())
    }
}

// ================= HOST IMPORT =================

fn plan_host_import(
    state: &AppState,
    text: &str,
    options: &crate::hostimport::ImportOptions,
) -> Result<(crate::hostimport::ImportPreview, crate::hostimport::ImportPlan), String> {
    let hosts = state.db.list_hosts().map_err(|e| e.to_string())?;
    let folders = state.db.list_folders().map_err(|e| e.to_string())?;
    let keychain = state.db.list_keychain_items().map_err(|e| e.to_string())?;
    let existing = crate::hostimport::Existing { hosts: &hosts, folders: &folders, keychain: &keychain };
    crate::hostimport::plan_import(text, options, &existing, &Utc::now().to_rfc3339())
}

/// Parses a CSV or plain host list and shows what importing it would do,
/// row by row. Writes nothing.
#[tauri::command]
pub fn host_import_preview(
    state: State<AppState>,
    text: String,
    options: crate::hostimport::ImportOptions,
) -> Result<crate::hostimport::ImportPreview, String> {
    plan_host_import(&state, &text, &options).map(|(preview, _)| preview)
}

/// Reads the user's OpenSSH client config (`~/.ssh/config`) for the import
/// dialog. Returns `None` when there is no such file.
#[tauri::command]
pub async fn host_import_read_ssh_config() -> Result<Option<String>, String> {
    let Some(home) = dirs::home_dir() else {
        return Err("Could not find the home directory".to_string());
    };
    let path = home.join(".ssh").join("config");
    if !path.is_file() {
        return Ok(None);
    }
    run_blocking(move || sftp::read_local_text_file(&path)).await.map(Some)
}

/// Imports the hosts of a CSV or plain host list. The text is planned again
/// here rather than taken from the preview, and all groups and hosts are
/// written in one transaction. No secrets are imported, so the vault does
/// not need to be unlocked.
#[tauri::command]
pub fn host_import_commit(
    state: State<AppState>,
    text: String,
    options: crate::hostimport::ImportOptions,
) -> Result<crate::hostimport::ImportResult, String> {
    let (preview, plan) = plan_host_import(&state, &text, &options)?;
    state
        .db
        .import_hosts(&plan.folders, &plan.hosts)
        .map_err(|e| format!("Import failed, nothing was saved: {e}"))?;
    Ok(preview.result())
}

// ================= BACKUP & RESTORE COMMANDS =================

/// Export a backup bundle. When `passphrase` is provided the entire bundle
/// (hosts, snippets, tunnels, folders, encrypted credentials) is wrapped in
/// an outer AES-256-GCM envelope so even the server addresses are at rest —
/// the returned string is then an `EncryptedBackupEnvelope` JSON rather than
/// a plain `BackupBundle`.
#[tauri::command]
pub fn backup_export(state: State<AppState>, passphrase: Option<String>) -> Result<String, String> {
    let bundle = state.db.export_backup_bundle("0.1.0").map_err(|e| e.to_string())?;
    let bundle_json = serde_json::to_string_pretty(&bundle)
        .map_err(|e| format!("Failed to serialize backup bundle: {e}"))?;

    match passphrase {
        Some(ref pw) if !pw.trim().is_empty() => {
            let (ciphertext, salt, nonce) =
                VaultManager::encrypt_with_passphrase(bundle_json.as_bytes(), pw.trim())
                    .map_err(|e| format!("Backup encryption failed: {e}"))?;

            let envelope = EncryptedBackupEnvelope {
                format_version: 2,
                encrypted: true,
                app_version: bundle.app_version,
                exported_at: bundle.exported_at,
                kdf: "argon2id".to_string(),
                salt,
                nonce,
                ciphertext,
            };

            serde_json::to_string_pretty(&envelope)
                .map_err(|e| format!("Failed to serialize encrypted envelope: {e}"))
        }
        _ => Ok(bundle_json),
    }
}

#[tauri::command]
pub fn backup_import(
    state: State<AppState>,
    backup_json: String,
    replace_all: bool,
    passphrase: Option<String>,
) -> Result<ImportSummary, String> {
    let bundle = decode_backup_bundle(&backup_json, passphrase.as_deref())?;
    apply_backup_bundle(&state, &bundle, replace_all)
}

/// Parse a backup file (plain v1 bundle or passphrase-encrypted v2 envelope).
fn decode_backup_bundle(backup_json: &str, passphrase: Option<&str>) -> Result<BackupBundle, String> {
    // First, probe whether this is an encrypted envelope or a plain bundle.
    let probe: serde_json::Value = serde_json::from_str(backup_json)
        .map_err(|e| format!("Invalid backup file: {e}"))?;

    let bundle: BackupBundle = if probe.get("encrypted").and_then(|v| v.as_bool()).unwrap_or(false) {
        // Format version 2: decrypt the outer envelope first.
        let envelope: EncryptedBackupEnvelope = serde_json::from_value(probe)
            .map_err(|e| format!("Invalid encrypted backup format: {e}"))?;

        if envelope.format_version != 2 {
            return Err(format!("Unsupported encrypted backup version: {}", envelope.format_version));
        }

        let pw = passphrase.unwrap_or("").trim().to_string();
        if pw.is_empty() {
            return Err("This backup is encrypted. Please enter the backup passphrase to restore it.".to_string());
        }

        let plaintext = VaultManager::decrypt_with_passphrase(
            &envelope.ciphertext,
            &pw,
            &envelope.salt,
            &envelope.nonce,
        ).map_err(|e| e.to_string())?;

        serde_json::from_slice::<BackupBundle>(&plaintext)
            .map_err(|e| format!("Decrypted backup is malformed: {e}"))?
    } else {
        // Format version 1: plain JSON bundle.
        let b: BackupBundle = serde_json::from_value(probe)
            .map_err(|e| format!("Invalid backup file format: {e}"))?;
        if b.format_version != 1 {
            return Err(format!("Unsupported backup format version: {}", b.format_version));
        }
        b
    };
    Ok(bundle)
}

/// Import an already-decoded bundle: safety snapshot (Replace All), atomic
/// import, then lock the vault if its metadata was replaced.
fn apply_backup_bundle(state: &AppState, bundle: &BackupBundle, replace_all: bool) -> Result<ImportSummary, String> {
    // Replace All wipes the current data, so persist a safety snapshot to disk
    // *before* touching anything. If it can't be written, refuse to import
    // rather than proceed without a way back.
    let safety_snapshot_path = if replace_all {
        Some(write_pre_restore_snapshot(&state.db)?)
    } else {
        None
    };

    // Atomic: on error the database is rolled back to its pre-import state.
    let mut summary = state
        .db
        .import_backup_bundle(bundle, replace_all)
        .map_err(|e| format!("Import failed, no changes were made: {e}"))?;
    summary.safety_snapshot_path = safety_snapshot_path;

    // If vault metadata was replaced, the in-memory key is now stale — lock the vault
    // so the user must re-authenticate with the restored master password.
    if summary.vault_meta_restored && replace_all {
        state.vault.lock();
    }

    Ok(summary)
}

/// How many `pre-restore-*.json` snapshots to keep; older ones are pruned.
const PRE_RESTORE_SNAPSHOTS_KEPT: usize = 5;

/// Export the current database to a timestamped, verified file under the app
/// config dir and return its path. Timestamped names mean a retried or second
/// Replace All never overwrites the snapshot of the original data.
fn write_pre_restore_snapshot(db: &Database) -> Result<String, String> {
    let snapshot = db
        .export_backup_bundle(env!("CARGO_PKG_VERSION"))
        .map_err(|e| format!("Could not snapshot current data before import: {e}"))?;
    let json = serde_json::to_string_pretty(&snapshot)
        .map_err(|e| format!("Could not serialize safety snapshot: {e}"))?;

    let dir = dirs::config_dir()
        .unwrap_or_else(|| std::path::PathBuf::from("."))
        .join("termimus")
        .join("restore-snapshots");
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Could not create snapshot directory {}: {e}", dir.display()))?;

    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S%.3f");
    let path = dir.join(format!("pre-restore-{stamp}.json"));
    std::fs::write(&path, &json)
        .map_err(|e| format!("Could not write safety snapshot to {}: {e}", path.display()))?;

    // Verify the snapshot reads back as a valid bundle before we rely on it.
    std::fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str::<BackupBundle>(&s).ok())
        .ok_or_else(|| format!("Safety snapshot at {} failed verification", path.display()))?;

    // Prune old snapshots (names sort chronologically).
    if let Ok(entries) = std::fs::read_dir(&dir) {
        let mut snaps: Vec<_> = entries
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("pre-restore-") && n.ends_with(".json"))
            })
            .collect();
        snaps.sort();
        let excess = snaps.len().saturating_sub(PRE_RESTORE_SNAPSHOTS_KEPT);
        for old in &snaps[..excess] {
            let _ = std::fs::remove_file(old);
        }
    }

    Ok(path.to_string_lossy().to_string())
}

// ── Self-Hosted Sync Relay (native HTTP client, bypasses WebView CORS/mixed-content) ─────
//
// All sync network I/O runs through `reqwest` in the Rust backend instead of the
// webview's `fetch()`. WebKitGTK (Linux) blocks POST requests with a body from a
// secure `tauri://` origin to a plaintext `http://` server as "active mixed
// content" (surfacing as `TypeError: Load failed` in the frontend), even though
// GET requests are tolerated. Routing through Rust sidesteps browser-engine CORS
// and mixed-content rules entirely — the request is a plain OS-level socket.

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncTestResult {
    pub ok: bool,
    pub server_version: Option<String>,
    pub revision: Option<i64>,
    pub error: Option<String>,
}

#[derive(Debug, Deserialize)]
struct HealthResponse {
    version: Option<String>,
}

#[derive(Debug, Deserialize)]
struct SyncStatusResponse {
    latest_version: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct ErrorResponse {
    error: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ConnectedDevice {
    pub id: String,
    pub name: String,
    pub last_sync_at: String,
    pub created_at: String,
}

#[derive(Debug, Deserialize)]
struct DevicesResponse {
    #[serde(default)]
    devices: Vec<ConnectedDevice>,
}

#[derive(Debug, Serialize)]
struct PushBundleRequest<'a> {
    device_id: &'a str,
    device_name: &'a str,
    encrypted_blob: String,
}

#[derive(Debug, Deserialize)]
struct PushBundleResponse {
    version: u64,
}

#[derive(Debug, Deserialize)]
struct GetBundleResponse {
    encrypted_blob: Option<String>,
}

fn sync_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| format!("Failed to initialize HTTP client: {e}"))
}

fn apply_auth_header(
    builder: reqwest::RequestBuilder,
    auth_token: &Option<String>,
) -> reqwest::RequestBuilder {
    match auth_token {
        Some(t) if !t.trim().is_empty() => builder.bearer_auth(t.trim()),
        _ => builder,
    }
}

/// Mirrors the frontend's `testConnection()`: GET /health then GET /api/v1/sync/status.
#[tauri::command]
pub async fn sync_test_connection(
    server_url: String,
    auth_token: Option<String>,
) -> Result<SyncTestResult, String> {
    let base = server_url.trim_end_matches('/');
    let client = sync_http_client()?;

    let health_res = match client.get(format!("{base}/health")).send().await {
        Ok(r) => r,
        Err(e) => {
            return Ok(SyncTestResult {
                ok: false,
                server_version: None,
                revision: None,
                error: Some(format!("Failed to reach server: {e}")),
            })
        }
    };

    if !health_res.status().is_success() {
        return Ok(SyncTestResult {
            ok: false,
            server_version: None,
            revision: None,
            error: Some(format!("Server returned HTTP {}", health_res.status())),
        });
    }

    let health: HealthResponse = health_res.json().await.unwrap_or(HealthResponse { version: None });

    let status_req = apply_auth_header(client.get(format!("{base}/api/v1/sync/status")), &auth_token);
    let status_res = match status_req.send().await {
        Ok(r) => r,
        Err(e) => {
            return Ok(SyncTestResult {
                ok: false,
                server_version: health.version,
                revision: None,
                error: Some(format!("Failed to reach sync endpoint: {e}")),
            })
        }
    };

    let status_code = status_res.status();
    if !status_code.is_success() {
        let error = if status_code.as_u16() == 401 {
            "Authentication failed: invalid or missing Auth Token (configured via TERMIMUS_AUTH_TOKEN on server)".to_string()
        } else {
            format!("Sync endpoint returned HTTP {status_code}")
        };
        return Ok(SyncTestResult {
            ok: false,
            server_version: health.version,
            revision: None,
            error: Some(error),
        });
    }

    let status: SyncStatusResponse = status_res
        .json()
        .await
        .unwrap_or(SyncStatusResponse { latest_version: None });

    Ok(SyncTestResult {
        ok: true,
        server_version: health.version,
        revision: status.latest_version,
        error: None,
    })
}

/// Exports the local database as an encrypted E2EE envelope and POSTs it to the
/// relay. Returns the new server-side revision number.
#[tauri::command]
pub async fn sync_push(
    state: State<'_, AppState>,
    server_url: String,
    auth_token: Option<String>,
    sync_password: String,
    device_id: String,
    device_name: String,
) -> Result<u64, String> {
    let password = sync_password.trim();
    if password.is_empty() {
        return Err("Sync Passphrase is required. Termimus enforces zero-knowledge E2EE encryption before uploading to the relay.".to_string());
    }

    // See sync_pull: never push a bundle encrypted under a vault key that
    // differs from the server's, or other devices would merge it and lose
    // working credentials.
    guard_sync_push_vault(&state.db)?;

    let encrypted_blob = backup_export(state, Some(password.to_string()))?;

    let base = server_url.trim_end_matches('/');
    let client = sync_http_client()?;

    let req = apply_auth_header(
        client.post(format!("{base}/api/v1/sync/bundle")).json(&PushBundleRequest {
            device_id: &device_id,
            device_name: &device_name,
            encrypted_blob,
        }),
        &auth_token,
    );

    let res = req
        .send()
        .await
        .map_err(|e| format!("Failed to reach sync server: {e}"))?;

    let status = res.status();
    if !status.is_success() {
        if status.as_u16() == 401 {
            return Err("Authentication failed: invalid or missing Auth Token (configured via TERMIMUS_AUTH_TOKEN on server)".to_string());
        }
        let err_body: ErrorResponse = res.json().await.unwrap_or(ErrorResponse { error: None });
        return Err(err_body.error.unwrap_or_else(|| format!("Server returned HTTP {status}")));
    }

    let body: PushBundleResponse = res
        .json()
        .await
        .map_err(|e| format!("Invalid response from server: {e}"))?;

    Ok(body.version)
}

/// Fetches the latest encrypted bundle from the relay, decrypts it, and merges
/// it into the local database (preserving locally-recorded TOFU known hosts).
#[tauri::command]
pub async fn sync_pull(
    state: State<'_, AppState>,
    server_url: String,
    auth_token: Option<String>,
    sync_password: String,
    replace_all: Option<bool>,
) -> Result<ImportSummary, String> {
    let base = server_url.trim_end_matches('/');
    let client = sync_http_client()?;

    let req = apply_auth_header(client.get(format!("{base}/api/v1/sync/bundle")), &auth_token);
    let res = req
        .send()
        .await
        .map_err(|e| format!("Failed to reach sync server: {e}"))?;

    let status = res.status();
    if !status.is_success() {
        if status.as_u16() == 401 {
            return Err("Authentication failed: invalid or missing Auth Token (configured via TERMIMUS_AUTH_TOKEN on server)".to_string());
        }
        let err_body: ErrorResponse = res.json().await.unwrap_or(ErrorResponse { error: None });
        return Err(err_body.error.unwrap_or_else(|| format!("Server returned HTTP {status}")));
    }

    let body: GetBundleResponse = res
        .json()
        .await
        .map_err(|e| format!("Invalid response from server: {e}"))?;

    let encrypted_blob = body
        .encrypted_blob
        .ok_or_else(|| "No sync data found on server".to_string())?;

    let password = sync_password.trim();
    if password.is_empty() {
        return Err("Sync Passphrase is required to decrypt the incoming sync bundle.".to_string());
    }

    let replace_all = replace_all.unwrap_or(false);
    let bundle = decode_backup_bundle(&encrypted_blob, Some(password))?;

    // A merge only makes sense between devices sharing one vault key. If the
    // server's bundle was encrypted under a different vault (e.g. the master
    // password was changed on another device, which re-salts and re-encrypts
    // every credential), merging would overwrite working local credentials
    // with ones this device can't decrypt. Refuse, and block pushes until the
    // user resolves it, so this device can't push its stale vault either.
    guard_sync_pull_vault(&state.db, &bundle, replace_all)?;

    let summary = apply_backup_bundle(&state, &bundle, replace_all)?;
    // Either the vaults match (merge) or we just adopted the server's vault
    // (Replace All): this device is consistent with the server again.
    state.db.set_sync_vault_mismatch(false).map_err(|e| e.to_string())?;
    Ok(summary)
}

/// Refuse a merge pull whose bundle was encrypted under a different vault
/// key, and persist the mismatch so pushes are blocked too (see sync_pull).
fn guard_sync_pull_vault(db: &Database, bundle: &BackupBundle, replace_all: bool) -> Result<(), String> {
    // A bundle with no vault metadata and no credentials (pushed by a device
    // that never set up its vault) carries nothing key-dependent: merge it.
    let bundle_has_vault_data = bundle.vault_salt.is_some() || !bundle.credentials.is_empty();
    if !replace_all
        && bundle_has_vault_data
        && db.vault_initialized().map_err(|e| e.to_string())?
        && !db.bundle_vault_matches(bundle).map_err(|e| e.to_string())?
    {
        db.set_sync_vault_mismatch(true).map_err(|e| e.to_string())?;
        return Err(format!("{SYNC_VAULT_MISMATCH_ERROR} {SYNC_VAULT_MISMATCH_HELP}"));
    }
    Ok(())
}

/// Refuse to push while this device's vault is known to differ from the
/// server's, so a stale vault can't overwrite the relay.
fn guard_sync_push_vault(db: &Database) -> Result<(), String> {
    if db.sync_vault_mismatch().map_err(|e| e.to_string())? {
        return Err(format!("{SYNC_VAULT_MISMATCH_ERROR} {SYNC_VAULT_MISMATCH_HELP}"));
    }
    Ok(())
}

/// Prefix the frontend matches on to offer the "replace local data with the
/// server copy" recovery action.
const SYNC_VAULT_MISMATCH_ERROR: &str = "VAULT_MISMATCH:";
const SYNC_VAULT_MISMATCH_HELP: &str = "The sync server's data is encrypted with a different vault key \
(the master password was likely changed on another device). Sync is paused to protect your credentials. \
Replace this device's data with the server copy and unlock with that vault's master password to resume.";

// ── Sync secrets ────────────────────────────────────────────────────────────
// The relay auth token and the E2EE sync passphrase live in the OS keyring,
// never in webview localStorage (which is plaintext on disk).
const KEYRING_SYNC_USER: &str = "sync-secrets";

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncSecrets {
    pub auth_token: String,
    pub sync_password: String,
}

/// Store the sync secrets in the OS keyring. Empty secrets delete the entry.
#[tauri::command]
pub fn sync_secrets_save(auth_token: String, sync_password: String) -> Result<(), String> {
    let entry = KeyringEntry::new(KEYRING_SERVICE, KEYRING_SYNC_USER)
        .map_err(|e| format!("Keyring init failed: {e}"))?;
    if auth_token.is_empty() && sync_password.is_empty() {
        return match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(format!("Failed to clear sync secrets from OS keyring: {e}")),
        };
    }
    let json = serde_json::to_string(&SyncSecrets { auth_token, sync_password })
        .map_err(|e| e.to_string())?;
    entry
        .set_password(&json)
        .map_err(|e| format!("Failed to save sync secrets to OS keyring: {e}"))
}

/// Load the sync secrets from the OS keyring (`None` if nothing is stored).
#[tauri::command]
pub fn sync_secrets_load() -> Result<Option<SyncSecrets>, String> {
    let entry = KeyringEntry::new(KEYRING_SERVICE, KEYRING_SYNC_USER)
        .map_err(|e| format!("Keyring init failed: {e}"))?;
    match entry.get_password() {
        Ok(json) => serde_json::from_str(&json)
            .map(Some)
            .map_err(|_| "Sync secrets in OS keyring are corrupted".to_string()),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("Keyring read failed: {e}")),
    }
}

/// Lists devices that have pushed revisions to the relay.
#[tauri::command]
pub async fn sync_get_devices(
    server_url: String,
    auth_token: Option<String>,
) -> Result<Vec<ConnectedDevice>, String> {
    let base = server_url.trim_end_matches('/');
    let client = sync_http_client()?;

    let req = apply_auth_header(client.get(format!("{base}/api/v1/sync/devices")), &auth_token);
    let res = match req.send().await {
        Ok(r) => r,
        Err(_) => return Ok(Vec::new()),
    };

    if !res.status().is_success() {
        return Ok(Vec::new());
    }

    let body: DevicesResponse = res.json().await.unwrap_or(DevicesResponse { devices: Vec::new() });
    Ok(body.devices)
}

// ================= AI COPILOT & BYOK COMMANDS =================

#[derive(Debug, Clone, Deserialize)]
pub struct TerminalAiRequest {
    /// Unique per request: names the stream event (`ai-stream-{request_id}`)
    /// and is the handle for `ai_cancel`.
    pub request_id: String,
    pub session_id: String,
    pub prompt: String,
    pub buffer_context: Option<String>,
    pub host_label: Option<String>,
    /// Detected via `ai_detect_environment`; preferred over the fallbacks below.
    pub environment: Option<crate::ai::TerminalEnvironment>,
    /// Fallback OS hint (host `os_icon`) when detection is unavailable.
    pub os_type: Option<String>,
    /// Fallback username (host config) when detection is unavailable.
    pub username: Option<String>,
    /// Earlier Copilot exchange this request follows up on (one turn only).
    #[serde(default)]
    pub previous: Option<AiPreviousTurn>,
}

/// One earlier question/answer pair, replayed as conversation context for a
/// follow-up. Only the prompt and answer travel — never the earlier terminal
/// buffer — so a follow-up doesn't silently resend old terminal output.
#[derive(Debug, Clone, Deserialize)]
pub struct AiPreviousTurn {
    pub prompt: String,
    pub answer: String,
}

/// Upper bound (in chars) for a replayed earlier answer, to keep follow-ups cheap.
const AI_PREVIOUS_ANSWER_MAX_CHARS: usize = 8_000;

/// Builds the chat messages: system prompt, the optional earlier exchange
/// (user + assistant), then the new user message.
fn ai_messages(
    system_prompt: String,
    previous: Option<&AiPreviousTurn>,
    user_content: String,
) -> Vec<crate::ai::ChatMessage> {
    use crate::ai::ChatMessage;
    let mut messages = vec![ChatMessage { role: "system".to_string(), content: system_prompt }];
    if let Some(prev) = previous.filter(|p| !p.answer.trim().is_empty()) {
        let question = if prev.prompt.trim().is_empty() {
            "Please diagnose the terminal issue.".to_string()
        } else {
            prev.prompt.trim().to_string()
        };
        let answer: String = prev.answer.trim().chars().take(AI_PREVIOUS_ANSWER_MAX_CHARS).collect();
        messages.push(ChatMessage { role: "user".to_string(), content: question });
        messages.push(ChatMessage { role: "assistant".to_string(), content: answer });
    }
    messages.push(ChatMessage { role: "user".to_string(), content: user_content });
    messages
}

impl TerminalAiRequest {
    fn prompt_target(&self) -> crate::ai::PromptTarget<'_> {
        crate::ai::PromptTarget {
            host_label: self.host_label.as_deref(),
            environment: self.environment.as_ref(),
            os_fallback: self.os_type.as_deref(),
            user_fallback: self.username.as_deref(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct AiProviderSummary {
    pub id: String,
    pub name: String,
    pub provider_type: String,
    pub base_url: String,
    pub model_name: String,
    pub has_api_key: bool,
    pub is_active: bool,
    pub created_at: String,
    pub updated_at: String,
}

#[tauri::command]
pub fn ai_provider_list(state: State<AppState>) -> Result<Vec<AiProviderSummary>, String> {
    let providers = state.db.list_ai_providers().map_err(|e| e.to_string())?;
    let summaries = providers
        .into_iter()
        .map(|p| AiProviderSummary {
            id: p.id,
            name: p.name,
            provider_type: p.provider_type,
            base_url: p.base_url,
            model_name: p.model_name,
            has_api_key: p.credential_id.is_some(),
            is_active: p.is_active,
            created_at: p.created_at,
            updated_at: p.updated_at,
        })
        .collect();
    Ok(summaries)
}

#[tauri::command]
pub fn ai_provider_get_active(state: State<AppState>) -> Result<Option<AiProviderSummary>, String> {
    let active = state.db.get_active_ai_provider().map_err(|e| e.to_string())?;
    Ok(active.map(|p| AiProviderSummary {
        id: p.id,
        name: p.name,
        provider_type: p.provider_type,
        base_url: p.base_url,
        model_name: p.model_name,
        has_api_key: p.credential_id.is_some(),
        is_active: p.is_active,
        created_at: p.created_at,
        updated_at: p.updated_at,
    }))
}

#[tauri::command]
pub fn ai_provider_save(
    state: State<AppState>,
    id: Option<String>,
    input: AiProviderInput,
) -> Result<AiProviderSummary, String> {
    let now = Utc::now().to_rfc3339();
    let provider_id = id.unwrap_or_else(|| format!("ai-{}", Uuid::new_v4()));

    let existing = state.db.get_ai_provider(&provider_id).map_err(|e| e.to_string())?;
    let created_at = existing.as_ref().map(|p| p.created_at.clone()).unwrap_or_else(|| now.clone());
    let mut credential_id = existing.as_ref().and_then(|p| p.credential_id.clone());

    // Handle API key storage in Vault
    if let Some(ref key) = input.api_key {
        let trimmed_key = key.trim();
        if !trimmed_key.is_empty() {
            if !state.vault.is_unlocked() {
                return Err("Vault is locked. Unlock the vault to save the API key.".to_string());
            }

            let (ciphertext, nonce) = state.vault.encrypt(trimmed_key.as_bytes())?;
            let cred_id = credential_id.unwrap_or_else(|| format!("cred-ai-{}", Uuid::new_v4()));
            let cred = Credential {
                id: cred_id.clone(),
                kind: "ai_api_key".to_string(),
                ciphertext,
                nonce,
                passphrase_ciphertext: None,
                passphrase_nonce: None,
                name: format!("AI Key: {}", input.name),
                key_type: "API_KEY".to_string(),
                public_key: String::new(),
                fingerprint: String::new(),
                username: None,
                created_at: now.clone(),
                updated_at: now.clone(),
            };
            state.db.save_credential(&cred).map_err(|e| e.to_string())?;
            credential_id = Some(cred_id);
        } else if existing.is_some() && key.is_empty() {
            // Explicitly cleared
            if let Some(ref old_cid) = credential_id {
                let _ = state.db.delete_credential(old_cid);
            }
            credential_id = None;
        }
    }

    let provider = AiProvider {
        id: provider_id,
        name: input.name,
        provider_type: input.provider_type,
        base_url: input.base_url,
        model_name: input.model_name,
        credential_id: credential_id.clone(),
        is_active: input.is_active,
        created_at,
        updated_at: now.clone(),
    };

    state.db.save_ai_provider(&provider).map_err(|e| e.to_string())?;

    Ok(AiProviderSummary {
        id: provider.id,
        name: provider.name,
        provider_type: provider.provider_type,
        base_url: provider.base_url,
        model_name: provider.model_name,
        has_api_key: credential_id.is_some(),
        is_active: provider.is_active,
        created_at: provider.created_at,
        updated_at: now,
    })
}

#[tauri::command]
pub fn ai_provider_set_active(state: State<AppState>, id: String) -> Result<(), String> {
    state.db.set_active_ai_provider(&id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn ai_provider_delete(state: State<AppState>, id: String) -> Result<(), String> {
    if let Ok(Some(provider)) = state.db.get_ai_provider(&id) {
        if let Some(cred_id) = provider.credential_id {
            let _ = state.db.delete_credential(&cred_id);
        }
    }
    state.db.delete_ai_provider(&id).map_err(|e| e.to_string())
}

fn resolve_api_key_for_provider(state: &AppState, provider_id: &str) -> Result<Option<String>, String> {
    let provider = state.db.get_ai_provider(provider_id).map_err(|e| e.to_string())?
        .ok_or_else(|| "AI Provider not found".to_string())?;

    if let Some(ref cred_id) = provider.credential_id {
        if !state.vault.is_unlocked() {
            return Err("Vault is locked. Unlock vault to use the saved API key.".to_string());
        }
        let cred = state.db.get_credential(cred_id).map_err(|e| e.to_string())?
            .ok_or_else(|| "API Key credential not found in vault".to_string())?;
        let decrypted_bytes = state.vault.decrypt(&cred.ciphertext, &cred.nonce)?;
        let key_str = String::from_utf8(decrypted_bytes)
            .map_err(|_| "Failed to decode API key as valid UTF-8".to_string())?;
        Ok(Some(key_str))
    } else {
        Ok(None)
    }
}

/// The key typed into the provider form, else the one saved for provider `id`.
fn resolve_input_api_key(
    state: &AppState,
    id: Option<&str>,
    input: &AiProviderInput,
) -> Result<Option<String>, String> {
    match (input.api_key.as_deref().map(str::trim).filter(|k| !k.is_empty()), id) {
        (Some(key), _) => Ok(Some(key.to_string())),
        (None, Some(id)) => resolve_api_key_for_provider(state, id),
        (None, None) => Ok(None),
    }
}

#[tauri::command]
pub async fn ai_provider_test(
    state: State<'_, AppState>,
    id: Option<String>,
    temp_input: Option<AiProviderInput>,
) -> Result<String, String> {
    let (provider_type, base_url, model_name, api_key_opt) = if let Some(input) = temp_input {
        let key = resolve_input_api_key(&state, id.as_deref(), &input)?;
        (input.provider_type, input.base_url, input.model_name, key)
    } else if let Some(ref pid) = id {
        let p = state.db.get_ai_provider(pid).map_err(|e| e.to_string())?
            .ok_or_else(|| "AI Provider not found".to_string())?;
        let key = resolve_api_key_for_provider(&state, pid)?;
        (p.provider_type, p.base_url, p.model_name, key)
    } else {
        return Err("No provider configuration specified to test".to_string());
    };

    state.ai.test_connection(
        &provider_type,
        &base_url,
        &model_name,
        api_key_opt.as_deref(),
    ).await
}

/// Models offered by the provider being edited, for the model picker.
#[tauri::command]
pub async fn ai_provider_list_models(
    state: State<'_, AppState>,
    id: Option<String>,
    input: AiProviderInput,
) -> Result<Vec<String>, String> {
    let key = resolve_input_api_key(&state, id.as_deref(), &input)?;
    state.ai.list_models(&input.provider_type, &input.base_url, key.as_deref()).await
}

/// Detects OS / shell / user / package manager of a terminal session.
/// SSH: runs a probe on a new exec channel over the existing (already
/// host-key-verified) connection — nothing is typed into the user's PTY.
/// Local: runs the same probe on this machine.
#[tauri::command]
pub async fn ai_detect_environment(
    state: State<'_, AppState>,
    session_id: String,
    is_local: bool,
) -> Result<crate::ai::TerminalEnvironment, String> {
    if is_local {
        return crate::ai::detect_local_environment().await;
    }
    let output = state
        .ssh
        .exec_capture(
            &session_id,
            crate::ai::PROBE_SCRIPT,
            std::time::Duration::from_secs(6),
            16 * 1024,
        )
        .await?;
    Ok(crate::ai::parse_probe_output(&output))
}

/// Risk classification for a command the user is about to run from the Copilot
/// (e.g. a fix suggested inside an Explain answer). Uses the same local
/// heuristic as generated commands, independent of the model.
#[derive(serde::Serialize)]
pub struct AiCommandRisk {
    pub risk: crate::ai::RiskLevel,
    pub reasons: Vec<String>,
}

#[tauri::command]
pub fn ai_classify_command(command: String) -> Result<AiCommandRisk, String> {
    let (risk, reasons) = crate::ai::classify_risk(&command);
    Ok(AiCommandRisk { risk, reasons })
}

/// Aborts an in-flight `ai_generate_terminal_command` / `ai_explain_terminal_error`.
#[tauri::command]
pub fn ai_cancel(state: State<'_, AppState>, request_id: String) -> Result<bool, String> {
    Ok(state.ai.cancel(&request_id))
}

/// Shared streaming runner: resolves the active provider + key, streams chunks
/// to `ai-stream-{request_id}`, and makes the request cancellable.
async fn run_ai_stream(
    app: &AppHandle,
    state: &AppState,
    request_id: &str,
    messages: Vec<crate::ai::ChatMessage>,
) -> Result<String, String> {
    let provider = state.db.get_active_ai_provider().map_err(|e| e.to_string())?
        .ok_or_else(|| "No active AI provider configured. Open Settings > AI Copilot to configure a provider (OpenAI, DeepSeek, Ollama, etc.).".to_string())?;
    let api_key = resolve_api_key_for_provider(state, &provider.id)?;

    let event_name = format!("ai-stream-{request_id}");
    let app_handle = app.clone();
    let stream_event = event_name.clone();

    let result = state
        .ai
        .run_cancellable(
            request_id,
            state.ai.stream_chat_completion(
                &provider.provider_type,
                &provider.base_url,
                &provider.model_name,
                api_key.as_deref(),
                &messages,
                move |chunk, done| {
                    let _ = app_handle.emit(
                        &stream_event,
                        crate::ai::AiStreamChunk {
                            chunk: chunk.to_string(),
                            done,
                            error: None,
                        },
                    );
                    Ok(())
                },
            ),
        )
        .await;

    if let Err(ref e) = result {
        // A user cancel is not an error worth surfacing on the stream.
        if e != crate::ai::AI_CANCELLED {
            let _ = app.emit(
                &event_name,
                crate::ai::AiStreamChunk {
                    chunk: String::new(),
                    done: true,
                    error: Some(e.clone()),
                },
            );
        }
    }
    result
}

fn build_user_content(header: &str, buffer: Option<&str>) -> String {
    let mut content = String::new();
    if let Some(buf) = buffer {
        let trimmed = buf.trim();
        if !trimmed.is_empty() {
            content.push_str(header);
            content.push_str("\n```\n");
            content.push_str(&crate::ai::sanitize_terminal_buffer(trimmed));
            content.push_str("\n```\n\n");
        }
    }
    content
}

#[tauri::command]
pub async fn ai_generate_terminal_command(
    app: AppHandle,
    state: State<'_, AppState>,
    request: TerminalAiRequest,
) -> Result<crate::ai::AiCommandResult, String> {
    let system_prompt = crate::ai::build_command_system_prompt(&request.prompt_target());

    let mut user_content =
        build_user_content("Recent terminal output:", request.buffer_context.as_deref());
    user_content.push_str(if request.previous.is_some() { "Follow-up task: " } else { "Task: " });
    user_content.push_str(&request.prompt);

    let messages = ai_messages(system_prompt, request.previous.as_ref(), user_content);

    let raw = run_ai_stream(&app, &state, &request.request_id, messages).await?;
    let result = crate::ai::parse_command_response(&raw);
    if result.command.trim().is_empty() {
        return Err("The AI provider returned an empty command.".to_string());
    }
    Ok(result)
}

#[tauri::command]
pub async fn ai_explain_terminal_error(
    app: AppHandle,
    state: State<'_, AppState>,
    request: TerminalAiRequest,
) -> Result<String, String> {
    let system_prompt = crate::ai::build_explain_system_prompt(&request.prompt_target());

    let mut user_content =
        build_user_content("Terminal error / output:", request.buffer_context.as_deref());
    if !request.prompt.trim().is_empty() {
        user_content.push_str("User note / question: ");
        user_content.push_str(&request.prompt);
    } else if request.previous.is_some() {
        user_content.push_str("Re-check the issue against the output above and update the diagnosis and fix.");
    } else {
        user_content.push_str("Please diagnose this terminal issue and provide the fix command.");
    }

    let messages = ai_messages(system_prompt, request.previous.as_ref(), user_content);

    let raw = run_ai_stream(&app, &state, &request.request_id, messages).await?;
    Ok(crate::ai::command::strip_code_fences(&raw))
}

#[cfg(test)]
mod ai_message_tests {
    use super::*;

    #[test]
    fn without_previous_sends_system_and_user() {
        let m = ai_messages("sys".into(), None, "ask".into());
        let roles: Vec<_> = m.iter().map(|m| m.role.as_str()).collect();
        assert_eq!(roles, ["system", "user"]);
    }

    #[test]
    fn follow_up_replays_one_turn_before_new_question() {
        let prev = AiPreviousTurn { prompt: "why?".into(), answer: "because".into() };
        let m = ai_messages("sys".into(), Some(&prev), "and now?".into());
        let pairs: Vec<_> = m.iter().map(|m| (m.role.as_str(), m.content.as_str())).collect();
        assert_eq!(
            pairs,
            [("system", "sys"), ("user", "why?"), ("assistant", "because"), ("user", "and now?")]
        );
    }

    #[test]
    fn empty_previous_answer_is_ignored_and_long_one_truncated() {
        let empty = AiPreviousTurn { prompt: "q".into(), answer: "  ".into() };
        assert_eq!(ai_messages("s".into(), Some(&empty), "u".into()).len(), 2);

        let long = AiPreviousTurn { prompt: "".into(), answer: "x".repeat(20_000) };
        let m = ai_messages("s".into(), Some(&long), "u".into());
        assert_eq!(m[2].content.chars().count(), AI_PREVIOUS_ANSWER_MAX_CHARS);
        assert!(!m[1].content.is_empty());
    }
}

#[cfg(test)]
mod sync_vault_tests {
    //! Two-device simulation of issue #62 with real vault crypto: two
    //! independent databases stand in for device A and device B, and backup
    //! bundles stand in for what travels through the sync relay.
    use super::*;

    const SECRET: &[u8] = b"ssh-password-123";

    /// Same steps as the `vault_setup` command; returns the derived key.
    fn setup_vault(db: &Database, password: &str) -> [u8; 32] {
        let salt = VaultManager::generate_salt();
        let key = *VaultManager::derive_key(password, &salt).unwrap();
        let (ct, nonce) = VaultManager::encrypt_with_key(&key, VaultManager::verification_payload()).unwrap();
        db.set_vault_meta("salt", &salt).unwrap();
        db.set_vault_meta("verifier_ciphertext", &ct).unwrap();
        db.set_vault_meta("verifier_nonce", &nonce).unwrap();
        key
    }

    /// Same steps as the `vault_unlock` command: derive from the stored salt.
    fn unlock(db: &Database, password: &str) -> [u8; 32] {
        let salt = db.get_vault_meta("salt").unwrap().unwrap();
        *VaultManager::derive_key(password, &salt).unwrap()
    }

    /// Same steps as `vault_change_password`: fresh salt, re-encrypt every
    /// credential with a bumped `updated_at`, commit atomically.
    fn change_password(db: &Database, old_key: &[u8; 32], new_password: &str) -> [u8; 32] {
        let new_salt = VaultManager::generate_salt();
        let new_key = *VaultManager::derive_key(new_password, &new_salt).unwrap();
        let mut updated = Vec::new();
        for mut cred in db.list_credentials().unwrap() {
            let plain = VaultManager::decrypt_with_key(old_key, &cred.ciphertext, &cred.nonce).unwrap();
            let (ct, nonce) = VaultManager::encrypt_with_key(&new_key, &plain).unwrap();
            cred.ciphertext = ct;
            cred.nonce = nonce;
            cred.updated_at = "2099-01-01T00:00:00+00:00".into();
            updated.push(cred);
        }
        let (vct, vnonce) = VaultManager::encrypt_with_key(&new_key, VaultManager::verification_payload()).unwrap();
        db.rekey_vault(&new_salt, &vct, &vnonce, &updated).unwrap();
        new_key
    }

    #[test]
    fn an_edited_host_only_keeps_a_credential_that_fits_its_login() {
        let db = Database::open_in_memory().unwrap();
        let key = setup_vault(&db, "pw");
        add_credential(&db, &key, "saved-password");
        let host = Host {
            id: "h1".into(),
            folder_id: None,
            label: "h1".into(),
            address: "10.0.0.1".into(),
            port: 22,
            username: "root".into(),
            auth_method: "password".into(),
            credential_id: Some("saved-password".into()),
            tags: vec![],
            last_connected_at: None,
            os_icon: None,
            jump_host_id: None,
            created_at: String::new(),
            updated_at: String::new(),
        };
        let kept = |method: &str, cleared| kept_credential(&db, &host, method, cleared).unwrap();
        assert_eq!(kept("password", false).as_deref(), Some("saved-password"));
        assert_eq!(kept("password", true), None);
        // Switching the login method must not reuse the other kind of secret.
        assert_eq!(kept("private_key", false), None);
    }

    fn add_credential(db: &Database, key: &[u8; 32], id: &str) {
        let (ct, nonce) = VaultManager::encrypt_with_key(key, SECRET).unwrap();
        db.save_credential(&Credential {
            id: id.into(),
            kind: "password".into(),
            ciphertext: ct,
            nonce,
            passphrase_ciphertext: None,
            passphrase_nonce: None,
            name: id.into(),
            key_type: String::new(),
            public_key: String::new(),
            fingerprint: String::new(),
            username: None,
            created_at: "2026-01-01T00:00:00+00:00".into(),
            updated_at: "2026-01-01T00:00:00+00:00".into(),
        })
        .unwrap();
    }

    fn decrypts(db: &Database, key: &[u8; 32], id: &str) -> bool {
        let c = db.get_credential(id).unwrap().unwrap();
        VaultManager::decrypt_with_key(key, &c.ciphertext, &c.nonce).as_deref() == Ok(SECRET)
    }

    /// Device A with a vault + one credential, and device B set up from A's
    /// sync bundle (Replace All, as VaultModal does) — so both share a vault.
    fn paired_devices() -> (Database, [u8; 32], Database) {
        let a = Database::open_in_memory().unwrap();
        let key_a = setup_vault(&a, "old-password");
        add_credential(&a, &key_a, "cred-1");

        let b = Database::open_in_memory().unwrap();
        let bundle = a.export_backup_bundle("test").unwrap();
        guard_sync_pull_vault(&b, &bundle, true).unwrap();
        b.import_backup_bundle(&bundle, true).unwrap();
        (a, key_a, b)
    }

    #[test]
    fn devices_sharing_a_vault_sync_normally() {
        let (a, key_a, b) = paired_devices();
        let key_b = unlock(&b, "old-password");
        assert!(decrypts(&b, &key_b, "cred-1"));

        add_credential(&b, &key_b, "cred-2");
        let bundle_b = b.export_backup_bundle("test").unwrap();
        guard_sync_pull_vault(&a, &bundle_b, false).unwrap();
        let summary = a.import_backup_bundle(&bundle_b, false).unwrap();

        assert_eq!(summary.credentials_skipped_incompatible, 0);
        assert!(decrypts(&a, &key_a, "cred-2"));
        guard_sync_push_vault(&a).unwrap();
    }

    #[test]
    fn password_change_on_other_device_pauses_sync_without_corrupting_credentials() {
        let (a, key_a, b) = paired_devices();

        // User changes the master password on device B, which then pushes.
        let key_b_old = unlock(&b, "old-password");
        change_password(&b, &key_b_old, "new-password");
        let bundle_b = b.export_backup_bundle("test").unwrap();

        // Device A's (auto) merge pull is refused and pushes are blocked.
        let err = guard_sync_pull_vault(&a, &bundle_b, false).unwrap_err();
        assert!(err.starts_with(SYNC_VAULT_MISMATCH_ERROR));
        assert!(guard_sync_push_vault(&a).is_err());

        // Even a direct merge (e.g. manual backup import) leaves A's working
        // credential alone instead of letting B's newer copy win LWW.
        let summary = a.import_backup_bundle(&bundle_b, false).unwrap();
        assert_eq!(summary.credentials_skipped_incompatible, 1);
        assert!(decrypts(&a, &key_a, "cred-1"));

        // Recovery: Replace All from the server, then unlock with B's password.
        guard_sync_pull_vault(&a, &bundle_b, true).unwrap();
        a.import_backup_bundle(&bundle_b, true).unwrap();
        a.set_sync_vault_mismatch(false).unwrap(); // as sync_pull does on success
        let key_a_new = unlock(&a, "new-password");
        assert!(decrypts(&a, &key_a_new, "cred-1"));
        guard_sync_push_vault(&a).unwrap();
    }

    #[test]
    fn same_password_but_independent_vaults_do_not_merge_credentials() {
        // The exact scenario from issue #62: same master password, two
        // separately created vaults (different salts → different keys).
        let a = Database::open_in_memory().unwrap();
        let key_a = setup_vault(&a, "same-password");
        let b = Database::open_in_memory().unwrap();
        let key_b = setup_vault(&b, "same-password");
        assert_ne!(key_a, key_b);
        add_credential(&b, &key_b, "cred-b");

        let bundle_b = b.export_backup_bundle("test").unwrap();
        assert!(guard_sync_pull_vault(&a, &bundle_b, false).is_err());
        let summary = a.import_backup_bundle(&bundle_b, false).unwrap();
        assert_eq!(summary.credentials_skipped_incompatible, 1);
        assert!(a.get_credential("cred-b").unwrap().is_none());
    }

    #[test]
    fn bundle_from_device_without_vault_does_not_pause_sync() {
        let (a, _, _) = paired_devices();
        let fresh = Database::open_in_memory().unwrap(); // never set up a vault
        let bundle = fresh.export_backup_bundle("test").unwrap();
        guard_sync_pull_vault(&a, &bundle, false).unwrap();
        guard_sync_push_vault(&a).unwrap();
    }
}
