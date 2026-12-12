//! The policy-injection hook: row filters and column masks keyed by the
//! active role, applied to every table scan before optimization.
//!
//! The LakeSpace policy engine implements [`PolicyProvider`] against the LakeSpace
//! policy store (row access and masking policies of ADR-002, compiled from
//! their `CASE` on `CURRENT_ROLE()`). The planner applies what it returns:
//!
//! - a row filter becomes a `Filter` directly over the scan;
//! - a column mask replaces the column in a `Projection` over the scan, cast
//!   to the column's type so the plan above keeps its schema.
//!
//! The hook fails closed: a provider error, a missing active role or a
//! policy that cannot be applied fails the query.
//!
//! A policy reads columns by name, so it names each column it was compiled
//! against ([`TablePolicy::bound`]), with the column's Iceberg field ID when
//! the table has one. A scan whose table no longer has that column under
//! that name and ID is refused: a policy never moves onto another column,
//! as it would after `RENAME COLUMN email TO x` and `ADD COLUMN email`,
//! whoever changed the table. A table without field IDs is matched by name
//! only; `ALTER TABLE` refuses to move a bound column there
//! ([`PolicyProvider::bound_columns`]).

use std::collections::BTreeSet;
use std::fmt::Debug;
use std::sync::Arc;

use datafusion::arrow::datatypes::Field;
use datafusion::common::tree_node::{Transformed, TreeNodeRecursion};
use datafusion::common::{Column, Result as DfResult, TableReference, exec_err};
use datafusion::logical_expr::{Cast, Expr, Filter, LogicalPlan, Projection};

use crate::error::{ErrorCode, LakeSpaceError, Result};

use super::semantics::lakespace;

/// What a role may see of one table.
#[derive(Debug, Clone, Default)]
pub struct TablePolicy {
    /// Rows the role may read; rows where it is not `TRUE` are removed.
    pub row_filter: Option<Expr>,
    /// `(column, expression)`: the value the role reads in place of the
    /// column. The expression may read any column of the table.
    pub column_masks: Vec<(String, Expr)>,
    /// Every column the row filter and the masks read or replace, as they
    /// were compiled. A scan where one of them is missing, or has another
    /// field ID, is refused.
    pub bound: Vec<BoundColumn>,
}

/// A column a policy was compiled against.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BoundColumn {
    pub name: String,
    /// The column's Iceberg field ID (Parquet `PARQUET:field_id`), when the
    /// table has field IDs. Without one, the column is matched by name.
    pub field_id: Option<i32>,
}

impl BoundColumn {
    /// `field`, with the field ID its metadata carries.
    pub fn of(field: &Field) -> BoundColumn {
        BoundColumn {
            name: field.name().clone(),
            field_id: field_id(field),
        }
    }
}

/// The Iceberg field ID a field's metadata carries.
pub fn field_id(field: &Field) -> Option<i32> {
    field
        .metadata()
        .get(datafusion::parquet::arrow::PARQUET_FIELD_ID_META_KEY)
        .and_then(|id| id.parse().ok())
}

impl TablePolicy {
    pub fn is_empty(&self) -> bool {
        self.row_filter.is_none() && self.column_masks.is_empty()
    }
}

/// The LakeSpace privilege and policy store as the planner sees it.
/// Implemented by the LakeSpace policy engine; errors fail the statement.
pub trait PolicyProvider: Send + Sync + Debug {
    /// The policies for a table under the active role.
    fn table_policy(&self, table: &TableReference, role: &str) -> Result<TablePolicy>;

    fn dynamic_table_policy(&self, table: &TableReference, _role: &str) -> Result<TablePolicy> {
        Err(refused(table))
    }

    /// Whether `user` may activate `role`: granted directly or through the
    /// role hierarchy. `false` for a role that does not exist.
    fn may_activate(&self, user: &str, role: &str) -> Result<bool>;

    /// Roles whose privileges the active role inherits, when every grant
    /// is confined to this database. An incomplete inventory refuses.
    fn sandbox_roles(&self, _role: &str, _database: &str) -> Result<Option<Vec<String>>> {
        Ok(None)
    }

    /// The revision of the store the answers come from; it changes with
    /// every grant, revoke and policy change.
    fn revision(&self) -> Result<String>;

    /// Whether `role` holds `privilege` on `object`, for DDL
    /// (grammar/governance.md). `CREATE` is asked on a schema; `ALTER`,
    /// `DROP` and `OWNERSHIP` on the object itself, and `OWNERSHIP` also
    /// allows `ALTER` and `DROP`. Unlike reads, it has no answer for every
    /// table: a provider that does not implement it denies all DDL.
    fn may(&self, role: &str, privilege: Privilege, object: &Securable) -> Result<bool> {
        let _ = (role, privilege, object);
        Ok(false)
    }

