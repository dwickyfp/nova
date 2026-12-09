//! The governance state the policy engine loads: roles, role grants,
//! privileges, and row access and masking policies with their bindings.
//!
//! It is read from LakeSpace governance statements (governance.md sections 1 to
//! 4), such as the plan the Ranger migration tool writes (ADR-003 D1.6).
//! Loading fails closed: a statement outside the governance subset, a
//! reference to a role or policy that does not exist, a role cycle, or a
//! second policy on the same table or column refuses the whole script, so a
//! partly loaded state never serves a query.
//!
//! Names are compared as LakeSpace stores them: an unquoted name is folded to
//! lowercase by the parser (ADR-002 Q1), a quoted one is kept as written.

use std::collections::{BTreeMap, BTreeSet};

use lakespace_sql::ast::{
    Alter, AlterAction, ColumnChange, Create, CreateBody, CreatePolicy, Grant, GrantTarget,
    Grantee, ObjectKind, Privilege, Scope, Statement, TableAction,
};
use lakespace_sql::error::{ErrorCode, LakeSpaceError, Result};
use sha2::{Digest, Sha256};
use sqlparser::ast::{Ident, ObjectName, ObjectNamePart};

/// The built-in administrator role. It always exists, is never created by a
/// script, and has no privilege that is not granted to it.
pub const ACCOUNTADMIN: &str = "accountadmin";

/// The privilege an owner holds on its object: it may alter and drop it.
pub const OWNERSHIP: &str = "OWNERSHIP";

/// A table's full name: database, schema, table.
pub type TableName = (String, String, String);

/// What a privilege is granted on.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub enum Object {
    Database(String),
    Schema(String, String),
    /// A table or a view.
    Table(TableName),
    Task(TableName),
    DynamicTable(TableName),
    /// The account, for `CREATE CONNECTION` (grammar/governance.md §2).
    Account,
    /// An account-level connection.
    Connection(String),
    /// A stage (grammar/pipelines.md §1).
    Stage(TableName),
    /// A SQL function (grammar/ddl.md §10).
    Function(TableName),
    /// A pipe (grammar/pipelines.md §3).
    Pipe(TableName),
    /// `ALL TABLES IN SCHEMA` or `FUTURE TABLES IN SCHEMA`: every table of the
    /// schema, whenever it was created, as a Ranger table wildcard is.
    TablesIn(String, String),
    /// `ALL VIEWS IN SCHEMA` or `FUTURE VIEWS IN SCHEMA`, read from the
    /// policy store: every view of the schema, whenever it was created.
    ViewsIn(String, String),
    /// `ALL TABLES IN DATABASE` or `FUTURE TABLES IN DATABASE`, read from the
    /// policy store: every table of every schema of the database.
    TablesInDatabase(String),
    /// `ALL VIEWS IN DATABASE` or `FUTURE VIEWS IN DATABASE`, read from the
    /// policy store: every view of every schema of the database.
    ViewsInDatabase(String),
    /// `ALL` or `FUTURE` tasks, stages, pipes, dynamic tables or streams in a
    /// schema (`Some`) or in a whole database (`None`), read from the policy
    /// store: every object of that kind there, whenever it was created.
    KindIn(ScopedKind, String, Option<String>),
}

/// The object kinds an `ALL` or `FUTURE` grant by name covers besides tables
/// and views. Models are not among them: a model grant is stored but grants
/// nothing until models are catalog objects (W5 R2, deferred after W5).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum ScopedKind {
    Task,
    Stage,
    Pipe,
    DynamicTable,
    /// A stream is read as a table (`Object::Table`); `SELECT` on all
    /// streams of a scope reads the streams only ([`Governance::may_read_streams_in`]).
    Stream,
}

/// A row access or masking policy: `CASE WHEN CURRENT_ROLE() ...`.
#[derive(Debug, Clone)]
pub struct Policy {
    pub name: String,
    pub body: CreatePolicy,
}

