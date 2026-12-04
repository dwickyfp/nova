//! Test support for the engine crates (dev-only): Iceberg Java fixture
//! manifests, the canonical row form shared with the Java reference reader,
//! in-process Ballista clusters, distribution and leak checks, and access to
//! the Polaris + MinIO test stack and the production-shaped catalog stack.

pub mod canonical;
pub mod catalog_stack;
pub mod cluster;
pub mod fixtures;
pub mod gate;
pub mod test_stack;
pub mod write_support;

/// Engine settings renamed `NOVA_*` -> `LAKESPACE_*` (rebrand R1).
const RENAMED_PREFIXES: [&str; 4] = [
    "NOVA_ENGINE_",    // rebrand-r1: keep
    "NOVA_GATEWAY_",   // rebrand-r1: keep
    "NOVA_DR_",        // rebrand-r1: keep
    "NOVA_PROXY_E2E_", // rebrand-r1: keep
];
const RENAMED_NAMES: [&str; 3] = [
    "NOVA_CATALOG_NAME",        // rebrand-r1: keep
    "NOVA_CATALOG_POLARIS_URI", // rebrand-r1: keep
    "NOVA_CATALOG_S3_ENDPOINT", // rebrand-r1: keep
];

/// The old engine setting names among `keys`, sorted and deduplicated.
pub fn renamed_engine_keys<'a>(keys: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut old: Vec<String> = keys
        .into_iter()
        .filter(|k| RENAMED_PREFIXES.iter().any(|p| k.starts_with(p)) || RENAMED_NAMES.contains(k))
        .map(str::to_owned)
        .collect();
    old.sort();
    old.dedup();
    old
}

/// Panics when the process environment or an env file (`file_keys`) still
/// sets an old engine setting name: there is no fallback to them.
pub fn refuse_renamed_engine_env<'a>(file_keys: impl IntoIterator<Item = &'a str>) {
    let process: Vec<String> = std::env::vars_os()
        .filter_map(|(k, _)| k.into_string().ok())
        .collect();
    let old = renamed_engine_keys(
        file_keys
            .into_iter()
            .chain(process.iter().map(String::as_str)),
    );
    assert!(
        old.is_empty(),
        "{} renamed to LAKESPACE_*: rename them in the environment or run \
         scripts/rebrand/r1-engine-contracts.sh --env-file <file> on the stack's env files",
        old.join(", ")
    );
}

#[cfg(test)]
mod tests {
    use super::renamed_engine_keys;

    #[test]
    fn old_engine_settings_are_named() {
        assert_eq!(
            renamed_engine_keys([
                "NOVA_ENGINE_TEST_STACK_ENV", // rebrand-r1: keep
                "NOVA_CATALOG_POLARIS_URI",   // rebrand-r1: keep
                "NOVA_CATALOG_CONFLICT",      // rebrand-r1: keep
                "NOVA_TEST_BUCKET",
                "LAKESPACE_ENGINE_DB_NAME",
            ]),
            ["NOVA_CATALOG_POLARIS_URI", "NOVA_ENGINE_TEST_STACK_ENV"] // rebrand-r1: keep
        );
    }
}
