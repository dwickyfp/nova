//! Table DDL (grammar/ddl.md §1, §3): `CREATE TABLE`, `ALTER TABLE` and
//! `DROP TABLE`, carried out by the session's [`TableDdl`] hook.
//!
//! The session checks each statement before the hook sees it:
//!
//! - **Privilege first.** `CREATE TABLE` needs `CREATE` on the schema,
//!   `ALTER TABLE` needs `ALTER` or `OWNERSHIP` on the table, and `DROP
//!   TABLE` needs `DROP` or `OWNERSHIP`
//!   ([`PolicyProvider::may`](super::policy::PolicyProvider::may), which
//!   denies by default). A refused role gets `NOVA_PERMISSION_DENIED` and
//!   learns nothing about whether the object exists.
//! - **Only what the hook can keep.** A clause the table format cannot hold
//!   without the Nova object store (`OR REPLACE`, `AS query`, `DEFAULT`,
//!   `PRIMARY KEY`, `CLUSTER BY`, `COMMENT`, `RETENTION`, `VARCHAR(n)`,
//!   `VARIANT`) is `NOVA_FEATURE_UNSUPPORTED`; nothing is dropped silently.
//! - **Type changes.** `SET DATA TYPE` accepts `INT` to `BIGINT`, `REAL` to
//!   `DOUBLE` and wider `DECIMAL` precision at the same scale; any other
//!   change is `NOVA_TYPE_MISMATCH` with a `CREATE TABLE ... AS SELECT` hint.
//!
//! `IF NOT EXISTS` on an existing table and `IF EXISTS` on a missing one do
//! nothing and leave a notice ([`NovaSession::notice`](super::NovaSession::notice)).
//! Each statement is one catalog commit.

use std::fmt::Debug;

use async_trait::async_trait;
use datafusion::common::TableReference;

use crate::ast::{
    Alter, AlterAction, ColumnChange, ColumnDef, Create, CreateBody, Drop, DropBehavior,
    ObjectKind, PartitionTransform, TableAction,
};
use crate::error::{ErrorCode, NovaError, Result};
use crate::types::NovaType;

/// A column of a new table, or one added to a table.
#[derive(Debug, Clone, PartialEq)]
pub struct NewColumn {
    pub name: String,
    pub data_type: NovaType,
    pub nullable: bool,
    pub comment: Option<String>,
}

/// A partition transform of a new table, on a column by name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Partition {
    Identity(String),
    Year(String),
    Month(String),
    Day(String),
    Hour(String),
    Bucket(u32, String),
    Truncate(u32, String),
}

/// A table `CREATE TABLE` defines.
#[derive(Debug, Clone, PartialEq)]
pub struct NewTable {
    pub columns: Vec<NewColumn>,
    pub partition_by: Vec<Partition>,
}

/// One `ALTER TABLE` change.
#[derive(Debug, Clone, PartialEq)]
pub enum TableChange {
    /// A nullable column, added last.
    AddColumn(NewColumn),
    DropColumn(String),
    RenameColumn {
        from: String,
        to: String,
    },
    /// An allowed promotion (checked by the session).
    SetDataType {
        column: String,
        to: NovaType,
    },
    DropNotNull(String),
}

/// Carries out table DDL in the store that holds the tables. The session
/// has authorized the statement and checked its form.
#[async_trait]
pub trait TableDdl: Debug + Send + Sync {
    /// Creates `table`; `NOVA_OBJECT_EXISTS` if it exists.
    async fn create_table(&self, table: &TableReference, definition: &NewTable) -> Result<()>;

    /// Changes `table`; `NOVA_OBJECT_NOT_FOUND` if it does not exist, and
    /// `NOVA_COLUMN_NOT_FOUND` for a column it does not have.
    async fn alter_table(&self, table: &TableReference, change: &TableChange) -> Result<()>;

    /// Drops `table`; `NOVA_OBJECT_NOT_FOUND` if it does not exist.
    async fn drop_table(&self, table: &TableReference) -> Result<()>;
}

/// A table DDL statement, checked and ready for the hook.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Planned {
    Create {
        if_not_exists: bool,
        definition: NewTable,
    },
    Alter {
        if_exists: bool,
        change: TableChange,
    },
    Drop {
        if_exists: bool,
    },
}