/// A policy attached to table columns: the policy's parameters bind to
/// `columns` in order.
#[derive(Debug, Clone)]
pub struct Binding {
    pub policy: String,
    pub columns: Vec<String>,
}

/// The loaded governance state.
#[derive(Debug, Clone, Default)]
pub struct Governance {
    roles: BTreeSet<String>,
    /// User to the roles granted to it directly.
    users: BTreeMap<String, BTreeSet<String>>,
    /// Role to the roles granted to it directly (it inherits their privileges).
    inherits: BTreeMap<String, BTreeSet<String>>,
    /// Role to its privileges, by upper-case privilege name.
    privileges: BTreeMap<String, BTreeSet<(String, Object)>>,
    pub(crate) row_policies: BTreeMap<String, Policy>,
    pub(crate) masking_policies: BTreeMap<String, Policy>,
    /// Table to its row access policy.
    pub(crate) row_access: BTreeMap<TableName, Binding>,
    /// Table to column to its masking policy.
    pub(crate) masks: BTreeMap<TableName, BTreeMap<String, Binding>>,
    revision: String,
}

/// A statement or form the policy engine does not load.
fn refused(message: impl Into<String>) -> LakeSpaceError {
    LakeSpaceError::new(ErrorCode::FeatureUnsupported, message)
}

fn missing(message: impl Into<String>) -> LakeSpaceError {
    LakeSpaceError::new(ErrorCode::ObjectNotFound, message)
}

fn exists(message: impl Into<String>) -> LakeSpaceError {
    LakeSpaceError::new(ErrorCode::ObjectExists, message)
}

fn ident(id: &Ident) -> String {
    match id.quote_style {
        None => id.value.to_lowercase(),
        Some(_) => id.value.clone(),
    }
}

fn parts(name: &ObjectName) -> Result<Vec<String>> {
    name.0
        .iter()
        .map(|part| match part {
            ObjectNamePart::Identifier(id) => Ok(ident(id)),
            _ => Err(refused(format!("{name} is not a plain object name"))),
        })
        .collect()
}

fn full_table(name: &ObjectName) -> Result<TableName> {
    match parts(name)?.as_slice() {
        [d, s, t] => Ok((d.clone(), s.clone(), t.clone())),
        _ => Err(refused(format!(
            "{name} must be written database.schema.table"
        ))),
    }
}

fn full_schema(name: &ObjectName) -> Result<(String, String)> {
    match parts(name)?.as_slice() {
        [d, s] => Ok((d.clone(), s.clone())),
        _ => Err(refused(format!("{name} must be written database.schema"))),
    }
}

fn policy_name(name: &ObjectName) -> Result<String> {
    Ok(parts(name)?.join("."))
}

impl Governance {
    /// Loads a governance script. Every statement applies in order; any one
    /// that cannot refuses the script.
    pub fn load(script: &str) -> Result<Governance> {
        let mut g = Governance {
            revision: format!("{:x}", Sha256::digest(script.as_bytes()))[..16].to_owned(),
            ..Governance::default()
        };
        g.roles.insert(ACCOUNTADMIN.to_owned());
        for parsed in lakespace_sql::parse(script)? {
            g.apply(&parsed.statement)
                .map_err(|e| e.at_if_unset(Some(parsed.position)))?;
        }
        Ok(g)
    }

    /// Changes with any change to the script.
    pub fn revision(&self) -> &str {
        &self.revision
    }

    /// The roles and role hierarchy the policy store holds (metadata 0068),
    /// as `(role, roles it inherits directly)`, at store revision
    /// `revision`; no user, privilege or policy. `accountadmin` always
    /// exists. Users are added with [`add_user`](Self::add_user) and
    /// privileges with [`add_privilege`](Self::add_privilege).
    pub fn from_store(
        roles: impl IntoIterator<Item = (String, Vec<String>)>,
        revision: String,
    ) -> Governance {
        let mut g = Governance {
            revision,
            ..Governance::default()
        };
        g.roles.insert(ACCOUNTADMIN.to_owned());
        for (role, inherits) in roles {
            g.roles.insert(role.clone());
            if !inherits.is_empty() {
                g.inherits.entry(role).or_default().extend(inherits);
            }
        }
        g
    }