    /// The policies for a table read by its owner in the policy store
    /// ([`owners`](Self::owners)), which holds every privilege on it
    /// (grammar/governance.md section 2): the planner asks only after
    /// [`table_policy`](Self::table_policy) refused the role and the store
    /// named it the owner. The role still needs what reading needs besides
    /// the table's own grant, and the table's row access and masking
    /// policies apply to it. A provider that does not implement it refuses.
    fn owner_table_policy(&self, table: &TableReference, role: &str) -> Result<TablePolicy> {
        let _ = role;
        Err(refused(table))
    }

    /// The policies for a table `role` may read by a grant held outside
    /// this provider ([`grants`](Self::grants)): the planner asks only after
    /// [`table_policy`](Self::table_policy) refused the role and the grants
    /// answered that it holds `SELECT` (with `USAGE` on the database and
    /// schema). The table's row access and masking policies apply to it. A
    /// provider that does not implement it refuses.
    fn granted_table_policy(&self, table: &TableReference, role: &str) -> Result<TablePolicy> {
        let _ = role;
        Err(refused(table))
    }

    /// Whether `role` holds `IMPERSONATE` on `user` (`GRANT IMPERSONATE ON
    /// USER`, the policy store). A provider that does not know refuses.
    fn may_impersonate(&self, role: &str, user: &str) -> Result<bool> {
        let _ = (role, user);
        Ok(false)
    }

    /// Who owns each object, when ownership lives outside this provider
    /// (the LakeSpace policy store, POLICY_STORE.md). The planner asks it
    /// when [`may`](Self::may) refuses: the object's owner holds `OWNERSHIP`,
    /// and with it `ALTER`, `DROP` and `OPERATE`; a schema's owner also
    /// creates in it, with `USAGE` on the database. `None`: ownership is
    /// only what `may` answers.
    fn owners(&self) -> Option<Arc<dyn OwnerLookup>> {
        None
    }

    /// Privileges granted outside this provider (the LakeSpace policy
    /// store, POLICY_STORE.md). The planner asks it when [`may`](Self::may)
    /// refuses. `None`: privileges are only what `may` answers.
    fn grants(&self) -> Option<Arc<dyn GrantLookup>> {
        None
    }

    /// The columns of `table` any row access or masking policy reads, under
    /// every role. `ALTER TABLE` refuses to rename, drop or retype them
    /// until the policy is unset.
    fn bound_columns(&self, table: &TableReference) -> Result<Vec<String>> {
        let _ = table;
        Ok(vec![])
    }
}

/// The owner of each object, by name; the store keys owners by the object
/// catalog's object ID, so a dropped object's owner never passes to a new
/// object of the same name.
#[async_trait::async_trait]
pub trait OwnerLookup: Send + Sync + Debug {
    /// The role that owns the live `object`, `None` when it has no owner
    /// (or no record). An error fails the statement: an unreachable store
    /// grants nothing.
    async fn owner(&self, object: &Securable) -> Result<Option<String>>;

    async fn only_owns_in(&self, _roles: &[String], _database: &str) -> Result<bool> {
        Ok(false)
    }

    /// `GRANT OWNERSHIP`: makes `role` the owner of the live `object` in
    /// the store, which stays the authority, as `actor` (the signed-in user
    /// and active role, which the store checks again). With `drop_grants`
    /// (`DROP CURRENT GRANTS`) the privileges granted on the object are
    /// removed in the same store transaction. A lookup that only reads
    /// refuses.
    async fn transfer(
        &self,
        object: &Securable,
        role: &str,
        actor: &Actor,
        drop_grants: bool,
    ) -> Result<()> {
        let _ = (object, role, actor, drop_grants);
        Err(LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            "GRANT OWNERSHIP needs the policy store",
        ))
    }

    /// [`transfer`](Self::transfer) of the engine catalog object of `kind`,
    /// which also publishes the new owner to the catalog.
    async fn transfer_catalog_object(
        &self,
        kind: crate::ast::ObjectKind,
        object: &Securable,
        role: &str,
        actor: &Actor,
        drop_grants: bool,
    ) -> Result<()> {
        let _ = (kind, object, role, actor, drop_grants);
        Err(LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            "GRANT OWNERSHIP needs a writable engine object catalog and policy store",
        ))
    }
}

/// Privileges held in a store that keys grants on one object by the object
/// catalog's object ID, so a dropped object's grants never pass to a new
/// object of the same name.
#[async_trait::async_trait]
pub trait GrantLookup: Send + Sync + Debug {
    /// Whether `role`, through itself or the roles it inherits, holds
    /// `privilege` on the live `object` with what DDL needs besides (as
    /// [`PolicyProvider::may`] answers). An error fails the statement: a
    /// store that cannot answer grants nothing.
    async fn may(&self, role: &str, privilege: Privilege, object: &Securable) -> Result<bool>;