fn unsupported(what: &str) -> NovaError {
    NovaError::new(
        ErrorCode::FeatureUnsupported,
        format!("{what} is not served yet"),
    )
}

/// A column name as the catalog keeps it: unquoted names fold to lower case.
pub(crate) fn column_name(id: &sqlparser::ast::Ident) -> String {
    if id.quote_style.is_some() {
        id.value.clone()
    } else {
        id.value.to_lowercase()
    }
}

/// The type a column may have in a table: Nova types the table format holds
/// without losing part of them.
fn storable(t: &NovaType) -> Result<()> {
    match t {
        NovaType::Varchar(Some(_)) => Err(unsupported("a VARCHAR(n) column")
            .with_hint("use VARCHAR; the table format does not keep the length")),
        NovaType::Variant => Err(unsupported("a VARIANT column in a table")),
        NovaType::Array(i) => storable(i),
        NovaType::Map(k, v) => storable(k).and_then(|_| storable(v)),
        NovaType::Struct(fields) => fields.iter().try_for_each(|f| storable(&f.data_type)),
        _ => Ok(()),
    }
}

fn column(c: &ColumnDef) -> Result<NewColumn> {
    if c.default.is_some() {
        return Err(unsupported("a column DEFAULT"));
    }
    if c.masking_policy.is_some() {
        return Err(unsupported("WITH MASKING POLICY"));
    }
    storable(&c.data_type)?;
    Ok(NewColumn {
        name: column_name(&c.name),
        data_type: c.data_type.clone(),
        nullable: !c.not_null,
        comment: c.comment.clone(),
    })
}

fn partition(p: &PartitionTransform) -> Result<Partition> {
    let n = |c| u32::try_from(c).map_err(|_| unsupported("a transform width above 2^32"));
    Ok(match p {
        PartitionTransform::Identity(c) => Partition::Identity(column_name(c)),
        PartitionTransform::Year(c) => Partition::Year(column_name(c)),
        PartitionTransform::Month(c) => Partition::Month(column_name(c)),
        PartitionTransform::Day(c) => Partition::Day(column_name(c)),
        PartitionTransform::Hour(c) => Partition::Hour(column_name(c)),
        PartitionTransform::Bucket(k, c) => Partition::Bucket(n(*k)?, column_name(c)),
        PartitionTransform::Truncate(w, c) => Partition::Truncate(n(*w)?, column_name(c)),
    })
}

/// Checks `CREATE TABLE`.
pub(crate) fn plan_create(c: &Create) -> Result<Planned> {
    let CreateBody::Table(t) = &c.body else {
        return Err(unsupported(&format!(
            "CREATE {}",
            c.kind().keywords().join(" ")
        )));
    };
    if c.or_replace {
        return Err(unsupported("CREATE OR REPLACE TABLE"));
    }
    if t.as_query.is_some() {
        return Err(unsupported("CREATE TABLE ... AS SELECT"));
    }
    if t.primary_key.is_some() {
        return Err(unsupported("PRIMARY KEY"));
    }
    if !t.cluster_by.is_empty() {
        return Err(unsupported("CLUSTER BY"));
    }
    if let Some(p) = t.properties.first() {
        return Err(unsupported(&format!("the table property {}", p.key)));
    }
    if t.columns.is_empty() {
        return Err(NovaError::new(
            ErrorCode::SyntaxError,
            "a table needs at least one column",
        ));
    }
    let columns = t.columns.iter().map(column).collect::<Result<Vec<_>>>()?;
    for (i, c) in columns.iter().enumerate() {
        if columns[..i].iter().any(|d| d.name == c.name) {
            return Err(NovaError::new(
                ErrorCode::AmbiguousName,
                format!("column {} is defined twice", c.name),
            ));
        }
    }
    let partition_by = t
        .partition_by
        .iter()
        .map(partition)
        .collect::<Result<Vec<_>>>()?;
    for p in &partition_by {
        let (Partition::Identity(c)
        | Partition::Year(c)
        | Partition::Month(c)
        | Partition::Day(c)
        | Partition::Hour(c)
        | Partition::Bucket(_, c)
        | Partition::Truncate(_, c)) = p;
        if !columns.iter().any(|d| &d.name == c) {
            return Err(NovaError::new(
                ErrorCode::ColumnNotFound,
                format!("the table has no column {c} to partition by"),
            ));
        }
    }
    Ok(Planned::Create {
        if_not_exists: c.if_not_exists,
        definition: NewTable {
            columns,
            partition_by,
        },
    })
}