    /// Adds the row access and masking policies of `statements` (the
    /// policy store's `CREATE ... POLICY` definitions and their attachments
    /// as `ALTER TABLE` statements, metadata 0079). Only those statements
    /// load; a role a branch names need not exist, as in a script.
    pub fn add_policies(&mut self, statements: &str) -> Result<()> {
        for parsed in lakespace_sql::parse(statements)? {
            match &parsed.statement {
                Statement::Create(create)
                    if matches!(
                        create.body,
                        CreateBody::RowAccessPolicy(_) | CreateBody::MaskingPolicy(_)
                    ) =>
                {
                    self.create(create)
                }
                Statement::Alter(alter) => self.alter(alter),
                other => Err(refused(format!(
                    "{} is not a policy statement",
                    other.kind_name()
                ))),
            }
            .map_err(|e| e.at_if_unset(Some(parsed.position)))?;
        }
        Ok(())
    }

    /// The tables with a row access or masking policy.
    pub fn policy_tables(&self) -> BTreeSet<TableName> {
        self.row_access
            .keys()
            .chain(self.masks.keys())
            .cloned()
            .collect()
    }

    /// `user` is granted `roles` directly (the user store, metadata 0065).
    pub fn add_user(&mut self, user: &str, roles: impl IntoIterator<Item = String>) {
        self.users.entry(user.to_owned()).or_default().extend(roles);
    }

    /// `role` holds `privilege` (upper case, as the store and scripts
    /// write it) on `object`.
    pub fn add_privilege(&mut self, role: &str, privilege: &str, object: Object) {
        self.privileges
            .entry(role.to_owned())
            .or_default()
            .insert((privilege.to_owned(), object));
    }

    fn apply(&mut self, statement: &Statement) -> Result<()> {
        match statement {
            Statement::Create(create) => self.create(create),
            Statement::Grant(grant) => self.grant(grant),
            Statement::Alter(alter) => self.alter(alter),
            other => Err(refused(format!(
                "{} is not a statement the policy engine loads",
                other.kind_name()
            ))),
        }
    }

    fn role(&self, id: &Ident) -> Result<String> {
        let name = ident(id);
        if self.roles.contains(&name) {
            Ok(name)
        } else {
            Err(missing(format!("role {name} does not exist")))
        }
    }

    fn create(&mut self, create: &Create) -> Result<()> {
        if create.or_replace {
            return Err(refused(
                "CREATE OR REPLACE is not loaded; drop and create instead",
            ));
        }
        match &create.body {
            CreateBody::Role { .. } => {
                let [name] = parts(&create.name)?.try_into().map_err(|_| {
                    refused(format!("role name {} has more than one part", create.name))
                })?;
                if !self.roles.insert(name.clone()) && !create.if_not_exists {
                    return Err(exists(format!("role {name} already exists")));
                }
                Ok(())
            }
            CreateBody::RowAccessPolicy(body) | CreateBody::MaskingPolicy(body) => {
                let name = policy_name(&create.name)?;
                let masking = matches!(create.body, CreateBody::MaskingPolicy(_));
                let policies = if masking {
                    &mut self.masking_policies
                } else {
                    &mut self.row_policies
                };
                if policies.contains_key(&name) {
                    if create.if_not_exists {
                        return Ok(());
                    }
                    return Err(exists(format!("policy {name} already exists")));
                }
                if masking && body.params.len() != 1 {
                    return Err(refused(format!(
                        "masking policy {name} has {} parameters; one is supported",
                        body.params.len()
                    )));
                }
                if body.params.is_empty() {
                    return Err(refused(format!("policy {name} has no parameters")));
                }
                policies.insert(
                    name.clone(),
                    Policy {
                        name,
                        body: body.clone(),
                    },
                );
                Ok(())
            }
            _ => Err(refused(format!(
                "create {} is not a statement the policy engine loads",
                create.kind().to_string().to_lowercase()
            ))),
        }
    }

