//! Error catalog and format (ADR-002 §5).

use crate::support;

use lakespace_sql::{CommitOutcome, ErrorCode, LakeSpaceError, Position, Retry};

/// NSQL-ERR-004 (frontend half): the code catalog, SQLSTATEs and retry classes
/// are exactly the table in ADR-002 §5. The per-protocol mapping is tested with
/// the gateway.
#[test]
fn nsql_err_004_catalog_matches_adr_002() {
    let adr = support::read_doc("ADR-002-lakespace-sql-dialect.md");
    let rows = support::table_rows(&adr, |c| c.starts_with("`LAKESPACE_"));
    assert_eq!(
        rows.len(),
        ErrorCode::ALL.len(),
        "ADR-002 §5 rows vs ErrorCode::ALL"
    );
    for (row, code) in rows.iter().zip(ErrorCode::ALL) {
        let name = row[0].trim_matches('`');
        let sqlstate = row[1].trim_matches('`');
        let retry = row[2].replace('*', "");
        assert_eq!(name, code.as_str(), "order or name");
        assert_eq!(sqlstate, code.sqlstate(), "{name}");
        let expected = match retry.as_str() {
            "no" => Retry::No,
            "yes" => Retry::Yes,
            "yes (whole transaction)" => Retry::WholeTransaction,
            "never automatically" => Retry::NeverAutomatically,
            other => panic!("unknown retry class {other:?} for {name}"),
        };
        assert_eq!(code.retry(), expected, "{name}");
    }
}

/// NSQL-ERR-001 (frontend half): every error carries code, SQLSTATE, position,
/// query ID and retry class as structured fields.
#[test]
fn nsql_err_001_structured_fields() {
    let e = LakeSpaceError::new(
        ErrorCode::CommitOutcomeUnknown,
        "the commit result cannot be confirmed",
    )
    .at(Position::new(2, 5))
    .with_statement_index(1)
    .with_query_id("q-1")
    .with_commit_outcome(CommitOutcome::Unknown);
    let fields = e.fields();
    let names: Vec<_> = fields.iter().map(|(k, _)| *k).collect();
    assert_eq!(
        names,
        [
            "code",
            "sqlstate",
            "message",
            "line",
            "column",
            "statement_index",
            "query_id",
            "retryable",
            "commit_outcome"
        ]
    );
    let get = |k: &str| {
        fields
            .iter()
            .find(|(n, _)| *n == k)
            .map(|(_, v)| v.as_str())
    };
    assert_eq!(get("sqlstate"), Some("08007"));
    assert_eq!(get("retryable"), Some("never_automatically"));
    assert_eq!(get("commit_outcome"), Some("unknown"));
    assert!(e.to_string().starts_with(
        "LAKESPACE_COMMIT_OUTCOME_UNKNOWN (08007) in statement 2 at line 2, column 5: "
    ));
}