/// Checks `ALTER TABLE`. `current` is the column's type today, for type
/// changes.
pub(crate) fn plan_alter(a: &Alter, current: Option<&NovaType>) -> Result<Planned> {
    let change = match &a.action {
        AlterAction::Table(TableAction::AddColumn {
            if_not_exists: false,
            column: c,
        }) => {
            let c = column(c)?;
            if !c.nullable {
                return Err(unsupported("adding a NOT NULL column")
                    .with_hint("add the column without NOT NULL"));
            }
            TableChange::AddColumn(c)
        }
        AlterAction::Table(TableAction::AddColumn { .. }) => {
            return Err(unsupported("ADD COLUMN IF NOT EXISTS"));
        }
        AlterAction::Table(TableAction::DropColumn {
            if_exists: false,
            name,
        }) => TableChange::DropColumn(column_name(name)),
        AlterAction::Table(TableAction::DropColumn { .. }) => {
            return Err(unsupported("DROP COLUMN IF EXISTS"));
        }
        AlterAction::Table(TableAction::RenameColumn { from, to }) => TableChange::RenameColumn {
            from: column_name(from),
            to: column_name(to),
        },
        AlterAction::Table(TableAction::AlterColumn { name, change }) => match change {
            ColumnChange::SetDataType(to) => {
                let column = column_name(name);
                if let Some(from) = current {
                    promotable(&column, from, to)?;
                }
                TableChange::SetDataType {
                    column,
                    to: to.clone(),
                }
            }
            ColumnChange::DropNotNull => TableChange::DropNotNull(column_name(name)),
            ColumnChange::SetNotNull => {
                return Err(unsupported("SET NOT NULL")
                    .with_hint("a column can only become nullable in place"));
            }
            _ => return Err(unsupported("this column change")),
        },
        AlterAction::Table(TableAction::PartitionBy(_)) => {
            return Err(unsupported("partition evolution through ALTER TABLE"));
        }
        AlterAction::RenameTo(_) => return Err(unsupported("ALTER TABLE ... RENAME TO")),
        AlterAction::Set(_) | AlterAction::Unset(_) => {
            return Err(unsupported("table properties"));
        }
        _ => return Err(unsupported("this ALTER TABLE action")),
    };
    Ok(Planned::Alter {
        if_exists: a.if_exists,
        change,
    })
}

/// Checks a type change: only the promotions the table format makes
/// without a rewrite.
fn promotable(column: &str, from: &NovaType, to: &NovaType) -> Result<()> {
    let ok = match (from, to) {
        (NovaType::Int, NovaType::BigInt) | (NovaType::Real, NovaType::Double) => true,
        (
            NovaType::Decimal {
                precision: p1,
                scale: s1,
            },
            NovaType::Decimal {
                precision: p2,
                scale: s2,
            },
        ) => s1 == s2 && p2 > p1,
        (NovaType::Date, NovaType::Timestamp { nanos: false }) => {
            return Err(unsupported("changing DATE to TIMESTAMP"));
        }
        _ => from == to,
    };
    if ok {
        return Ok(());
    }
    Err(NovaError::new(
        ErrorCode::TypeMismatch,
        format!("column {column} cannot change from {from} to {to} in place"),
    )
    .with_hint("only INT to BIGINT, REAL to DOUBLE and wider DECIMAL precision change in place; use CREATE TABLE ... AS SELECT for others"))
}

/// Checks `DROP TABLE`.
pub(crate) fn plan_drop(d: &Drop) -> Result<Planned> {
    if d.kind != ObjectKind::Table {
        return Err(unsupported(&format!(
            "DROP {}",
            d.kind.keywords().join(" ")
        )));
    }
    if d.behavior == Some(DropBehavior::Cascade) {
        // No object depends on a table yet, but CASCADE must drop
        // dependents in the same commit; it waits for views.
        return Err(unsupported("DROP TABLE ... CASCADE"));
    }
    Ok(Planned::Drop {
        if_exists: d.if_exists,
    })
}