    fn grant(&mut self, grant: &Grant) -> Result<()> {
        match grant {
            Grant::Role { role, to } => {
                let granted = self.role(role)?;
                match to {
                    Grantee::User(user) => {
                        self.users.entry(ident(user)).or_default().insert(granted);
                    }
                    Grantee::Role(grantee) => {
                        let grantee = self.role(grantee)?;
                        if self.closure([granted.clone()]).contains(&grantee) {
                            return Err(refused(format!(
                                "granting role {granted} to role {grantee} makes a cycle"
                            )));
                        }
                        self.inherits.entry(grantee).or_default().insert(granted);
                    }
                }
                Ok(())
            }
            Grant::Privileges {
                privileges,
                target,
                role,
                ..
            } => {
                let role = self.role(role)?;
                let object = object(target)?;
                let names: Vec<String> = match privileges {
                    None => vec!["ALL".to_owned()],
                    Some(list) => list
                        .iter()
                        .map(|p| match p {
                            Privilege::Named(n) => n.to_uppercase(),
                            Privilege::Create(kind) => format!("CREATE {kind}").to_uppercase(),
                        })
                        .collect(),
                };
                let held = self.privileges.entry(role).or_default();
                for name in names {
                    held.insert((name, object.clone()));
                }
                Ok(())
            }
            Grant::Ownership {
                target,
                role,
                current_grants,
            } => {
                let role = self.role(role)?;
                let object = object(target)?;
                if matches!(
                    object,
                    Object::TablesIn(..)
                        | Object::ViewsIn(..)
                        | Object::TablesInDatabase(_)
                        | Object::ViewsInDatabase(_)
                        | Object::KindIn(..)
                ) {
                    return Err(refused("ownership is granted on one object at a time"));
                }
                if *current_grants == Some(false) {
                    return Err(refused(
                        "DROP CURRENT GRANTS is not loaded; revoke the grants instead",
                    ));
                }
                // An object has one owner: the grant transfers it.
                let owned = (OWNERSHIP.to_owned(), object);
                for held in self.privileges.values_mut() {
                    held.remove(&owned);
                }
                self.privileges.entry(role).or_default().insert(owned);
                Ok(())
            }
        }
    }

    fn alter(&mut self, alter: &Alter) -> Result<()> {
        let AlterAction::Table(action) = &alter.action else {
            return Err(refused("only ALTER TABLE policy attachments are loaded"));
        };
        if alter.kind != ObjectKind::Table {
            return Err(refused("only ALTER TABLE policy attachments are loaded"));
        }
        let table = full_table(&alter.name)?;
        match action {
            TableAction::AddRowAccessPolicy { policy, columns } => {
                let name = policy_name(policy)?;
                let Some(found) = self.row_policies.get(&name) else {
                    return Err(missing(format!("row access policy {name} does not exist")));
                };
                if columns.len() != found.body.params.len() {
                    return Err(refused(format!(
                        "row access policy {name} takes {} columns, not {}",
                        found.body.params.len(),
                        columns.len()
                    )));
                }
                if self.row_access.contains_key(&table) {
                    return Err(exists(format!(
                        "table {} already has a row access policy",
                        alter.name
                    )));
                }
                self.row_access.insert(
                    table,
                    Binding {
                        policy: name,
                        columns: columns.iter().map(ident).collect(),
                    },
                );
                Ok(())
            }
            TableAction::AlterColumn {
                name: column,
                change: ColumnChange::SetMaskingPolicy(policy),
            } => {
                let name = policy_name(policy)?;
                if !self.masking_policies.contains_key(&name) {
                    return Err(missing(format!("masking policy {name} does not exist")));
                }
                let column = ident(column);
                let masks = self.masks.entry(table).or_default();
                if masks.contains_key(&column) {
                    return Err(exists(format!(
                        "column {column} already has a masking policy"
                    )));
                }
                masks.insert(
                    column.clone(),
                    Binding {
                        policy: name,
                        columns: vec![column],
                    },
                );
                Ok(())
            }
            _ => Err(refused("only ALTER TABLE policy attachments are loaded")),
        }
    }

