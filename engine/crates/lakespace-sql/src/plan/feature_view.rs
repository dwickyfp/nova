//! Admission for a scheduled Feature View build run as the view's owner.
//!
//! The task worker opens the session for one Feature View. The build reads
//! its source under the owner's role and grants, so queries are not narrowed.
//! Everything else is limited to the statements a build needs, on that view's
//! own version tables: `CREATE SCHEMA IF NOT EXISTS lakespace_features`,
//! `DROP TABLE IF EXISTS lakespace_features.fv_<id>_v<n>` and
//! `CREATE TABLE lakespace_features.fv_<id>_v<n> AS SELECT ...`.

use super::LakeSpaceSession;
use crate::analyze::{ObjectRef, analyze_parsed};
use crate::ast::{CreateBody, ObjectKind, ParsedStatement, Statement};
use crate::error::{ErrorCode, LakeSpaceError, Result};

/// The schema that holds Feature View version tables.
pub const FEATURE_SCHEMA: &str = "lakespace_features";

fn denied() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::PermissionDenied,
        "Feature View build scope refused",
    )
}

/// The Feature View id in the form its tables carry: 32 lower-case hex
/// digits. A UUID's dashes are dropped; anything else is refused.
pub fn feature_view_key(id: &str) -> Option<String> {
    let dashed = id.len() == 36
        && id
            .char_indices()
            .all(|(i, c)| matches!(i, 8 | 13 | 18 | 23) == (c == '-'));
    let compact: String = id.chars().filter(|c| *c != '-').collect();
    ((dashed || id.len() == 32)
        && compact.len() == 32
        && compact
            .chars()
            .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c)))
    .then_some(compact)
}

fn version_table(name: &str, key: &str) -> bool {
    name.strip_prefix("fv_")
        .and_then(|rest| rest.strip_prefix(key))
        .and_then(|rest| rest.strip_prefix("_v"))
        .is_some_and(|v| {
            !v.is_empty() && !v.starts_with('0') && v.chars().all(|c| c.is_ascii_digit())
        })
}

fn in_feature_schema(object: &ObjectRef) -> bool {
    object
        .name
        .get(1)
        .is_some_and(|s| s.eq_ignore_ascii_case(FEATURE_SCHEMA))
}

impl LakeSpaceSession {
    /// Binds the session to one Feature View's build. The role stays fixed.
    pub fn confine_feature_view(&mut self, id: &str) -> Result<()> {
        let key = feature_view_key(id).ok_or_else(denied)?;
        self.feature_view = Some(key);
        self.fix_role();
        Ok(())
    }

    /// The Feature View a confined session builds, as its table key.
    pub fn feature_view(&self) -> Option<&str> {
        self.feature_view.as_deref()
    }

