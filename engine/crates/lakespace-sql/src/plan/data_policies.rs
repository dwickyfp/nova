//! Row access and masking policies in the LakeSpace policy store
//! (grammar/governance.md sections 3 and 4, POLICY_STORE.md, W5 R2).
//!
//! `CREATE [OR REPLACE] ROW ACCESS POLICY`, `CREATE [OR REPLACE] MASKING
//! POLICY`, `DROP` of either,
//! `ALTER TABLE ... ADD | DROP ROW ACCESS POLICY` and `ALTER TABLE ... ALTER
//! COLUMN ... SET | UNSET MASKING POLICY` are recorded in the store, as the
//! signed-in user and its active role; the store decides who may (an
//! administrator role). A policy is stored as its `CREATE` statement with its
//! full name, after the frontend checked its body (a `CASE` on
//! `CURRENT_ROLE()`, ADR-002 Q5); policies and tables are named in full,
//! folded as the engine folds names. The gateway compiles them as it
//! compiles the governance script's.

use sqlparser::ast::{Ident, ObjectName, ObjectNamePart};

use crate::ast::{
    Alter, AlterAction, ColumnChange, Create, CreateBody, Drop, ObjectKind, TableAction, folded,
};
use crate::error::{ErrorCode, LakeSpaceError, Result};

use super::LakeSpaceSession;
use super::policy::{PolicyChange, PolicyTable};

/// Whether `alter` attaches or detaches a policy.
pub(super) fn is_policy_attachment(alter: &Alter) -> bool {
    alter.kind == ObjectKind::Table
        && matches!(
            &alter.action,
            AlterAction::Table(
                TableAction::AddRowAccessPolicy { .. }
                    | TableAction::DropRowAccessPolicy(_)
                    | TableAction::AlterColumn {
                        change: ColumnChange::SetMaskingPolicy(_)
                            | ColumnChange::UnsetMaskingPolicy,
                        ..
                    }
            )
        )
}

/// `kind` is a row access or masking policy; `Some(true)` for a mask.
pub(super) fn policy_kind(kind: ObjectKind) -> Option<bool> {
    match kind {
        ObjectKind::RowAccessPolicy => Some(false),
        ObjectKind::MaskingPolicy => Some(true),
        _ => None,
    }
}

fn quoted(part: &str) -> ObjectNamePart {
    ObjectNamePart::Identifier(Ident::with_quote('"', part))
}

impl LakeSpaceSession {
    /// A policy's or table's full name, folded: `database.schema.name`.
    fn full_parts(&self, name: &ObjectName) -> Result<(String, String, String)> {
        let reference = self.full_name(name)?;
        match (reference.catalog(), reference.schema()) {
            (Some(d), Some(s)) => Ok((d.to_owned(), s.to_owned(), reference.table().to_owned())),
            _ => Err(LakeSpaceError::new(
                ErrorCode::SyntaxError,
                format!("{name} must name a database, a schema and an object"),
            )),
        }
    }

    fn policy_name(&self, name: &ObjectName) -> Result<String> {
        let (d, s, p) = self.full_parts(name)?;
        Ok(format!("{d}.{s}.{p}"))
    }

    async fn change_policy(&self, change: PolicyChange) -> Result<()> {
        let actor = self.actor()?;
        self.store_grants("Row access and masking policies")?
            .change_policy(&change, &actor)
            .await
    }