    /// `roles` and every role they inherit from, transitively.
    pub fn closure(&self, roles: impl IntoIterator<Item = String>) -> BTreeSet<String> {
        let mut seen = BTreeSet::new();
        let mut todo: Vec<String> = roles.into_iter().collect();
        while let Some(role) = todo.pop() {
            if seen.insert(role.clone())
                && let Some(more) = self.inherits.get(&role)
            {
                todo.extend(more.iter().cloned());
            }
        }
        seen
    }

    pub fn role_exists(&self, role: &str) -> bool {
        self.roles.contains(role)
    }

    /// Whether `user` may activate `role`: granted to the user directly or
    /// inherited by a role granted to the user. Exact names only.
    pub fn may_activate(&self, user: &str, role: &str) -> bool {
        self.role_exists(role)
            && self
                .users
                .get(user)
                .is_some_and(|direct| self.closure(direct.iter().cloned()).contains(role))
    }

    pub fn sandbox_roles(&self, role: &str, database: &str) -> Option<Vec<String>> {
        let roles = self.closure([role.to_owned()]);
        if !self.role_exists(role) || roles.iter().any(|r| r.eq_ignore_ascii_case(ACCOUNTADMIN)) {
            return None;
        }
        let confined = roles.iter().all(|r| {
            self.privileges
                .get(r)
                .into_iter()
                .flatten()
                .all(|(_, object)| match object {
                    Object::Database(db)
                    | Object::Schema(db, _)
                    | Object::TablesIn(db, _)
                    | Object::ViewsIn(db, _)
                    | Object::TablesInDatabase(db)
                    | Object::ViewsInDatabase(db)
                    | Object::KindIn(_, db, _)
                    | Object::Table((db, _, _))
                    | Object::Task((db, _, _))
                    | Object::DynamicTable((db, _, _))
                    | Object::Stage((db, _, _))
                    | Object::Function((db, _, _))
                    | Object::Pipe((db, _, _)) => db == database,
                    Object::Account | Object::Connection(_) => false,
                })
        });
        confined.then(|| roles.into_iter().collect())
    }

    /// Whether `role`, through itself or what it inherits, holds `privilege`
    /// (upper case), `ALL` or `OWNERSHIP` on `object`: an object's owner
    /// holds every privilege on it, as in Snowflake (grammar/governance.md).
    /// `ALL` and `OWNERSHIP` are on the object itself; ownership of a schema
    /// gives nothing on its tables.
    pub fn has_privilege(&self, role: &str, privilege: &str, object: &Object) -> bool {
        if !self.role_exists(role) {
            return false;
        }
        self.closure([role.to_owned()]).iter().any(|r| {
            self.privileges.get(r).is_some_and(|held| {
                held.contains(&(privilege.to_owned(), object.clone()))
                    || held.contains(&("ALL".to_owned(), object.clone()))
                    || held.contains(&(OWNERSHIP.to_owned(), object.clone()))
            })
        })
    }