    /// What `actor` may see of what `role` may do (`SHOW EFFECTIVE ACCESS`):
    /// as for `SHOW GRANTS TO ROLE`, an administrator role or a role that
    /// holds `role` may ask, and only an administrator role reads the
    /// policies' expressions. A store that does not know refuses.
    async fn inspection(&self, role: &str, actor: &Actor) -> Result<Inspection> {
        let _ = (role, actor);
        Ok(Inspection::Refused)
    }

    /// Whether `role`, which owns `table` in the policy store, may read it:
    /// `USAGE` on its database and schema, as these grants hold them. `None`
    /// leaves the answer to [`PolicyProvider::owner_table_policy`], which
    /// checks `USAGE` in the provider's own grants (a governance script). An
    /// error fails the statement.
    async fn owner_may_read(&self, role: &str, table: &TableReference) -> Result<Option<bool>> {
        let _ = (role, table);
        Ok(None)
    }

    /// Records `change` as `actor`. The store checks who may: an
    /// administrator role, the object's owner or a holder of the privilege
    /// with grant option on one object, an administrator role by name. A
    /// store that cannot record changes refuses.
    async fn change(&self, change: &PrivilegeChange, actor: &Actor) -> Result<()> {
        let _ = (change, actor);
        Err(LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            "GRANT and REVOKE of privileges need the policy store",
        ))
    }

    /// Grants `role`, the active role of `actor` that just created the
    /// internal `database`, `USAGE` and `CREATE SCHEMA` on it. The store
    /// checks who may: `actor`'s active role is `role` and holds `CREATE
    /// DATABASE` on the account, and nothing is granted on `database` yet. A
    /// store that cannot record changes refuses.
    async fn grant_database_creator(
        &self,
        database: &str,
        role: &str,
        actor: &Actor,
    ) -> Result<()> {
        let _ = (database, role, actor);
        Err(LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            "a database creator's grants need the policy store",
        ))
    }

    /// `GRANT ROLE` or `REVOKE ROLE` as `actor`: the role hierarchy, or a
    /// user's roles. The store checks who may (an administrator role) and
    /// guards `accountadmin`; the next statement sees the change. A store
    /// that cannot record changes refuses.
    async fn change_role(&self, change: &RoleChange, actor: &Actor) -> Result<()> {
        let _ = (change, actor);
        Err(LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            "GRANT ROLE and REVOKE ROLE need the policy store",
        ))
    }

    /// `CREATE ROLE` or `DROP ROLE` as `actor`. The store checks who may (an
    /// administrator role), never drops `accountadmin` or a role a user
    /// holds, records the users whose sessions lose a dropped role, and
    /// answers what changed; the next statement sees it. A store that cannot
    /// record changes refuses.
    async fn define_role(&self, change: &RoleDefinition, actor: &Actor) -> Result<RoleDefined> {
        let _ = (change, actor);
        Err(LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            "CREATE ROLE and DROP ROLE need the policy store",
        ))
    }

    /// Removes the grants by name on the internal `database` (on it, and on
    /// `ALL` and `FUTURE` objects in it) as `actor`, before `DROP DATABASE`
    /// drops it. The store checks who may (an administrator role or a holder
    /// of `CREATE SCHEMA` on the database) and refuses while a row access or
    /// masking policy is defined in it or attached to one of its tables. A
    /// store that cannot record changes refuses.
    async fn drop_database_grants(&self, database: &str, actor: &Actor) -> Result<()> {
        let _ = (database, actor);
        Err(LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            "DROP DATABASE needs the policy store",
        ))
    }

    /// Reads the grants again after a change made elsewhere in the store
    /// (`GRANT OWNERSHIP ... DROP CURRENT GRANTS`), so the next statement
    /// sees it. A lookup without a snapshot has nothing to read.
    async fn reload(&self) {}

    /// Records a change to a row access or masking policy, or to where one
    /// is attached, as `actor`. The store checks who may: an administrator
    /// role. A store that cannot record changes refuses.
    async fn change_policy(&self, change: &PolicyChange, actor: &Actor) -> Result<()> {
        let _ = (change, actor);
        Err(LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            "row access and masking policies need the policy store",
        ))
    }

    /// The privileges granted to `role` directly, with the live names of the
    /// objects they are on (`SHOW GRANTS TO ROLE`), as `actor` may see them:
    /// an administrator role, or a role that holds `role`. A grant on an
    /// object that no longer exists is left out.
    /// The roles `actor` may see (`SHOW ROLES`), sorted by name: every role
    /// for an administrator role, otherwise the roles the user holds and its
    /// active role, with every role these inherit, as the app's role list
    /// shows them (policy_store_session_roles, 0122).
    async fn roles(&self, actor: &Actor) -> Result<Vec<RoleRow>> {
        let _ = actor;
        Err(LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            "SHOW ROLES needs the policy store",
        ))
    }

    async fn grants_to(&self, role: &str, actor: &Actor) -> Result<Vec<GrantRow>> {
        let _ = (role, actor);
        Err(LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            "SHOW GRANTS TO ROLE needs the policy store",
        ))
    }
}

