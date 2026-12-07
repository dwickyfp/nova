//! `SHOW EFFECTIVE ACCESS TO ROLE r ON TABLE t` (grammar/governance.md
//! section 2): what `r` may do with one table, answered by the checks that
//! authorize a statement ([`policy::holds`]) and govern a scan
//! ([`policy::read_access`]). The LakeSpace app shows a role's access from
//! this answer and never decides it again.
//!
//! One row per finding, as `(kind, name, expression)`:
//!
//! - `privilege`: `name` is a table privilege the role holds, granted to it
//!   or a role it inherits, or through ownership;
//! - `read`: `name` is how a scan of the table reads it as the role:
//!   `policy` (the provider's answer), `owner`, `grant` or `refused`;
//! - `row_filter`: the rows the role reads are filtered;
//! - `mask`: `name` is a column the role reads masked.
//!
//! Who may ask is the store's rule for `SHOW GRANTS TO ROLE`: an
//! administrator role, or a role that holds `r`. Only an administrator role
//! reads the filter's and the masks' expressions; anyone else reads `NULL`
//! there, as `EXPLAIN` hides them.

use std::sync::Arc;

use arrow::array::{ArrayRef, RecordBatch, StringArray};
use arrow::datatypes::{DataType, Field, Schema};
use datafusion::logical_expr::{Expr, TableType};
use sqlparser::ast::{Ident, ObjectName};

use crate::ast::folded;
use crate::error::{ErrorCode, LakeSpaceError, Result};

use super::LakeSpaceSession;
use super::policy::{self, Inspection, Privilege, ReadAccess, Securable, TablePolicy};

/// The privileges a role may hold on a table, in the order they are listed.
const TABLE_PRIVILEGES: [Privilege; 8] = [
    Privilege::Select,
    Privilege::Insert,
    Privilege::Update,
    Privilege::Delete,
    Privilege::Alter,
    Privilege::Drop,
    Privilege::Operate,
    Privilege::Ownership,
];

/// `(kind, name, expression)`.
type Finding = (&'static str, Option<String>, Option<String>);

impl LakeSpaceSession {
    pub(super) async fn show_effective_access(
        &self,
        role: &Ident,
        table: &ObjectName,
    ) -> Result<RecordBatch> {
        let actor = self.actor()?;
        let role = folded(role);
        let inspection = self
            .store_grants("SHOW EFFECTIVE ACCESS")?
            .inspection(&role, &actor)
            .await?;
        if inspection == Inspection::Refused {
            return Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                format!("the active role cannot see the access of role {role}"),
            )
            .with_hint("use an administrator role, or a role that holds it"));
        }
        let provider = self.policy.as_deref().ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "SHOW EFFECTIVE ACCESS needs the policy store",
            )
        })?;
        let reference = self.full_name(table)?;
        if self.table_of(&reference).await?.table_type() == TableType::View {
            return Err(LakeSpaceError::new(
                ErrorCode::ObjectNotFound,
                format!("{reference} is a view"),
            )
            .with_hint("name a table"));
        }

        let mut findings: Vec<Finding> = Vec::new();
        let securable = Securable::Table(reference.clone());
        for privilege in TABLE_PRIVILEGES {
            if policy::holds(provider, &role, privilege, &securable).await? {
                findings.push(("privilege", Some(privilege.as_str().to_owned()), None));
            }
        }
        let (read, governed) = match policy::read_access(provider, &reference, &role).await? {
            ReadAccess::Provider(p) => ("policy", p),
            ReadAccess::Owner(p) => ("owner", p),
            ReadAccess::Granted(p) => ("grant", p),
            ReadAccess::Refused => ("refused", TablePolicy::default()),
        };
        findings.push(("read", Some(read.to_owned()), None));
        let shown = |e: &Expr| (inspection == Inspection::Expressions).then(|| e.to_string());
        if let Some(filter) = &governed.row_filter {
            findings.push(("row_filter", None, shown(filter)));
        }
        for (column, mask) in &governed.column_masks {
            findings.push(("mask", Some(column.clone()), shown(mask)));
        }

        let schema = Arc::new(Schema::new(vec![
            Field::new("kind", DataType::Utf8, false),
            Field::new("name", DataType::Utf8, true),
            Field::new("expression", DataType::Utf8, true),
        ]));
        let kinds: ArrayRef = Arc::new(StringArray::from(
            findings.iter().map(|f| f.0).collect::<Vec<_>>(),
        ));
        let names: ArrayRef = Arc::new(StringArray::from(
            findings.iter().map(|f| f.1.clone()).collect::<Vec<_>>(),
        ));
        let expressions: ArrayRef = Arc::new(StringArray::from(
            findings.iter().map(|f| f.2.clone()).collect::<Vec<_>>(),
        ));
        RecordBatch::try_new(schema, vec![kinds, names, expressions])
            .map_err(|e| LakeSpaceError::new(ErrorCode::Internal, e.to_string()))
    }
}