    /// `CREATE [OR REPLACE] [IF NOT EXISTS] ROW ACCESS | MASKING POLICY`.
    /// A replacement keeps where the policy is attached, so a table is never
    /// unfiltered and a column never unmasked while its body changes.
    pub(super) async fn create_data_policy(&self, create: &Create) -> Result<()> {
        let (masking, policy) = match &create.body {
            CreateBody::RowAccessPolicy(p) => (false, p),
            CreateBody::MaskingPolicy(p) => (true, p),
            _ => unreachable!("only policies are created here"),
        };
        let (d, s, p) = self.full_parts(&create.name)?;
        // Stored with its full name, as the engine loads it, as a plain CREATE.
        let mut stored = create.clone();
        stored.or_replace = false;
        stored.if_not_exists = false;
        stored.name = ObjectName(vec![quoted(&d), quoted(&s), quoted(&p)]);
        let name = format!("{d}.{s}.{p}");
        let definition = stored.to_string();
        self.change_policy(if create.or_replace {
            PolicyChange::Replace {
                name,
                masking,
                definition,
                arity: policy.params.len(),
            }
        } else {
            PolicyChange::Create {
                name,
                masking,
                definition,
                if_not_exists: create.if_not_exists,
            }
        })
        .await
    }

    /// `DROP ROW ACCESS | MASKING POLICY [IF EXISTS]`.
    pub(super) async fn drop_data_policy(&self, drop: &Drop) -> Result<()> {
        let masking = policy_kind(drop.kind).expect("only policies are dropped here");
        self.change_policy(PolicyChange::Drop {
            name: self.policy_name(&drop.name)?,
            masking,
            if_exists: drop.if_exists,
        })
        .await
    }

    /// `ALTER TABLE t ADD | DROP ROW ACCESS POLICY` and `ALTER TABLE t ALTER
    /// COLUMN c SET | UNSET MASKING POLICY`.
    pub(super) async fn attach_data_policy(&self, alter: &Alter) -> Result<()> {
        let (database, schema, table) = self.full_parts(&alter.name)?;
        let table = PolicyTable {
            database,
            schema,
            table,
        };
        let AlterAction::Table(action) = &alter.action else {
            unreachable!("only policy attachments are altered here")
        };
        let change = match action {
            TableAction::AddRowAccessPolicy { policy, columns } => {
                if columns.is_empty() {
                    return Err(LakeSpaceError::new(
                        ErrorCode::SyntaxError,
                        "a row access policy reads at least one column",
                    ));
                }
                PolicyChange::Attach {
                    table,
                    column: None,
                    name: self.policy_name(policy)?,
                    bound: columns.iter().map(folded).collect(),
                }
            }
            TableAction::DropRowAccessPolicy(policy) => PolicyChange::Detach {
                table,
                column: None,
                name: Some(self.policy_name(policy)?),
            },
            TableAction::AlterColumn {
                name,
                change: ColumnChange::SetMaskingPolicy(policy),
            } => {
                let column = folded(name);
                PolicyChange::Attach {
                    table,
                    column: Some(column.clone()),
                    name: self.policy_name(policy)?,
                    bound: vec![column],
                }
            }
            TableAction::AlterColumn {
                name,
                change: ColumnChange::UnsetMaskingPolicy,
            } => PolicyChange::Detach {
                table,
                column: Some(folded(name)),
                name: None,
            },
            _ => unreachable!("only policy attachments are altered here"),
        };
        self.change_policy(change).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn alter(sql: &str) -> Alter {
        match crate::parse(sql).unwrap().remove(0).statement {
            crate::ast::Statement::Alter(a) => *a,
            other => panic!("not an ALTER: {other:?}"),
        }
    }

    #[test]
    fn only_policy_actions_are_attachments() {
        assert!(is_policy_attachment(&alter(
            "ALTER TABLE t ADD ROW ACCESS POLICY p ON (a)"
        )));
        assert!(is_policy_attachment(&alter(
            "ALTER TABLE t DROP ROW ACCESS POLICY p"
        )));
        assert!(is_policy_attachment(&alter(
            "ALTER TABLE t ALTER COLUMN c SET MASKING POLICY m"
        )));
        assert!(is_policy_attachment(&alter(
            "ALTER TABLE t ALTER COLUMN c UNSET MASKING POLICY"
        )));
        assert!(!is_policy_attachment(&alter(
            "ALTER TABLE t ALTER COLUMN c SET NOT NULL"
        )));
        assert!(!is_policy_attachment(&alter(
            "ALTER TABLE t CLUSTER BY (a)"
        )));
    }
}