/// What an actor may see of a role's access ([`GrantLookup::inspection`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Inspection {
    /// Nothing: the statement is refused.
    Refused,
    /// The privileges, how the role reads the table, whether its rows are
    /// filtered and which columns are masked, without the expressions.
    Effects,
    /// The effects with the row filter's and the masks' expressions.
    Expressions,
}

/// One role, as `SHOW ROLES` lists it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoleRow {
    /// As the store names it: lower case.
    pub name: String,
    pub comment: Option<String>,
    /// A role that comes with LakeSpace (`accountadmin` among them).
    pub built_in: bool,
    /// The roles it inherits directly, sorted.
    pub inherits: Vec<String>,
}

/// One privilege granted to a role, as `SHOW GRANTS TO ROLE` lists it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GrantRow {
    pub privilege: String,
    /// `account`, `database`, an object kind (`schema`, `table`,
    /// `dynamic_table`, ...), or `all <kind>` / `future <kind>` for a grant on
    /// the objects of a kind in a database or schema.
    pub granted_on: String,
    pub database: Option<String>,
    pub schema: Option<String>,
    /// The object's name; `None` for a database, a schema or a scope.
    pub name: Option<String>,
    pub grant_option: bool,
    pub grantee: String,
}

/// A table a policy is attached to, by its full folded name.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct PolicyTable {
    pub database: String,
    pub schema: String,
    pub table: String,
}

/// One change to a row access or masking policy, as the policy store
/// records it. Names are full (`database.schema.name`) and folded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PolicyChange {
    /// `CREATE [IF NOT EXISTS] ROW ACCESS | MASKING POLICY`; `definition`
    /// is the statement with the policy's full name.
    Create {
        name: String,
        masking: bool,
        definition: String,
        if_not_exists: bool,
    },
    /// `CREATE OR REPLACE ROW ACCESS | MASKING POLICY`: the policy's body
    /// changes in one store transaction and its attachments stay. `arity`
    /// is the number of parameters, which every attachment must still bind.
    Replace {
        name: String,
        masking: bool,
        definition: String,
        arity: usize,
    },
    /// `DROP ROW ACCESS | MASKING POLICY [IF EXISTS]`.
    Drop {
        name: String,
        masking: bool,
        if_exists: bool,
    },
    /// `ADD ROW ACCESS POLICY name ON (bound)` (`column` is `None`) or
    /// `ALTER COLUMN column SET MASKING POLICY name`.
    Attach {
        table: PolicyTable,
        column: Option<String>,
        name: String,
        bound: Vec<String>,
    },
    /// `DROP ROW ACCESS POLICY name` (`column` is `None`) or `ALTER COLUMN
    /// column UNSET MASKING POLICY` (`name` is `None`).
    Detach {
        table: PolicyTable,
        column: Option<String>,
        name: Option<String>,
    },
}

/// One `GRANT` or `REVOKE` of privileges, as the policy store records it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrivilegeChange {
    /// `GRANT`, or `REVOKE`.
    pub grant: bool,
    /// `WITH GRANT OPTION` on a grant; `GRANT OPTION FOR` on a revoke, which
    /// keeps the privilege and removes only the option.
    pub grant_option: bool,
    /// As the store names them: `SELECT`, `CREATE TABLE`, `ALL`.
    pub privileges: Vec<String>,
    pub on: GrantOn,
    pub role: String,
}

/// One `GRANT ROLE` or `REVOKE ROLE`, as the policy store records it. Names
/// are folded as the session folds them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoleChange {
    /// `GRANT`, or `REVOKE`.
    pub grant: bool,
    /// The role granted or revoked.
    pub role: String,
    pub grantee: RoleGrantee,
}

/// One `CREATE ROLE` or `DROP ROLE`, as the policy store records it. The
/// name is folded to lower case, as the store keeps role names.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RoleDefinition {
    /// `CREATE ROLE role [COMMENT = 'comment']`.
    Create {
        role: String,
        comment: Option<String>,
    },
    /// `DROP ROLE role`.
    Drop { role: String },
}

/// What a [`RoleDefinition`] changed in the store.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RoleDefined {
    Created,
    /// A role of that name exists; nothing changed.
    Exists,
    Dropped,
    /// No role of that name exists; nothing changed.
    Missing,
}

/// Who a role is granted to: a role, which inherits it, or a user.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RoleGrantee {
    Role(String),
    User(String),
}

/// What a privilege is granted on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GrantOn {
    Account,
    Database(String),
    /// One catalog object; `kind` is the store's kind name (`table`,
    /// `dynamic_table`, ...). The store keys the grant by its object ID.
    Object {
        kind: &'static str,
        object: Securable,
    },
    /// `ALL` (`future` false) or `FUTURE` objects of `kind` in a database,
    /// or in a schema of it.
    Scope {
        future: bool,
        kind: &'static str,
        database: String,
        schema: Option<String>,
    },
}