    /// Whether `role` may run DDL that needs `privilege` on `object`, through
    /// itself or what it inherits (the role set its reads use). Every case
    /// needs `USAGE` on the database and the schema. `CREATE` is asked on a
    /// schema and needs `CREATE TABLE` (or `ALL`) on it, or its ownership;
    /// `ALTER`, `DROP`, `OPERATE` (table maintenance, grammar/maintenance.md)
    /// and `OWNERSHIP` are asked on a table and need its ownership: `OPERATE`
    /// is not a grantable table privilege (grammar/governance.md). `INSERT`, `UPDATE`
    /// and `DELETE` are asked on a table and need that privilege on it or on
    /// all tables of its schema, or its ownership. `CREATE` asked on a
    /// database (`CREATE SCHEMA`) needs `USAGE` on the database and
    /// `CREATE SCHEMA` (or `ALL`) on it, or its ownership. `CREATE STAGE`
    /// and `CREATE PIPE` are asked on a schema; `OPERATE` and `MONITOR` on a
    /// pipe need that privilege or its ownership; `USAGE`, `READ` and `WRITE`
    /// on a stage need that privilege or its ownership. `CREATE FUNCTION` is
    /// asked on a schema; `USAGE` on a function (calling it) needs that
    /// privilege or its ownership. Anything else is refused; `IMPERSONATE`
    /// lives in the policy store (metadata 0070).
    pub fn may_ddl(&self, role: &str, privilege: &str, object: &Object) -> bool {
        // Account-level objects: no database or schema to use.
        match (privilege, object) {
            ("CREATE CONNECTION" | "CREATE DATABASE", Object::Account) => {
                return self.has_privilege(role, privilege, object);
            }
            ("USAGE", Object::Connection(_)) => {
                return self.has_privilege(role, privilege, object)
                    || self.has_privilege(role, OWNERSHIP, object);
            }
            ("ALTER" | "DROP" | OWNERSHIP, Object::Connection(_)) => {
                return self.has_privilege(role, OWNERSHIP, object);
            }
            (_, Object::Account | Object::Connection(_)) => return false,
            ("USAGE", Object::Database(_)) => return self.has_privilege(role, privilege, object),
            ("CREATE", Object::Database(_)) => {
                return self.has_privilege(role, "USAGE", object)
                    && (self.has_privilege(role, "CREATE SCHEMA", object)
                        || self.has_privilege(role, OWNERSHIP, object));
            }
            _ => {}
        }
        let (d, s) = match object {
            Object::Schema(d, s) => (d, s),
            Object::Table((d, s, _))
            | Object::Task((d, s, _))
            | Object::DynamicTable((d, s, _))
            | Object::Stage((d, s, _))
            | Object::Function((d, s, _))
            | Object::Pipe((d, s, _)) => (d, s),
            _ => return false,
        };
        let usage = self.has_privilege(role, "USAGE", &Object::Database(d.clone()))
            && self.has_privilege(role, "USAGE", &Object::Schema(d.clone(), s.clone()));
        usage
            && match (privilege, object) {
                // Using the schema itself: USAGE on it and on its database,
                // which `usage` holds.
                ("USAGE", Object::Schema(..)) => true,
                (
                    "CREATE TASK"
                    | "CREATE DYNAMIC TABLE"
                    | "CREATE MODEL"
                    | "CREATE SEMANTIC VIEW"
                    | "CREATE STAGE"
                    | "CREATE FUNCTION"
                    | "CREATE PIPE",
                    Object::Schema(..),
                ) => {
                    self.has_privilege(role, privilege, object)
                        || self.has_privilege(role, OWNERSHIP, object)
                }
                ("SELECT", Object::DynamicTable(_)) => self.held(role, privilege, object),
                // Reading a table, as `may_read`: granted on the table or on
                // all tables of its schema.
                ("SELECT", Object::Table(_)) => {
                    self.has_privilege(role, privilege, object)
                        || self.tables_in_granted(role, privilege, d, s)
                }
                // A stage's files: each privilege on its own, or the stage's
                // ownership.
                ("USAGE" | "READ" | "WRITE", Object::Stage(_)) => {
                    self.held(role, privilege, object)
                        || self.has_privilege(role, OWNERSHIP, object)
                }
                ("ALTER" | "DROP" | OWNERSHIP, Object::Stage(_)) => {
                    self.has_privilege(role, OWNERSHIP, object)
                }
                // Calling a function: USAGE on it, or its ownership.
                ("USAGE", Object::Function(_)) => {
                    self.has_privilege(role, privilege, object)
                        || self.has_privilege(role, OWNERSHIP, object)
                }
                ("DROP" | OWNERSHIP, Object::Function(_)) => {
                    self.has_privilege(role, OWNERSHIP, object)
                }
                (
                    "OPERATE" | "MONITOR",
                    Object::Task(_) | Object::Pipe(_) | Object::DynamicTable(_),
                ) => {
                    self.held(role, privilege, object)
                        || self.has_privilege(role, OWNERSHIP, object)
                }
                (
                    "ALTER" | "DROP" | OWNERSHIP,
                    Object::Task(_) | Object::Pipe(_) | Object::DynamicTable(_),
                ) => self.has_privilege(role, OWNERSHIP, object),
                ("CREATE", Object::Schema(..)) => {
                    self.has_privilege(role, "CREATE TABLE", object)
                        || self.has_privilege(role, OWNERSHIP, object)
                }
                ("ALTER" | "DROP" | "OPERATE" | OWNERSHIP, Object::Table(_)) => {
                    self.has_privilege(role, OWNERSHIP, object)
                }
                // Row changes: granted on the table or on all tables of its
                // schema, or held as the table's owner.
                ("INSERT" | "UPDATE" | "DELETE", Object::Table(_)) => {
                    self.has_privilege(role, privilege, object)
                        || self.tables_in_granted(role, privilege, d, s)
                        || self.has_privilege(role, OWNERSHIP, object)
                }
                _ => false,
            }
    }

