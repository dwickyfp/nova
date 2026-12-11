//! Feature registry (ADR-002 §6.5): the phase of each grammar form.
//!
//! The admission validator rejects a form whose phase is later than the
//! release it validates for, with `LAKESPACE_FEATURE_UNSUPPORTED` and the feature
//! ID. Execution support is tracked separately by the conformance registry;
//! a parsed and validated form is not an executable one.

use std::fmt;

/// A dialect release, in order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Phase {
    V1,
    V1x,
    P2,
    P3,
}

impl fmt::Display for Phase {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Phase::V1 => "v1",
            Phase::V1x => "v1.x",
            Phase::P2 => "phase 2",
            Phase::P3 => "phase 3",
        })
    }
}

/// One grammar form with its phase.
#[derive(Debug, Clone, Copy)]
pub struct Feature {
    pub id: &'static str,
    pub phase: Phase,
    /// What the user wrote, for messages: "`CREATE OR ALTER`".
    pub form: &'static str,
    /// The supported alternative, if one exists.
    pub hint: Option<&'static str>,
}

macro_rules! features {
    ($($id:literal, $phase:ident, $form:literal, $hint:expr;)+) => {
        /// Every registered feature.
        pub const FEATURES: &[Feature] = &[$(Feature { id: $id, phase: Phase::$phase, form: $form, hint: $hint },)+];
    };
}

features! {
    // DDL (ddl.md)
    "ddl.undrop", V1, "UNDROP", None;
    "ddl.create_or_alter", P2, "CREATE OR ALTER", Some("use CREATE OR REPLACE or ALTER");
    "ddl.clone", P2, "CLONE", Some("use CREATE TABLE ... AS SELECT");
    "ddl.swap_with", P2, "SWAP WITH", None;
    "ddl.secure_view", P2, "SECURE VIEW", None;
    "ddl.linked_database", V1, "CREATE DATABASE ... FROM CONNECTION", None;
    "ddl.database_refresh", V1x, "ALTER DATABASE ... REFRESH", None;
    "ddl.connection", V1, "CONNECTION", None;
    "ddl.model", V1, "MODEL", None;
    "ddl.semantic_view", P2, "SEMANTIC VIEW", None;
    "ddl.column_masking_policy", V1x, "WITH MASKING POLICY", None;
    // Query (query.md)
    "query.changes", V1, "CHANGES", None;
    "query.pivot", V1, "PIVOT", None;
    "query.unpivot", V1, "UNPIVOT", None;
    "query.asof_join", V1, "ASOF JOIN", None;
    "query.semantic_view", P2, "SEMANTIC_VIEW(...)", None;
    "query.match_recognize", P3, "MATCH_RECOGNIZE", None;
    // DML (dml.md)
    "dml.insert_multi_table", P2, "INSERT ALL / INSERT FIRST", Some("write one INSERT per table");
    "dml.merge_by_name", V1, "MERGE ... ALL BY NAME", None;
    "dml.merge_not_matched_by_source", P2, "WHEN NOT MATCHED BY SOURCE", None;
    // Pipelines (pipelines.md)
    "pipeline.copy_into", V1, "COPY INTO", None;
    "pipeline.pipe", V1, "PIPE", None;
    "pipeline.stream", V1, "STREAM", None;
    "pipeline.task", V1, "TASK", None;
    "pipeline.dynamic_table", V1, "DYNAMIC TABLE", None;
    "pipeline.file_format_object", P2, "FILE FORMAT", Some("use FORMAT = (TYPE = ...)");
    // Governance (governance.md)
    "gov.row_access_policy", V1, "ROW ACCESS POLICY", None;
    "gov.masking_policy", V1, "MASKING POLICY", None;
    "gov.tag", P2, "TAG", None;
    // Maintenance (maintenance.md)
    "maint.actions", V1, "table maintenance", None;
    "maint.table_health", V1, "SHOW TABLE HEALTH", None;
    // Types (ADR-002 §3)
    "type.geo", P3, "GEOMETRY / GEOGRAPHY", None;
}

/// Looks a feature up by ID. Panics on an unknown ID: feature IDs are
/// compile-time constants of this crate.
pub fn feature(id: &str) -> &'static Feature {
    FEATURES
        .iter()
        .find(|f| f.id == id)
        .unwrap_or_else(|| panic!("unknown feature id {id}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_unique() {
        let mut ids: Vec<_> = FEATURES.iter().map(|f| f.id).collect();
        ids.sort_unstable();
        let n = ids.len();
        ids.dedup();
        assert_eq!(ids.len(), n);
    }
}