/// Who changes ownership: the signed-in user and its active role.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Actor {
    pub user: String,
    pub role: String,
}

/// A privilege DDL needs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Privilege {
    Create,
    CreateTask,
    CreateDynamicTable,
    /// Create an ML model in a schema; models are trained by the LakeSpace app.
    CreateModel,
    /// Create a semantic view in a schema; semantic views are kept by the
    /// LakeSpace app.
    CreateSemanticView,
    Select,
    Monitor,
    Alter,
    Drop,
    /// Run maintenance on a table (grammar/maintenance.md).
    Operate,
    Ownership,
    /// Add rows to a table (`INSERT`).
    Insert,
    /// Change matched rows of a table.
    Update,
    /// Remove rows from a table (`INSERT OVERWRITE` removes every row).
    Delete,
    /// Create a connection, on the account (grammar/governance.md §2).
    CreateConnection,
    CreateDatabase,
    /// Use a connection, or see a stage (grammar/governance.md §2).
    Usage,
    /// Read a stage's files (grammar/pipelines.md §1).
    Read,
    /// Write or remove a stage's files.
    Write,
    /// Create a stage, on a schema.
    CreateStage,
    /// Create a SQL function, on a schema (ddl.md §10).
    CreateFunction,
    /// Create a pipe, on a schema (grammar/pipelines.md §3).
    CreatePipe,
}

impl Privilege {
    pub fn as_str(self) -> &'static str {
        match self {
            Privilege::Create => "CREATE",
            Privilege::CreateDynamicTable => "CREATE DYNAMIC TABLE",
            Privilege::CreateModel => "CREATE MODEL",
            Privilege::CreateSemanticView => "CREATE SEMANTIC VIEW",
            Privilege::Select => "SELECT",
            Privilege::CreateTask => "CREATE TASK",
            Privilege::Monitor => "MONITOR",
            Privilege::Alter => "ALTER",
            Privilege::Drop => "DROP",
            Privilege::Operate => "OPERATE",
            Privilege::Ownership => "OWNERSHIP",
            Privilege::Insert => "INSERT",
            Privilege::Delete => "DELETE",
            Privilege::Update => "UPDATE",
            Privilege::CreateDatabase => "CREATE DATABASE",
            Privilege::CreateConnection => "CREATE CONNECTION",
            Privilege::Usage => "USAGE",
            Privilege::Read => "READ",
            Privilege::Write => "WRITE",
            Privilege::CreateStage => "CREATE STAGE",
            Privilege::CreateFunction => "CREATE FUNCTION",
            Privilege::CreatePipe => "CREATE PIPE",
        }
    }
}

/// What a privilege is held on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Securable {
    /// A database.
    Database(String),
    /// `database.schema`.
    Schema {
        database: String,
        schema: String,
    },
    /// A table by its full name.
    Table(TableReference),
    Task(TableReference),
    /// A pipe by its full name.
    Pipe(TableReference),
    DynamicTable(TableReference),
    /// The account, for account-level privileges (`CREATE CONNECTION`).
    Account,
    /// An account-level connection, by its one-part name.
    Connection(String),
    /// A stage by its full name.
    Stage(TableReference),
    /// A SQL function by its full name: `USAGE` calls it (ddl.md §10).
    Function(TableReference),
}

impl std::fmt::Display for Securable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Securable::Database(database) => write!(f, "database {database}"),
            Securable::Schema { database, schema } => write!(f, "schema {database}.{schema}"),
            Securable::Table(t) => write!(f, "table {t}"),
            Securable::DynamicTable(t) => write!(f, "dynamic table {t}"),
            Securable::Task(t) => write!(f, "task {t}"),
            Securable::Pipe(p) => write!(f, "pipe {p}"),
            Securable::Account => write!(f, "the account"),
            Securable::Connection(c) => write!(f, "connection {c}"),
            Securable::Stage(s) => write!(f, "stage {s}"),
            Securable::Function(s) => write!(f, "function {s}"),
        }
    }
}

fn refused(table: &TableReference) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::PermissionDenied,
        format!("the access policy for table {table} cannot be applied"),
    )
}

/// `provider` for one statement, with the tables the active role owns or is
/// granted `SELECT` on in the policy store ([`owned_reads`]): a table it is
/// refused but owns is read through [`PolicyProvider::owner_table_policy`],
/// and one it is granted through [`PolicyProvider::granted_table_policy`].
#[derive(Debug)]
pub(crate) struct OwnedReads<'a> {
    inner: &'a dyn PolicyProvider,
    owned: BTreeSet<TableReference>,
    granted: BTreeSet<TableReference>,
}

