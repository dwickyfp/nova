//! The engine database's schema version check (recovery protocol §5;
//! DR-007): a gateway refuses to start on a schema that has migrations
//! this build does not know, such as after a rollback to an older build
//! or on a branch behind the one that migrated the database. Running it
//! there could misread or overwrite state a newer build relies on.

/// Every engine database migration this build knows, by the name
/// `catalog-stack/bootstrap.sh` records.
pub fn known() -> impl Iterator<Item = &'static str> {
    lakespace_iceberg_write::MIGRATIONS
        .iter()
        .chain(crate::MIGRATIONS)
        .copied()
}

/// The applied migrations this build does not know, in order.
pub fn unknown(applied: &[String]) -> Vec<&str> {
    let known: Vec<&str> = known().collect();
    let mut out: Vec<&str> = applied
        .iter()
        .map(String::as_str)
        .filter(|a| !known.contains(a))
        .collect();
    out.sort_unstable();
    out
}

/// Refusal message for `unknown` migrations.
pub fn refusal(unknown: &[&str]) -> String {
    format!(
        "the engine database has migrations this gateway does not know: {}; \
         use a compatible gateway build or restore a verified compatible checkpoint",
        unknown.join(", ")
    )
}

/// Reads the migration ledger through the gateway login before serving or
/// claiming a coordinator epoch. Missing and unreadable ledgers both refuse.
pub async fn check(settings: &str, schema: &str) -> Result<(), String> {
    if schema.is_empty()
        || !schema
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
    {
        return Err("the engine database schema name is not plain".into());
    }
    let (client, connection) = tokio_postgres::connect(settings, tokio_postgres::NoTls)
        .await
        .map_err(|_| "the engine database cannot be reached".to_owned())?;
    tokio::spawn(connection);
    let applied: Vec<String> = client
        .query(&format!("SELECT name FROM {schema}.schema_migrations"), &[])
        .await
        .map_err(|_| "the migration ledger cannot be read; check the catalog-stack bootstrap and SELECT grant".to_owned())?
        .into_iter()
        .map(|r| r.try_get(0).map_err(|_| "invalid migration ledger".to_owned()))
        .collect::<Result<_, _>>()?;
    match unknown(&applied).as_slice() {
        [] => Ok(()),
        u => Err(refusal(u)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_migrations_are_named_in_order() {
        let mut applied: Vec<String> = known().map(str::to_owned).collect();
        assert!(unknown(&applied).is_empty());
        applied.push("lakespace-gateway/9999_later.sql".into());
        applied.push("lakespace-other/0001_x.sql".into());
        assert_eq!(
            unknown(&applied),
            [
                "lakespace-gateway/9999_later.sql",
                "lakespace-other/0001_x.sql"
            ]
        );
        let m = refusal(&unknown(&applied));
        assert!(m.contains("lakespace-gateway/9999_later.sql, lakespace-other/0001_x.sql"));
        assert!(m.contains("restore a verified compatible checkpoint"));
    }

    #[test]
    fn a_partly_migrated_schema_is_not_refused() {
        let applied = vec![lakespace_iceberg_write::MIGRATIONS[0].to_owned()];
        assert!(unknown(&applied).is_empty());
    }
}
