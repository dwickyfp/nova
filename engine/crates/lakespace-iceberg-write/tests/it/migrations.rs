//! The crate's migration list matches `migrations/` (DR-007: the gateway
//! refuses a schema with migrations its build does not know, so a new
//! migration file must be listed).

#[test]
fn the_migration_list_matches_the_migrations_directory() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("migrations");
    let mut files: Vec<String> = std::fs::read_dir(&dir)
        .unwrap()
        .filter_map(|e| {
            let name = e.unwrap().file_name().into_string().unwrap();
            name.ends_with(".sql")
                .then(|| format!("lakespace-iceberg-write/{name}"))
        })
        .collect();
    files.sort();
    assert_eq!(lakespace_iceberg_write::MIGRATIONS, files.as_slice());
}