impl PolicyProvider for OwnedReads<'_> {
    fn table_policy(&self, table: &TableReference, role: &str) -> Result<TablePolicy> {
        match self.inner.table_policy(table, role) {
            Err(e) if e.code == ErrorCode::PermissionDenied && self.owned.contains(table) => {
                self.inner.owner_table_policy(table, role)
            }
            Err(e) if e.code == ErrorCode::PermissionDenied && self.granted.contains(table) => {
                self.inner.granted_table_policy(table, role)
            }
            answer => answer,
        }
    }

    fn granted_table_policy(&self, table: &TableReference, role: &str) -> Result<TablePolicy> {
        self.inner.granted_table_policy(table, role)
    }

    fn dynamic_table_policy(&self, table: &TableReference, role: &str) -> Result<TablePolicy> {
        self.inner.dynamic_table_policy(table, role)
    }

    fn may_activate(&self, user: &str, role: &str) -> Result<bool> {
        self.inner.may_activate(user, role)
    }

    fn revision(&self) -> Result<String> {
        self.inner.revision()
    }

    fn may(&self, role: &str, privilege: Privilege, object: &Securable) -> Result<bool> {
        self.inner.may(role, privilege, object)
    }

    fn owner_table_policy(&self, table: &TableReference, role: &str) -> Result<TablePolicy> {
        self.inner.owner_table_policy(table, role)
    }

    fn owners(&self) -> Option<Arc<dyn OwnerLookup>> {
        self.inner.owners()
    }

    fn grants(&self) -> Option<Arc<dyn GrantLookup>> {
        self.inner.grants()
    }

    fn bound_columns(&self, table: &TableReference) -> Result<Vec<String>> {
        self.inner.bound_columns(table)
    }
}

/// The tables `plan` scans that `role` is refused by `provider` but owns in
/// its [`owners`](PolicyProvider::owners) or is granted `SELECT` on in its
/// [`grants`](PolicyProvider::grants), as `provider` for this statement.
/// The store is asked only for refused tables; an unreachable store fails
/// the statement.
pub(crate) async fn owned_reads<'a>(
    plan: &LogicalPlan,
    provider: &'a dyn PolicyProvider,
    role: &str,
    current: (&str, &str),
) -> Result<OwnedReads<'a>> {
    let mut owned = BTreeSet::new();
    let mut granted = BTreeSet::new();
    let owners = provider.owners();
    let grants = provider.grants();
    if owners.is_some() || grants.is_some() {
        let mut scanned = BTreeSet::new();
        plan.apply_with_subqueries(|node| {
            if let LogicalPlan::TableScan(scan) = node {
                let plain = datafusion::datasource::source_as_provider(&scan.source)
                    .ok()
                    .is_some_and(|p| {
                        !super::discovery::Information::is(p.as_ref())
                            && !super::stage_reads::StagedFiles::is(p.as_ref())
                            && p.downcast_ref::<super::materialized::PublishedTable>()
                                .is_none()
                    });
                if plain {
                    let resolved = scan.table_name.clone().resolve(current.0, current.1);
                    scanned.insert(TableReference::full(
                        resolved.catalog,
                        resolved.schema,
                        resolved.table,
                    ));
                }
            }
            Ok(TreeNodeRecursion::Continue)
        })
        .map_err(super::engine_error)?;
        for table in scanned {
            let refused = matches!(
                provider.table_policy(&table, role),
                Err(e) if e.code == ErrorCode::PermissionDenied
            );
            if !refused {
                continue;
            }
            match store_read(owners.as_ref(), grants.as_ref(), &table, role).await? {
                Some(true) => {
                    owned.insert(table);
                }
                Some(false) => {
                    granted.insert(table);
                }
                None => {}
            }
        }
    }
    Ok(OwnedReads {
        inner: provider,
        owned,
        granted,
    })
}

/// How `role` reads `table` when the provider itself refuses it: as its
/// owner in the store's [`owners`](PolicyProvider::owners) (`Some(true)`),
/// through a `SELECT` grant in its [`grants`](PolicyProvider::grants)
/// (`Some(false)`), or not at all (`None`). An owner without `USAGE` on the
/// table's database and schema reads nothing; a `SELECT` grant would need
/// the same `USAGE`. Owning the schema stands for `USAGE` on it, as the
/// owner holds every privilege on its object.
async fn store_read(
    owners: Option<&Arc<dyn OwnerLookup>>,
    grants: Option<&Arc<dyn GrantLookup>>,
    table: &TableReference,
    role: &str,
) -> Result<Option<bool>> {
    let securable = Securable::Table(table.clone());
    if let Some(owners) = owners
        && owners.owner(&securable).await?.as_deref() == Some(role)
    {
        let mut usage = match grants {
            Some(grants) => grants.owner_may_read(role, table).await?,
            None => None,
        };
        if usage == Some(false)
            && let (Some(database), Some(schema)) = (table.catalog(), table.schema())
            && let Some(grants) = grants
            && owners
                .owner(&Securable::Schema {
                    database: database.to_owned(),
                    schema: schema.to_owned(),
                })
                .await?
                .as_deref()
                == Some(role)
            && grants
                .may(
                    role,
                    Privilege::Usage,
                    &Securable::Database(database.to_owned()),
                )
                .await?
        {
            usage = Some(true);
        }
        return Ok((usage != Some(false)).then_some(true));
    }
    if let Some(grants) = grants
        && grants.may(role, Privilege::Select, &securable).await?
    {
        return Ok(Some(false));
    }
    Ok(None)
}