    /// The tables with a row access policy or a masking policy.
    pub fn governed_tables(&self) -> BTreeSet<TableName> {
        self.row_access
            .keys()
            .chain(self.masks.keys())
            .cloned()
            .collect()
    }

    /// Whether any role may read `table`.
    pub fn readable_by_any_role(&self, table: &TableName) -> bool {
        self.roles.iter().any(|role| {
            self.may_read(role, table)
                || self.may_ddl(role, "SELECT", &Object::DynamicTable(table.clone()))
        })
    }

    /// Whether `role` may read the views of schema `d.s` through `SELECT` on
    /// all views of the schema: `USAGE` on its database and schema too.
    pub fn may_read_views_in(&self, role: &str, d: &str, s: &str) -> bool {
        self.has_privilege(role, "USAGE", &Object::Database(d.to_owned()))
            && self.has_privilege(role, "USAGE", &Object::Schema(d.to_owned(), s.to_owned()))
            && (self.has_privilege(role, "SELECT", &Object::ViewsIn(d.to_owned(), s.to_owned()))
                || self.has_privilege(role, "SELECT", &Object::ViewsInDatabase(d.to_owned())))
    }

    /// Whether `role` may read the streams of schema `d.s` through `SELECT`
    /// on all streams of the schema or of its database: `USAGE` on its
    /// database and schema too. The caller knows the object is a stream.
    pub fn may_read_streams_in(&self, role: &str, d: &str, s: &str) -> bool {
        self.has_privilege(role, "USAGE", &Object::Database(d.to_owned()))
            && self.has_privilege(role, "USAGE", &Object::Schema(d.to_owned(), s.to_owned()))
            && (self.has_privilege(
                role,
                "SELECT",
                &Object::KindIn(ScopedKind::Stream, d.to_owned(), Some(s.to_owned())),
            ) || self.has_privilege(
                role,
                "SELECT",
                &Object::KindIn(ScopedKind::Stream, d.to_owned(), None),
            ))
    }

    /// Whether `role` may read `table`: `USAGE` on its database and schema,
    /// and `SELECT` on the table or on all tables of its schema.
    pub fn may_read(&self, role: &str, table: &TableName) -> bool {
        let (d, s, _) = table;
        self.has_privilege(role, "USAGE", &Object::Database(d.clone()))
            && self.has_privilege(role, "USAGE", &Object::Schema(d.clone(), s.clone()))
            && (self.has_privilege(role, "SELECT", &Object::Table(table.clone()))
                || self.tables_in_granted(role, "SELECT", d, s))
    }

