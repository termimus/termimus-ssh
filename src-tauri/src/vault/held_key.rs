//! The vault key while the vault is unlocked.
//!
//! The key is copied into one page that the OS is asked not to swap out
//! (`mlock` / `VirtualLock`). After that the page is read-only until it is
//! dropped, which wipes it. Reads never change the page's protection, so they
//! cannot fail. If the OS will not make the page writable for the wipe, memsafe
//! leaves it locked instead of returning it unwiped.
//!
//! memsafe is only used in this file. Its docs point secrets to `Secret`,
//! because heap types such as `String` are not protected in `MemSafe`. An array
//! is stored in the page itself, and `Secret` changes the protection on every
//! read and aborts if that fails.

use std::io::Write;

use memsafe::{
    type_state::{MemSafe, ReadOnly},
    MemoryError,
};
use zeroize::Zeroizing;

type LockedPage = MemSafe<[u8; 32], ReadOnly>;

/// Deliberately has no `Debug`, so the key cannot end up in a log.
pub(super) enum HeldKey {
    Locked(LockedPage),
    /// Used when the OS refuses to lock memory. Boxed so that moving it does
    /// not leave copies of the key behind.
    Unlocked(Box<Zeroizing<[u8; 32]>>),
}

impl HeldKey {
    pub(super) fn new(key: &[u8; 32]) -> Self {
        Self::from_page(lock_page(key), key)
    }

    /// Keeps the vault usable when the page could not be locked.
    pub(super) fn from_page(page: Result<LockedPage, MemoryError>, key: &[u8; 32]) -> Self {
        match page {
            Ok(page) => Self::Locked(page),
            Err(e) => {
                // Not `eprintln!`: it panics when stderr is closed, and a
                // release build aborts on panic.
                let _ = writeln!(
                    std::io::stderr(),
                    "[Vault] Warning: could not lock the vault key in memory, so it may be written to swap: {e}"
                );
                let mut copy = Box::new(Zeroizing::new([0u8; 32]));
                copy.copy_from_slice(key);
                Self::Unlocked(copy)
            }
        }
    }

    pub(super) fn bytes(&self) -> &[u8; 32] {
        match self {
            Self::Locked(page) => page,
            Self::Unlocked(key) => key,
        }
    }
}

/// Locks an empty page first and then writes the key into it, so the key is
/// never passed by value.
fn lock_page(key: &[u8; 32]) -> Result<LockedPage, MemoryError> {
    let mut page = MemSafe::new([0u8; 32])?.read_write()?;
    page.copy_from_slice(key);
    page.read_only()
}
