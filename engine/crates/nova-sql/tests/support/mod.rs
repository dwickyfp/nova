//! Shared helpers for the conformance tests.
#![allow(dead_code, unreachable_pub)]

use std::path::PathBuf;

/// The repository's `docs/architecture/native-engine` directory.
pub fn native_engine_docs() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../docs/architecture/native-engine")
}

pub fn read_doc(relative: &str) -> String {
    let path = native_engine_docs().join(relative);
    std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()))
}

/// Cells of every Markdown table row in `text` whose first cell matches `first`.
pub fn table_rows(text: &str, first: impl Fn(&str) -> bool) -> Vec<Vec<&str>> {
    text.lines()
        .filter(|l| l.starts_with('|'))
        .map(|l| {
            l.trim_matches('|')
                .split('|')
                .map(str::trim)
                .collect::<Vec<_>>()
        })
        .filter(|cells| cells.first().is_some_and(|c| first(c)))
        .collect()
}
