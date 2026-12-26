use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use argon2::{password_hash::rand_core::RngCore, Argon2};
use rand::rngs::OsRng;
use std::fmt::Write;
use std::sync::RwLock;
use zeroize::Zeroizing;

mod held_key;

use held_key::HeldKey;

const VERIFY_STRING: &[u8] = b"TERMIMUS_VAULT_OK";

pub struct VaultManager {
    derived_key: RwLock<Option<HeldKey>>,
}

impl VaultManager {
    pub fn new() -> Self {
        VaultManager {
            derived_key: RwLock::new(None),
        }
    }

    pub fn is_unlocked(&self) -> bool {
        self.derived_key.read().unwrap().is_some()
    }

    pub fn lock(&self) {
        // Dropping the held key zeroes its bytes in memory
        *self.derived_key.write().unwrap() = None;
    }

    /// Encrypt a backup bundle using a separate passphrase (independent from the vault key).
    /// Returns (ciphertext, salt, nonce) all as raw bytes.
    pub fn encrypt_with_passphrase(
        plaintext: &[u8],
        passphrase: &str,
    ) -> Result<(Vec<u8>, Vec<u8>, Vec<u8>), String> {
        let salt = VaultManager::generate_salt();
        let key = VaultManager::derive_key(passphrase, &salt)?;

        let cipher = Aes256Gcm::new_from_slice(key.as_slice())
            .map_err(|e| format!("Cipher init failed: {e}"))?;

        let mut nonce_bytes = [0u8; 12];
        OsRng.fill_bytes(&mut nonce_bytes);
        let nonce = Nonce::from_slice(&nonce_bytes);

        let ciphertext = cipher
            .encrypt(nonce, plaintext)
            .map_err(|e| format!("Encryption error: {e}"))?;

        Ok((ciphertext, salt.to_vec(), nonce_bytes.to_vec()))
    }

    /// Decrypt a backup bundle that was encrypted with `encrypt_with_passphrase`.
    pub fn decrypt_with_passphrase(
        ciphertext: &[u8],
        passphrase: &str,
        salt: &[u8],
        nonce_bytes: &[u8],
    ) -> Result<Vec<u8>, String> {
        let mut key = Zeroizing::new([0u8; 32]);
        let argon2 = Argon2::default();
        argon2
            .hash_password_into(passphrase.as_bytes(), salt, key.as_mut())
            .map_err(|e| format!("Argon2 derivation error: {e}"))?;

        let cipher = Aes256Gcm::new_from_slice(key.as_slice())
            .map_err(|e| format!("Cipher init failed: {e}"))?;

        if nonce_bytes.len() != 12 {
            return Err("Invalid nonce length".to_string());
        }
        let nonce = Nonce::from_slice(nonce_bytes);

        let plaintext = cipher
            .decrypt(nonce, ciphertext)
            .map_err(|_| "Decryption failed — wrong passphrase or corrupted backup".to_string())?;

        Ok(plaintext)
    }

    /// Derive key from password using Argon2id and a 16-byte salt.
    /// The returned key is zeroized when dropped.
    pub fn derive_key(password: &str, salt: &[u8]) -> Result<Zeroizing<[u8; 32]>, String> {
        let mut derived = Zeroizing::new([0u8; 32]);
        let argon2 = Argon2::default();
        argon2
            .hash_password_into(password.as_bytes(), salt, derived.as_mut())
            .map_err(|e| format!("Argon2 derivation error: {e}"))?;
        Ok(derived)
    }

    /// Generate a fresh 16-byte salt for new vault setup
    pub fn generate_salt() -> [u8; 16] {
        let mut salt = [0u8; 16];
        OsRng.fill_bytes(&mut salt);
        salt
    }

    /// Set the derived key in memory after successful unlock. It is kept out of
    /// swap when the OS allows it; the caller's copy stays the caller's to wipe.
    pub fn set_key(&self, key: &[u8; 32]) {
        let held = HeldKey::new(key);
        *self.derived_key.write().unwrap() = Some(held);
    }

    /// Export the current derived key as a hex string (for storing in the OS keyring).
    /// Errors if the vault is currently locked. The string is zeroized when dropped.
    pub fn export_key_hex(&self) -> Result<Zeroizing<String>, String> {
        let key_guard = self.derived_key.read().unwrap();
        let key_bytes = key_guard
            .as_ref()
            .map(HeldKey::bytes)
            .ok_or_else(|| "Vault is locked".to_string())?;
        // Reserved up front: growing would leave an unwiped copy behind
        let mut hex = Zeroizing::new(String::with_capacity(64));
        for b in key_bytes {
            write!(hex, "{b:02x}").map_err(|e| e.to_string())?;
        }
        Ok(hex)
    }

    /// Encrypt plaintext using AES-256-GCM with a specified key
    pub fn encrypt_with_key(key: &[u8; 32], plaintext: &[u8]) -> Result<(Vec<u8>, Vec<u8>), String> {
        let cipher = Aes256Gcm::new_from_slice(key)
            .map_err(|e| format!("Cipher init failed: {e}"))?;

        let mut nonce_bytes = [0u8; 12];
        OsRng.fill_bytes(&mut nonce_bytes);
        let nonce = Nonce::from_slice(&nonce_bytes);

        let ciphertext = cipher
            .encrypt(nonce, plaintext)
            .map_err(|e| format!("Encryption error: {e}"))?;

        Ok((ciphertext, nonce_bytes.to_vec()))
    }