    /// Whether `role` holds `privilege` on a task, stage, pipe or dynamic
    /// table: granted on the object, or on all objects of its kind in its
    /// schema or database. Ownership is never granted on a scope.
    fn held(&self, role: &str, privilege: &str, object: &Object) -> bool {
        let scoped = match object {
            Object::Task(t) => Some((ScopedKind::Task, t)),
            Object::Stage(t) => Some((ScopedKind::Stage, t)),
            Object::Pipe(t) => Some((ScopedKind::Pipe, t)),
            Object::DynamicTable(t) => Some((ScopedKind::DynamicTable, t)),
            _ => None,
        };
        self.has_privilege(role, privilege, object)
            || scoped.is_some_and(|(kind, (d, s, _))| {
                self.has_privilege(
                    role,
                    privilege,
                    &Object::KindIn(kind, d.clone(), Some(s.clone())),
                ) || self.has_privilege(role, privilege, &Object::KindIn(kind, d.clone(), None))
            })
    }

    /// Whether `role` holds `privilege` on all tables of schema `d.s`, granted
    /// on the schema or on the whole database.
    fn tables_in_granted(&self, role: &str, privilege: &str, d: &str, s: &str) -> bool {
        self.has_privilege(
            role,
            privilege,
            &Object::TablesIn(d.to_owned(), s.to_owned()),
        ) || self.has_privilege(role, privilege, &Object::TablesInDatabase(d.to_owned()))
    }
}

fn object(target: &GrantTarget) -> Result<Object> {
    match target {
        GrantTarget::Object(ObjectKind::Database, name) => match parts(name)?.as_slice() {
            [d] => Ok(Object::Database(d.clone())),
            _ => Err(refused(format!(
                "database name {name} has more than one part"
            ))),
        },
        GrantTarget::Object(ObjectKind::Schema, name) => {
            let (d, s) = full_schema(name)?;
            Ok(Object::Schema(d, s))
        }
        GrantTarget::Object(ObjectKind::DynamicTable, name) => {
            Ok(Object::DynamicTable(full_table(name)?))
        }
        GrantTarget::Object(ObjectKind::Task, name) => Ok(Object::Task(full_table(name)?)),
        GrantTarget::Object(ObjectKind::Stage, name) => Ok(Object::Stage(full_table(name)?)),
        GrantTarget::Object(ObjectKind::Function, name) => Ok(Object::Function(full_table(name)?)),
        GrantTarget::Object(ObjectKind::Pipe, name) => Ok(Object::Pipe(full_table(name)?)),
        GrantTarget::Object(ObjectKind::Connection, name) => match parts(name)?.as_slice() {
            [c] => Ok(Object::Connection(c.clone())),
            _ => Err(refused(format!(
                "connection name {name} has more than one part"
            ))),
        },
        GrantTarget::Account => Ok(Object::Account),
        // Who may act as a user is kept in the policy store (metadata 0070),
        // where the gateway reads it.
        GrantTarget::Object(ObjectKind::User, _) => Err(refused(
            "IMPERSONATE is granted in the policy store, not in a governance script",
        )),
        GrantTarget::Object(ObjectKind::Table | ObjectKind::View, name) => {
            Ok(Object::Table(full_table(name)?))
        }
        GrantTarget::InScope {
            kind,
            scope: Scope::Schema(name),
            ..
        } if kind.iter().all(|k| k.eq_ignore_ascii_case("TABLES")) => {
            let (d, s) = full_schema(name)?;
            Ok(Object::TablesIn(d, s))
        }
        _ => Err(refused(
            "privileges are loaded on the account, databases, schemas, tables, views, \
             connections and all tables in a schema",
        )),
    }
}
