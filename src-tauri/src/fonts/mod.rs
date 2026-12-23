//! Installed system fonts, for the terminal font picker.

use fontdb::Database;
use std::collections::BTreeSet;

/// Names of the installed font families that have a monospaced face, sorted.
pub fn monospace_families() -> Vec<String> {
    let mut db = Database::new();
    db.load_system_fonts();
    let families: BTreeSet<&str> = db
        .faces()
        .filter(|face| face.monospaced)
        // The first name is the English one, which is what CSS matches on.
        .filter_map(|face| face.families.first())
        .map(|(name, _)| name.as_str())
        // macOS hides its internal UI fonts behind a leading dot.
        .filter(|name| !name.is_empty() && !name.starts_with('.'))
        // Emoji fonts are flagged as monospaced but have no letters.
        .filter(|name| !name.contains("Emoji"))
        .collect();
    families.into_iter().map(str::to_owned).collect()
}