    /// Decrypt ciphertext using AES-256-GCM with a specified key
    pub fn decrypt_with_key(key: &[u8; 32], ciphertext: &[u8], nonce_bytes: &[u8]) -> Result<Vec<u8>, String> {
        let cipher = Aes256Gcm::new_from_slice(key)
            .map_err(|e| format!("Cipher init failed: {e}"))?;

        if nonce_bytes.len() != 12 {
            return Err("Invalid nonce length".to_string());
        }
        let nonce = Nonce::from_slice(nonce_bytes);

        let plaintext = cipher
            .decrypt(nonce, ciphertext)
            .map_err(|e| format!("Decryption error: {e}"))?;

        Ok(plaintext)
    }

    /// Encrypt plaintext using AES-256-GCM
    pub fn encrypt(&self, plaintext: &[u8]) -> Result<(Vec<u8>, Vec<u8>), String> {
        let key_guard = self.derived_key.read().unwrap();
        let key_bytes = key_guard
            .as_ref()
            .map(HeldKey::bytes)
            .ok_or_else(|| "Vault is locked. Unlock vault first.".to_string())?;

        Self::encrypt_with_key(key_bytes, plaintext)
    }

    /// Decrypt ciphertext using AES-256-GCM
    pub fn decrypt(&self, ciphertext: &[u8], nonce_bytes: &[u8]) -> Result<Vec<u8>, String> {
        let key_guard = self.derived_key.read().unwrap();
        let key_bytes = key_guard
            .as_ref()
            .map(HeldKey::bytes)
            .ok_or_else(|| "Vault is locked. Unlock vault first.".to_string())?;

        Self::decrypt_with_key(key_bytes, ciphertext, nonce_bytes)
    }

    pub fn verification_payload() -> &'static [u8] {
        VERIFY_STRING
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: [u8; 32] = [0xA7; 32];

    fn holds_locked_page(vault: &VaultManager) -> bool {
        matches!(*vault.derived_key.read().unwrap(), Some(HeldKey::Locked(_)))
    }

    /// A vault unlocked on a system that refuses to lock memory.
    fn unlocked_without_memory_lock() -> VaultManager {
        let refused = std::io::Error::other("lock refused").into();
        VaultManager {
            derived_key: RwLock::new(Some(HeldKey::from_page(Err(refused), &KEY))),
        }
    }

    #[test]
    fn unlocking_locks_the_key_in_memory() {
        let vault = VaultManager::new();
        vault.set_key(&KEY);
        assert!(holds_locked_page(&vault), "this machine refused to lock one page of memory");
    }

    #[test]
    fn a_locked_vault_works_again_after_unlocking() {
        let vault = VaultManager::new();
        assert!(!vault.is_unlocked());
        vault.set_key(&KEY);
        let (ciphertext, nonce) = vault.encrypt(b"secret").unwrap();

        vault.lock();
        assert!(!vault.is_unlocked());
        assert!(vault.decrypt(&ciphertext, &nonce).is_err());
        assert!(vault.encrypt(b"secret").is_err());
        assert!(vault.export_key_hex().is_err());

        vault.set_key(&KEY);
        assert_eq!(vault.decrypt(&ciphertext, &nonce).unwrap(), b"secret");
    }

    #[test]
    fn setting_another_key_replaces_the_first() {
        let vault = VaultManager::new();
        vault.set_key(&KEY);
        let (ciphertext, nonce) = vault.encrypt(b"secret").unwrap();
        vault.set_key(&[1; 32]);
        assert!(vault.decrypt(&ciphertext, &nonce).is_err());
    }

    #[test]
    fn a_refused_memory_lock_leaves_the_vault_working() {
        let vault = unlocked_without_memory_lock();
        assert!(!holds_locked_page(&vault));
        assert!(vault.is_unlocked());

        let (ciphertext, nonce) = vault.encrypt(b"secret").unwrap();
        assert_eq!(vault.decrypt(&ciphertext, &nonce).unwrap(), b"secret");
        // The same key as in a locked page
        assert_eq!(VaultManager::decrypt_with_key(&KEY, &ciphertext, &nonce).unwrap(), b"secret");

        vault.lock();
        assert!(!vault.is_unlocked());
    }

    /// Runs itself again in a process that may not lock any memory.
    /// (Root may lock memory regardless, and then this only covers unlocking.)
    #[cfg(target_os = "linux")]
    #[test]
    fn unlocking_works_when_the_system_refuses_to_lock_memory() {
        const CHILD: &str = "TERMIMUS_TEST_WITHOUT_MEMORY_LOCK";
        if std::env::var_os(CHILD).is_none() {
            let status = std::process::Command::new("sh")
                .args(["-c", r#"ulimit -l 0 && exec "$0" --exact "$1""#])
                .arg(std::env::current_exe().unwrap())
                .arg("vault::tests::unlocking_works_when_the_system_refuses_to_lock_memory")
                .env(CHILD, "1")
                .status()
                .unwrap();
            assert!(status.success());
            return;
        }

        let vault = VaultManager::new();
        vault.set_key(&KEY);
        let (ciphertext, nonce) = vault.encrypt(b"secret").unwrap();
        assert_eq!(vault.decrypt(&ciphertext, &nonce).unwrap(), b"secret");
        vault.lock();
        assert!(!vault.is_unlocked());
    }

    #[test]
    fn the_key_is_exported_as_lowercase_hex() {
        let vault = VaultManager::new();
        vault.set_key(&KEY);
        assert_eq!(*vault.export_key_hex().unwrap(), "a7".repeat(32));
    }
}