/// How `role` reads one table, decided as a scan of it is ([`owned_reads`],
/// then [`OwnedReads`]).
#[derive(Debug)]
pub(crate) enum ReadAccess {
    /// Under the policy the provider answers.
    Provider(TablePolicy),
    /// As the table's owner in the policy store.
    Owner(TablePolicy),
    /// Through a `SELECT` grant in the policy store.
    Granted(TablePolicy),
    Refused,
}

/// [`ReadAccess`] of `role` on `table`. An error other than a refusal fails
/// the statement, as it fails a scan.
pub(crate) async fn read_access(
    provider: &dyn PolicyProvider,
    table: &TableReference,
    role: &str,
) -> Result<ReadAccess> {
    match provider.table_policy(table, role) {
        Ok(policy) => return Ok(ReadAccess::Provider(policy)),
        Err(e) if e.code == ErrorCode::PermissionDenied => {}
        Err(e) => return Err(e),
    }
    let (owners, grants) = (provider.owners(), provider.grants());
    let answer = match store_read(owners.as_ref(), grants.as_ref(), table, role).await? {
        Some(true) => provider
            .owner_table_policy(table, role)
            .map(ReadAccess::Owner),
        Some(false) => provider
            .granted_table_policy(table, role)
            .map(ReadAccess::Granted),
        None => return Ok(ReadAccess::Refused),
    };
    match answer {
        Err(e) if e.code == ErrorCode::PermissionDenied => Ok(ReadAccess::Refused),
        answer => answer,
    }
}

/// The policy `role` reads `table` under, decided as a scan of it is
/// ([`read_access`]): the provider's answer, or the table's policies for its
/// owner or a role granted `SELECT` in the policy store. A write, a stream
/// and time travel check their table with it, so a role reads, changes and
/// tracks the tables it owns or is granted in the store alike. A role the
/// store gives nothing keeps the provider's refusal.
pub(crate) async fn read_policy(
    provider: &dyn PolicyProvider,
    table: &TableReference,
    role: &str,
) -> Result<TablePolicy> {
    let refusal = match provider.table_policy(table, role) {
        Ok(policy) => return Ok(policy),
        Err(e) if e.code == ErrorCode::PermissionDenied => e,
        Err(e) => return Err(e),
    };
    let (owners, grants) = (provider.owners(), provider.grants());
    match store_read(owners.as_ref(), grants.as_ref(), table, role).await? {
        Some(true) => provider.owner_table_policy(table, role),
        Some(false) => provider.granted_table_policy(table, role),
        None => Err(refusal),
    }
}

/// Whether `role` holds `privilege` (or `OWNERSHIP`) on `object`, as a
/// statement is authorized: granted by the provider or in its
/// [`grants`](PolicyProvider::grants), or as the object's owner in its
/// [`owners`](PolicyProvider::owners). The owner holds every privilege on
/// its object (grammar/governance.md section 2): the owner of a schema
/// creates in it with `USAGE` on its database, which the schema's ownership
/// does not stand for. No other `CREATE` privilege comes from ownership.
pub(crate) async fn holds(
    provider: &dyn PolicyProvider,
    role: &str,
    privilege: Privilege,
    object: &Securable,
) -> Result<bool> {
    let creating = matches!(
        privilege,
        Privilege::Create
            | Privilege::CreateTask
            | Privilege::CreateDynamicTable
            | Privilege::CreateModel
            | Privilege::CreateSemanticView
            | Privilege::CreateDatabase
            | Privilege::CreateConnection
            | Privilege::CreateStage
            | Privilege::CreateFunction
            | Privilege::CreatePipe
    );
    if provider.may(role, privilege, object)?
        || (!creating && provider.may(role, Privilege::Ownership, object)?)
    {
        return Ok(true);
    }
    if let Some(grants) = provider.grants()
        && grants.may(role, privilege, object).await?
    {
        return Ok(true);
    }
    if let Some(owners) = provider.owners()
        && (!creating || matches!(object, Securable::Schema { .. }))
        && owners.owner(object).await?.as_deref() == Some(role)
    {
        return match object {
            Securable::Schema { database, .. } if creating => {
                database_usage(provider, role, database).await
            }
            _ => Ok(true),
        };
    }
    Ok(false)
}