    pub(super) fn check_feature_view_statement(&self, statement: &ParsedStatement) -> Result<()> {
        let Some(key) = &self.feature_view else {
            return Ok(());
        };
        if !statement.stage_reads.is_empty() {
            return Err(denied());
        }
        let (db, schema) = self.current();
        let analysis = analyze_parsed(statement, &db, &schema);
        if !analysis.parameters.named.is_empty() || analysis.carries_secret {
            return Err(denied());
        }
        // The statement's one named object other than the relations it reads.
        let target = |kind: ObjectKind| {
            let target = analysis.objects.get(analysis.target?)?;
            let others = analysis.objects.iter().filter(|o| o.kind.is_some()).count();
            (target.kind == Some(kind) && others == 1).then_some(target)
        };
        let table = |o: Option<&ObjectRef>| {
            o.is_some_and(|o| {
                o.name.len() == 3 && in_feature_schema(o) && version_table(&o.name[2], key)
            })
        };
        let permitted = match &statement.statement {
            Statement::Query(_) => analysis.read_only(),
            Statement::Create(create) => match &create.body {
                CreateBody::Schema {
                    clone: None,
                    properties,
                } => {
                    create.if_not_exists
                        && !create.or_replace
                        && properties.is_empty()
                        && target(ObjectKind::Schema)
                            .is_some_and(|o| o.name.len() == 2 && in_feature_schema(o))
                }
                CreateBody::Table(t) => {
                    !create.or_replace
                        && !create.if_not_exists
                        && t.as_query.is_some()
                        && t.clone.is_none()
                        && t.columns.is_empty()
                        && t.primary_key.is_none()
                        && t.partition_by.is_empty()
                        && t.cluster_by.is_empty()
                        && t.properties.is_empty()
                        && table(target(ObjectKind::Table))
                }
                _ => false,
            },
            Statement::Drop(drop) => {
                drop.kind == ObjectKind::Table
                    && drop.if_exists
                    && drop.behavior.is_none()
                    && table(target(ObjectKind::Table))
            }
            _ => false,
        };
        if !permitted {
            return Err(denied());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parser::parse;

    const ID: &str = "0f8e7d6c-5b4a-3928-1706-f5e4d3c2b1a0";
    const KEY: &str = "0f8e7d6c5b4a39281706f5e4d3c2b1a0";

    fn check(session: &LakeSpaceSession, sql: &str) -> Result<()> {
        let stmt = parse(sql).unwrap().remove(0);
        session.check_feature_view_statement(&stmt)
    }

    #[test]
    fn the_key_is_the_compact_id() {
        assert_eq!(feature_view_key(ID).as_deref(), Some(KEY));
        assert_eq!(feature_view_key(KEY).as_deref(), Some(KEY));
        for bad in [
            "",
            "not-a-view",
            "0F8E7D6C5B4A39281706F5E4D3C2B1A0",
            "0f8e7d6c5b4a39281706f5e4d3c2b1a",
            "0f8e-7d6c5b4a39281706f5e4d3c2b1a0",
            "0f8e7d6c5-b4a-3928-1706-f5e4d3c2b1a0",
            "0f8e7d6c5b4a39281706f5e4d3c2b1a0 ",
        ] {
            assert_eq!(feature_view_key(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn an_unconfined_session_is_not_narrowed() {
        let session = LakeSpaceSession::new();
        assert!(session.feature_view().is_none());
        assert!(check(&session, "DROP DATABASE sales").is_ok());
    }

    #[test]
    fn a_build_session_runs_only_the_build_statements_on_its_own_tables() {
        let mut session = LakeSpaceSession::new();
        assert!(session.confine_feature_view("feature_view").is_err());
        session.confine_feature_view(ID).unwrap();
        assert_eq!(session.feature_view(), Some(KEY));
        let table = format!("sales.lakespace_features.fv_{KEY}_v3");
        for sql in [
            "CREATE SCHEMA IF NOT EXISTS sales.lakespace_features".to_string(),
            "CREATE SCHEMA IF NOT EXISTS sales.\"lakespace_features\"".to_string(),
            format!("DROP TABLE IF EXISTS {table}"),
            format!("CREATE TABLE {table} AS SELECT \"id\",\"region\" FROM sales.public.orders"),
            format!("SELECT COUNT(*) FROM {table}"),
            "SELECT id, region FROM sales.public.orders".to_string(),
        ] {
            assert!(check(&session, &sql).is_ok(), "{sql}");
        }
        let other = "fv_ffffffffffffffffffffffffffffffff_v3";
        for sql in [
            "CREATE SCHEMA sales.lakespace_features".to_string(),
            "CREATE SCHEMA IF NOT EXISTS sales.public".to_string(),
            "CREATE OR REPLACE SCHEMA sales.lakespace_features".to_string(),
            "DROP SCHEMA IF EXISTS sales.lakespace_features".to_string(),
            format!("DROP TABLE {table}"),
            format!("DROP TABLE IF EXISTS sales.lakespace_features.{other}"),
            format!("DROP TABLE IF EXISTS sales.public.fv_{KEY}_v3"),
            format!("DROP TABLE IF EXISTS sales.lakespace_features.fv_{KEY}_v0"),
            format!("DROP TABLE IF EXISTS sales.lakespace_features.fv_{KEY}"),
            "DROP TABLE IF EXISTS sales.public.orders".to_string(),
            format!("CREATE OR REPLACE TABLE {table} AS SELECT 1 AS x"),
            format!("CREATE TABLE {table} (x INT)"),
            format!("CREATE TABLE sales.lakespace_features.{other} AS SELECT 1 AS x"),
            "CREATE TABLE sales.public.copy AS SELECT * FROM sales.public.orders".to_string(),
            format!("INSERT INTO {table} SELECT 1"),
            "DELETE FROM sales.public.orders".to_string(),
            "GRANT SELECT ON TABLE sales.public.orders TO ROLE analyst".to_string(),
            "CREATE STAGE sales.public.s".to_string(),
            "USE ROLE admin".to_string(),
        ] {
            assert_eq!(
                check(&session, &sql).unwrap_err().code,
                ErrorCode::PermissionDenied,
                "{sql}"
            );
        }
    }
}