/// Whether `role` holds `USAGE` on `database`, from the provider or its
/// [`grants`](PolicyProvider::grants). Databases have no owner in the store.
async fn database_usage(provider: &dyn PolicyProvider, role: &str, database: &str) -> Result<bool> {
    let object = Securable::Database(database.to_string());
    if provider.may(role, Privilege::Usage, &object)? {
        return Ok(true);
    }
    match provider.grants() {
        Some(grants) => grants.may(role, Privilege::Usage, &object).await,
        None => Ok(false),
    }
}

/// Wraps each table scan in the plan with its policy. The provider is asked
/// with the table's full `database.schema.table` name, resolved against the
/// session's current database and schema, so a name written `t` or `s.t`
/// cannot stand for another table.
pub(crate) fn apply(
    plan: LogicalPlan,
    provider: &dyn PolicyProvider,
    role: &str,
    current: (&str, &str),
    zone: &str,
) -> Result<LogicalPlan> {
    apply_noting(plan, provider, role, current, zone, &mut vec![])
}

/// [`apply`], also noting each table whose policy is not empty, by its
/// full name, once.
pub(crate) fn apply_noting(
    plan: LogicalPlan,
    provider: &dyn PolicyProvider,
    role: &str,
    current: (&str, &str),
    zone: &str,
    governed: &mut Vec<String>,
) -> Result<LogicalPlan> {
    let mut error: Option<LakeSpaceError> = None;
    let out = plan.transform_up_with_subqueries(|node| {
        let LogicalPlan::TableScan(scan) = &node else {
            // A parent sees the masked columns' nullability.
            return Ok(Transformed::yes(node.recompute_schema()?));
        };
        // An information_schema view holds only the role's own rows, and
        // a stage's files were authorized by the stage's READ.
        let source = datafusion::datasource::source_as_provider(&scan.source).ok();
        if source.as_ref().is_some_and(|p| {
            super::discovery::Information::is(p.as_ref())
                || super::stage_reads::StagedFiles::is(p.as_ref())
        }) {
            return Ok(Transformed::no(node));
        }
        let resolved = scan.table_name.clone().resolve(current.0, current.1);
        let table = TableReference::full(resolved.catalog, resolved.schema, resolved.table);
        let authorized: Result<_> = if let Some(published) = source
            .as_ref()
            .and_then(|p| p.downcast_ref::<super::materialized::PublishedTable>())
        {
            provider
                .dynamic_table_policy(&table, role)
                .and_then(|policy| {
                    let inner = published.authorize(provider, role, zone)?;
                    let mut scan = scan.clone();
                    scan.source = datafusion::datasource::provider_as_source(inner);
                    Ok((LogicalPlan::TableScan(scan), policy, true))
                })
        } else {
            provider
                .table_policy(&table, role)
                .map(|policy| (node, policy, false))
        };
        let (node, policy, changed) = match authorized {
            Ok(p) => p,
            Err(e) => {
                error = Some(e.clone());
                return Err(lakespace(e));
            }
        };
        if policy.is_empty() {
            return Ok(if changed {
                Transformed::yes(node)
            } else {
                Transformed::no(node)
            });
        }
        let name = table.to_string();
        if !governed.contains(&name) {
            governed.push(name);
        }
        match wrap(node, policy) {
            Ok(p) => Ok(Transformed::yes(p)),
            Err(_) => {
                let e = refused(&table);
                error = Some(e.clone());
                Err(lakespace(e))
            }
        }
    });
    match (out, error) {
        (Ok(t), _) => Ok(t.data),
        (Err(_), Some(e)) => Err(e),
        (Err(e), None) => Err(super::engine_error(e)),
    }
}

fn wrap(scan: LogicalPlan, policy: TablePolicy) -> DfResult<LogicalPlan> {
    let schema = scan.schema().clone();
    for bound in &policy.bound {
        let same = schema
            .fields()
            .iter()
            .find(|f| f.name() == &bound.name)
            .is_some_and(|f| bound.field_id.is_none() || field_id(f) == bound.field_id);
        if !same {
            return exec_err!("a column the policy was compiled against changed");
        }
    }
    for (name, _) in &policy.column_masks {
        if schema.fields().iter().all(|f| f.name() != name) {
            return exec_err!("mask for a missing column");
        }
    }
    let mut plan = scan;
    if let Some(filter) = policy.row_filter {
        plan = LogicalPlan::Filter(Filter::try_new(filter, Arc::new(plan))?);
    }
    if !policy.column_masks.is_empty() {
        let exprs = schema
            .iter()
            .map(|(qualifier, field)| {
                let name = field.name();
                match policy.column_masks.iter().find(|(c, _)| c == name) {
                    Some((_, mask)) => {
                        Expr::Cast(Cast::new(Box::new(mask.clone()), field.data_type().clone()))
                            .alias_qualified(qualifier.cloned(), name)
                    }
                    None => Expr::Column(Column::new(qualifier.cloned(), name)),
                }
            })
            .collect();
        plan = LogicalPlan::Projection(Projection::try_new(exprs, Arc::new(plan))?);
    }
    Ok(plan)
}
