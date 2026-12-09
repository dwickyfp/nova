//! Statement analysis without running anything (R11, ADR-002): what each
//! statement of a script is, what it may change, which objects it names and
//! which parameters it takes. The gateway serves it as the
//! `AnalyzeStatements` Flight action (`lakespace-analysis/1`), so callers
//! classify SQL with the engine's own parser instead of a second grammar.
//!
//! The analysis reads the parsed statement only: it never resolves an
//! object, so it reveals nothing about what exists (NSQL-VAL-008). Binding
//! against the catalog and the role's policies is the caller's next step.

use std::collections::BTreeSet;
use std::ops::ControlFlow;

use sqlparser::ast::{
    self as upstream, FromTable, MergeAction, ObjectName, ObjectNamePart, Query, SetExpr,
    TableFactor, TableObject, Value, ValueWithSpan, Visit, Visitor,
};

use crate::ast::{
    Alter, AlterAction, ColumnChange, Copy, CopySource, Create, CreateBody, Describe, Grant,
    GrantTarget, Maintenance, ObjectKind, ParsedStatement, Property, PropertyChange, PropertyValue,
    Revoke, Scope, Show, ShowGrants, StageRead, Statement, TableAction, TaskBody, UnloadSource,
    Use, folded,
};
use crate::plan::views::cte_names;

/// What a statement may do, with the field names of the backend's
/// `PlanEffects` so its read-only and confirmation rules read them as they
/// are.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Effects {
    pub reads_data: bool,
    pub writes_data: bool,
    pub deletes_rows: bool,
    pub changes_schema: bool,
    pub changes_security: bool,
    pub external_io: bool,
    pub writes_metadata: bool,
    pub updates_rows: bool,
    pub replaces_data: bool,
    pub drops_objects: bool,
    /// Writes rows out of the engine into files (a stage unload).
    pub exports_data: bool,
}

impl Effects {
    /// The fields in the backend's declaration order.
    pub fn fields(&self) -> [(&'static str, bool); 11] {
        [
            ("reads_data", self.reads_data),
            ("writes_data", self.writes_data),
            ("deletes_rows", self.deletes_rows),
            ("changes_schema", self.changes_schema),
            ("changes_security", self.changes_security),
            ("external_io", self.external_io),
            ("writes_metadata", self.writes_metadata),
            ("updates_rows", self.updates_rows),
            ("replaces_data", self.replaces_data),
            ("drops_objects", self.drops_objects),
            ("exports_data", self.exports_data),
        ]
    }

    /// Whether the statement changes anything: every effect except
    /// `reads_data` and `external_io`, as `PlanEffects.mutates`.
    pub fn mutates(&self) -> bool {
        self.writes_data
            || self.deletes_rows
            || self.changes_schema
            || self.changes_security
            || self.writes_metadata
            || self.updates_rows
            || self.replaces_data
            || self.drops_objects
            || self.exports_data
    }

    fn or(self, o: Effects) -> Effects {
        Effects {
            reads_data: self.reads_data || o.reads_data,
            writes_data: self.writes_data || o.writes_data,
            deletes_rows: self.deletes_rows || o.deletes_rows,
            changes_schema: self.changes_schema || o.changes_schema,
            changes_security: self.changes_security || o.changes_security,
            external_io: self.external_io || o.external_io,
            writes_metadata: self.writes_metadata || o.writes_metadata,
            updates_rows: self.updates_rows || o.updates_rows,
            replaces_data: self.replaces_data || o.replaces_data,
            drops_objects: self.drops_objects || o.drops_objects,
            exports_data: self.exports_data || o.exports_data,
        }
    }
}

const READS: Effects = Effects {
    reads_data: true,
    writes_data: false,
    deletes_rows: false,
    changes_schema: false,
    changes_security: false,
    external_io: false,
    writes_metadata: false,
    updates_rows: false,
    replaces_data: false,
    drops_objects: false,
    exports_data: false,
};
const NONE: Effects = Effects {
    reads_data: false,
    ..READS
};
const SCHEMA: Effects = Effects {
    changes_schema: true,
    ..NONE
};
const SECURITY: Effects = Effects {
    changes_security: true,
    ..NONE
};
const WRITES: Effects = Effects {
    writes_data: true,
    ..NONE
};
const METADATA: Effects = Effects {
    writes_metadata: true,
    ..NONE
};
const DROPS: Effects = Effects {
    drops_objects: true,
    ..NONE
};
const REPLACES: Effects = Effects {
    writes_data: true,
    deletes_rows: true,
    replaces_data: true,
    ..NONE
};
const EXTERNAL: Effects = Effects {
    external_io: true,
    ..NONE
};

/// How a statement uses an object it names.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Access {
    Read,
    Write,
    Create,
    Alter,
    Drop,
    Grant,
    Usage,
    Execute,
}

impl Access {
    pub fn as_str(self) -> &'static str {
        match self {
            Access::Read => "read",
            Access::Write => "write",
            Access::Create => "create",
            Access::Alter => "alter",
            Access::Drop => "drop",
            Access::Grant => "grant",
            Access::Usage => "usage",
            Access::Execute => "execute",
        }
    }
}

/// An object a statement names.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ObjectRef {
    /// `None` for a relation a query reads: a table or a view, which only
    /// binding tells apart.
    pub kind: Option<ObjectKind>,
    /// The name as written.
    pub written: String,
    /// The name it resolves to with the session's current database and
    /// schema: unquoted parts folded to lower case, `[database]`,
    /// `[database, schema]`, `[database, schema, name]` or, for an
    /// account-level object (role, user, connection), `[name]`.
    pub name: Vec<String>,
    pub access: Access,
}

impl ObjectRef {
    /// The kind's name in the analysis format: `relation` when unknown.
    pub fn kind_name(&self) -> String {
        match self.kind {
            None => "relation".into(),
            Some(k) => k.to_string().to_lowercase().replace(' ', "_"),
        }
    }
}

/// The parameters a statement takes.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ParameterUse {
    /// How many positional values it takes: the `?` count, or the highest
    /// `$n`.
    pub positional: usize,
    /// `IDENTIFIER(:name)` names, without the colon, once each, sorted.
    pub named: Vec<String>,
}

/// One statement's analysis.
#[derive(Debug, Clone, PartialEq)]
pub struct StatementAnalysis {
    /// [`Statement::kind_name`].
    pub kind: String,
    pub effects: Effects,
    /// `BEGIN`, `COMMIT`, `ROLLBACK`: outside [`Effects::mutates`].
    pub transaction_control: bool,
    /// `USE` and `ALTER SESSION`: outside [`Effects::mutates`].
    pub session_state: bool,
    pub allowed_in_transaction: bool,
    /// The statement carries a credential (a password or secret property);
    /// a caller must not log or echo its text.
    pub carries_secret: bool,
    /// An unqualified application function awaiting typed worksheet dispatch.
    pub worksheet_app_call: Option<&'static str>,
    pub objects: Vec<ObjectRef>,
    /// The index in `objects` of the object the statement writes, creates,
    /// alters or drops, for lineage.
    pub target: Option<usize>,
    pub parameters: ParameterUse,
}

impl StatementAnalysis {
    /// Reads data and changes nothing (`PlanEffects` read-only rule).
    pub fn read_only(&self) -> bool {
        self.effects.reads_data && !self.effects.mutates()
    }
}

/// Analyses one parsed statement, resolving names in `database`.`schema`.
pub fn analyze(stmt: &Statement, database: &str, schema: &str) -> StatementAnalysis {
    analyze_reading(stmt, &[], database, schema)
}

/// [`analyze`] of a parsed statement: a stage it reads as a table is a
/// stage read, and its `$n` are columns, not parameters.
pub fn analyze_parsed(stmt: &ParsedStatement, database: &str, schema: &str) -> StatementAnalysis {
    analyze_reading(&stmt.statement, &stmt.stage_reads, database, schema)
}

fn analyze_reading(
    stmt: &Statement,
    stage_reads: &[StageRead],
    database: &str,
    schema: &str,
) -> StatementAnalysis {
    let mut a = Analyzer {
        database,
        schema,
        stage_reads,
        reads_stage: false,
        objects: vec![],
        target: None,
        parameters: Parameters::default(),
        secret: false,
    };
    let mut effects = a.statement(stmt);
    if a.reads_stage {
        a.parameters.highest = 0;
        effects.reads_data = true;
    }
    let kind = match stmt {
        Statement::Query(q) => match dml_in(q) {
            Some(inner) => Statement::Dml(Box::new(inner.clone())).kind_name(),
            None => stmt.kind_name(),
        },
        _ => stmt.kind_name(),
    };
    StatementAnalysis {
        kind,
        effects,
        transaction_control: matches!(
            stmt,
            Statement::Begin | Statement::Commit | Statement::Rollback
        ),
        session_state: matches!(stmt, Statement::Use(_) | Statement::AlterSession(_)),
        allowed_in_transaction: stmt.allowed_in_transaction(),
        carries_secret: a.secret,
        worksheet_app_call: a.parameters.app_call,
        objects: a.objects,
        target: a.target,
        parameters: a.parameters.finish(),
    }
}

#[derive(Default)]
struct Parameters {
    app_call: Option<&'static str>,
    question_marks: usize,
    highest: usize,
    named: BTreeSet<String>,
}

impl Parameters {
    fn record_function(&mut self, name: &ObjectName) {
        if let [ObjectNamePart::Identifier(id)] = name.0.as_slice()
            && self.app_call.is_none()
        {
            self.app_call = ["ML_PREDICT", "ML_PREDICT_TABLE", "ML_FORECAST"]
                .into_iter()
                .find(|f| id.value.eq_ignore_ascii_case(f));
        }
    }

    fn finish(self) -> ParameterUse {
        ParameterUse {
            positional: self.question_marks.max(self.highest),
            named: self.named.into_iter().collect(),
        }
    }
}

impl Visitor for Parameters {
    type Break = ();

    fn pre_visit_expr(&mut self, expr: &upstream::Expr) -> ControlFlow<()> {
        if let upstream::Expr::Function(f) = expr {
            self.record_function(&f.name);
        }
        ControlFlow::Continue(())
    }

    fn pre_visit_table_factor(&mut self, table: &TableFactor) -> ControlFlow<()> {
        if let TableFactor::Table {
            name,
            args: Some(_),
            ..
        }
        | TableFactor::Function { name, .. } = table
        {
            self.record_function(name);
        }
        ControlFlow::Continue(())
    }

    fn pre_visit_value(&mut self, value: &ValueWithSpan) -> ControlFlow<()> {
        if let Value::Placeholder(p) = &value.value {
            if p == "?" {
                self.question_marks += 1;
            } else if let Some(n) = p.strip_prefix('$').and_then(|n| n.parse::<usize>().ok()) {
                self.highest = self.highest.max(n);
            } else if let Some(name) = p.strip_prefix(':') {
                self.named.insert(name.to_owned());
            }
        }
        ControlFlow::Continue(())
    }
}

/// The relations a node reads, as written and once each: not the CTEs it
/// defines and not table functions.
fn relations<V: Visit>(node: &V, ctes: &BTreeSet<String>) -> Vec<ObjectName> {
    struct Names<'a> {
        ctes: &'a BTreeSet<String>,
        seen: BTreeSet<String>,
        out: Vec<ObjectName>,
    }
    impl Visitor for Names<'_> {
        type Break = ();
        fn pre_visit_table_factor(&mut self, t: &TableFactor) -> ControlFlow<()> {
            if let TableFactor::Table {
                name, args: None, ..
            } = t
                && !matches!(name.0.as_slice(),
                    [ObjectNamePart::Identifier(i)] if self.ctes.contains(&folded(i)))
                && self.seen.insert(name.to_string())
            {
                self.out.push(name.clone());
            }
            ControlFlow::Continue(())
        }
    }
    let mut n = Names {
        ctes,
        seen: BTreeSet::new(),
        out: vec![],
    };
    let _ = node.visit(&mut n);
    n.out
}

/// The CTE names defined anywhere in a node.
fn ctes_in<V: Visit>(node: &V) -> BTreeSet<String> {
    struct Queries(BTreeSet<String>);
    impl Visitor for Queries {
        type Break = ();
        fn pre_visit_query(&mut self, q: &Query) -> ControlFlow<()> {
            self.0.extend(cte_names(q));
            ControlFlow::Continue(())
        }
    }
    let mut q = Queries(BTreeSet::new());
    let _ = node.visit(&mut q);
    q.0
}

/// Property keys whose value is a credential or a reference to one.
const SECRET_KEYS: [&str; 7] = [
    "PASSWORD",
    "SECRET",
    "TOKEN",
    "PRIVATE_KEY",
    "CREDENTIALS",
    "AWS_SECRET_KEY",
    "AZURE_SAS_TOKEN",
];

fn has_secret(properties: &[Property]) -> bool {
    properties.iter().any(|p| {
        SECRET_KEYS.contains(&p.key.as_str())
            || matches!(&p.value, PropertyValue::Nested(inner) if has_secret(inner))
    })
}

struct Analyzer<'a> {
    database: &'a str,
    schema: &'a str,
    stage_reads: &'a [StageRead],
    /// Whether a stage is read as a table.
    reads_stage: bool,
    objects: Vec<ObjectRef>,
    target: Option<usize>,
    parameters: Parameters,
    secret: bool,
}

impl Analyzer<'_> {
    /// Resolves a name for its kind; see [`ObjectRef::name`].
    fn resolve(&self, kind: Option<ObjectKind>, name: &ObjectName) -> Vec<String> {
        let parts: Vec<String> = name
            .0
            .iter()
            .map(|p| match p {
                ObjectNamePart::Identifier(id) => folded(id),
                other => other.to_string(),
            })
            .collect();
        let (d, s) = (self.database.to_owned(), self.schema.to_owned());
        match kind {
            Some(ObjectKind::Role | ObjectKind::User | ObjectKind::Connection) => parts,
            Some(ObjectKind::Database) => parts,
            Some(ObjectKind::Schema) => match parts.as_slice() {
                [one] => vec![d, one.clone()],
                _ => parts,
            },
            _ => match parts.as_slice() {
                [t] => vec![d, s, t.clone()],
                [sc, t] => vec![d, sc.clone(), t.clone()],
                _ => parts,
            },
        }
    }

    fn object(&mut self, kind: Option<ObjectKind>, name: &ObjectName, access: Access) -> usize {
        if kind.is_none()
            && let [ObjectNamePart::Identifier(i)] = name.0.as_slice()
            && i.quote_style.is_none()
            && let Some(read) = i
                .value
                .strip_prefix(crate::parser::STAGE_PREFIX)
                .and_then(|n| n.parse::<usize>().ok())
                .and_then(|n| self.stage_reads.get(n))
        {
            self.reads_stage = true;
            let stage = read.stage.stage.clone();
            return self.object(Some(ObjectKind::Stage), &stage, Access::Read);
        }
        let resolved = self.resolve(kind, name);
        let written = name.to_string();
        if let Some(i) = self
            .objects
            .iter()
            .position(|o| o.kind == kind && o.name == resolved && o.access == access)
        {
            return i;
        }
        self.objects.push(ObjectRef {
            kind,
            written,
            name: resolved,
            access,
        });
        self.objects.len() - 1
    }

    fn ident(&mut self, kind: ObjectKind, id: &upstream::Ident, access: Access) -> usize {
        self.object(Some(kind), &ObjectName::from(vec![id.clone()]), access)
    }

    fn target(&mut self, kind: Option<ObjectKind>, name: &ObjectName, access: Access) {
        let i = self.object(kind, name, access);
        self.target.get_or_insert(i);
    }

    /// The relations and parameters of an upstream node, read; `except`
    /// is a target already listed with its own access.
    fn reads<V: Visit>(&mut self, node: &V, except: Option<&ObjectName>) {
        let ctes = ctes_in(node);
        for name in relations(node, &ctes) {
            if except.is_some_and(|e| e == &name) {
                continue;
            }
            self.object(None, &name, Access::Read);
        }
        let _ = node.visit(&mut self.parameters);
    }

    fn dml_reads<V: Visit>(
        &mut self,
        node: &V,
        outer: Option<&Query>,
        except: Option<&ObjectName>,
    ) {
        match outer {
            Some(q) => self.reads(q, except),
            None => self.reads(node, except),
        }
    }

    fn statement(&mut self, stmt: &Statement) -> Effects {
        match stmt {
            Statement::Query(q) => match dml_in(q) {
                // `WITH ... DELETE`: the CTEs feed the change.
                Some(inner) => self.dml(inner, Some(q.as_ref())),
                None => {
                    self.reads(q.as_ref(), None);
                    READS
                }
            },
            Statement::Dml(dml) => self.dml(dml, None),
            Statement::InsertByName {
                overwrite,
                table,
                source,
            } => {
                self.target(Some(ObjectKind::Table), table, Access::Write);
                self.reads(source.as_ref(), None);
                let base = READS.or(WRITES);
                if *overwrite { base.or(REPLACES) } else { base }
            }
            Statement::Create(c) => self.create(c),
            Statement::Alter(a) => self.alter(a),
            Statement::Drop(d) => {
                self.target(Some(d.kind), &d.name, Access::Drop);
                security_or_schema(d.kind).or(DROPS)
            }
            Statement::Undrop(u) => {
                self.target(Some(u.kind), &u.name, Access::Create);
                if let Some(to) = &u.rename_to {
                    self.object(Some(u.kind), to, Access::Create);
                }
                security_or_schema(u.kind)
            }
            Statement::Show(s) => {
                self.show(s);
                READS
            }
            Statement::ShowGrants(g) => {
                match g {
                    ShowGrants::On(t) => self.grant_target(t, Access::Read),
                    ShowGrants::ToRole(r) | ShowGrants::OfRole(r) => {
                        self.ident(ObjectKind::Role, r, Access::Read);
                    }
                    ShowGrants::ToUser(u) => {
                        self.ident(ObjectKind::User, u, Access::Read);
                    }
                    ShowGrants::Effective { role, table } => {
                        self.ident(ObjectKind::Role, role, Access::Read);
                        self.object(Some(ObjectKind::Table), table, Access::Read);
                    }
                }
                READS
            }
            Statement::Describe(d) => {
                if let Describe::Object(kind, name) = d {
                    self.object(Some(*kind), name, Access::Read);
                }
                READS
            }
            Statement::Use(u) => {
                match u {
                    Use::Database(n) => {
                        self.object(Some(ObjectKind::Database), n, Access::Usage);
                    }
                    Use::Schema(n) => {
                        self.object(Some(ObjectKind::Schema), n, Access::Usage);
                    }
                    Use::Role(r) => {
                        self.ident(ObjectKind::Role, r, Access::Usage);
                    }
                }
                NONE
            }
            Statement::AlterSession(change) => {
                self.secret |= matches!(change, PropertyChange::Set(p) if has_secret(p));
                NONE
            }
            Statement::AlterAccount(change) => {
                self.secret |= matches!(change, PropertyChange::Set(p) if has_secret(p));
                METADATA
            }
            Statement::Explain(e) => {
                let inner = self.statement(&e.statement);
                if e.analyze {
                    inner.or(READS)
                } else {
                    // Only the plan is shown: every object is read, none
                    // is changed.
                    for o in &mut self.objects {
                        o.access = Access::Read;
                    }
                    self.target = None;
                    READS
                }
            }
            Statement::Begin | Statement::Commit | Statement::Rollback => NONE,
            Statement::Grant(g) => {
                match g {
                    Grant::Privileges { target, role, .. }
                    | Grant::Ownership { target, role, .. } => {
                        self.grant_target(target, Access::Grant);
                        self.ident(ObjectKind::Role, role, Access::Grant);
                    }
                    Grant::Role { role, to } => {
                        self.ident(ObjectKind::Role, role, Access::Grant);
                        self.grantee(to);
                    }
                }
                SECURITY
            }
            Statement::Revoke(r) => {
                match r {
                    Revoke::Privileges { target, role, .. } => {
                        self.grant_target(target, Access::Grant);
                        self.ident(ObjectKind::Role, role, Access::Grant);
                    }
                    Revoke::Role { role, from } => {
                        self.ident(ObjectKind::Role, role, Access::Grant);
                        self.grantee(from);
                    }
                }
                SECURITY
            }
            Statement::ExecuteTask(name) => {
                self.target(Some(ObjectKind::Task), name, Access::Execute);
                // The body is stored, not written here: it may read and
                // write anything its owner may.
                READS.or(WRITES).or(METADATA)
            }
            Statement::Copy(c) => self.copy(c),
            Statement::List(files) => {
                self.object(Some(ObjectKind::Stage), &files.stage.stage, Access::Read);
                READS.or(EXTERNAL)
            }
            Statement::Remove(files) => {
                self.target(Some(ObjectKind::Stage), &files.stage.stage, Access::Write);
                EXTERNAL.or(DROPS)
            }
            Statement::Get(stage) => {
                self.object(Some(ObjectKind::Stage), &stage.stage, Access::Read);
                READS.or(EXTERNAL)
            }
            Statement::Put(put) => {
                self.target(Some(ObjectKind::Stage), &put.stage.stage, Access::Write);
                WRITES.or(EXTERNAL)
            }
            Statement::CancelQuery(_) => METADATA,
            // The procedure names its schema or view in a string: the app
            // resolves it as the caller. A check or a read changes nothing;
            // a create adds an object to a schema.
            Statement::Call(c) if c.changes_nothing() => READS,
            Statement::Call(_) => SCHEMA.or(READS),
        }
    }

    fn grantee(&mut self, g: &crate::ast::Grantee) {
        match g {
            crate::ast::Grantee::Role(r) => {
                self.ident(ObjectKind::Role, r, Access::Grant);
            }
            crate::ast::Grantee::User(u) => {
                self.ident(ObjectKind::User, u, Access::Grant);
            }
        }
    }

    fn grant_target(&mut self, t: &GrantTarget, access: Access) {
        match t {
            GrantTarget::Object(kind, name) => {
                self.object(Some(*kind), name, access);
            }
            GrantTarget::InScope { scope, .. } => self.scope(scope, access),
            GrantTarget::Account => {}
        }
    }

    fn scope(&mut self, scope: &Scope, access: Access) {
        match scope {
            Scope::Database(n) => {
                self.object(Some(ObjectKind::Database), n, access);
            }
            Scope::Schema(n) => {
                self.object(Some(ObjectKind::Schema), n, access);
            }
            Scope::Table(n) => {
                self.object(Some(ObjectKind::Table), n, access);
            }
            Scope::Role(r) => {
                self.ident(ObjectKind::Role, r, access);
            }
            Scope::User(u) => {
                self.ident(ObjectKind::User, u, access);
            }
            Scope::Account | Scope::Session => {}
        }
    }

    fn show(&mut self, s: &Show) {
        if let Some(scope) = &s.scope {
            self.scope(scope, Access::Read);
        }
    }

    /// A DML statement; `outer` is the query whose `WITH` it ends, read in
    /// its place so the CTE definitions count and the CTE names do not.
    fn dml(&mut self, dml: &upstream::Statement, outer: Option<&Query>) -> Effects {
        match dml {
            upstream::Statement::Insert(insert) => {
                let target = match &insert.table {
                    TableObject::TableName(name) => Some(name),
                    _ => None,
                };
                if let Some(name) = target {
                    self.target(Some(ObjectKind::Table), name, Access::Write);
                }
                self.dml_reads(insert, outer, None);
                let mut e = WRITES;
                if insert.source.is_some() {
                    e = e.or(READS);
                }
                if insert.overwrite { e.or(REPLACES) } else { e }
            }
            upstream::Statement::Update(update) => {
                let target = table_name(&update.table.relation);
                if let Some(name) = target {
                    self.target(Some(ObjectKind::Table), name, Access::Write);
                }
                self.dml_reads(update, outer, target);
                Effects {
                    updates_rows: true,
                    ..READS.or(WRITES)
                }
            }
            upstream::Statement::Delete(delete) => {
                let from = match &delete.from {
                    FromTable::WithFromKeyword(t) | FromTable::WithoutKeyword(t) => t,
                };
                let target = from.first().and_then(|t| table_name(&t.relation));
                if let Some(name) = target {
                    self.target(Some(ObjectKind::Table), name, Access::Write);
                }
                self.dml_reads(delete, outer, target);
                Effects {
                    deletes_rows: true,
                    ..READS.or(WRITES)
                }
            }
            upstream::Statement::Merge(merge) => {
                let target = table_name(&merge.table);
                if let Some(name) = target {
                    self.target(Some(ObjectKind::Table), name, Access::Write);
                }
                self.dml_reads(merge, outer, target);
                let mut e = READS.or(WRITES);
                for clause in &merge.clauses {
                    match clause.action {
                        MergeAction::Update(_) => e.updates_rows = true,
                        MergeAction::Delete { .. } => e.deletes_rows = true,
                        _ => {}
                    }
                }
                e
            }
            other => {
                self.dml_reads(other, outer, None);
                READS.or(WRITES)
            }
        }
    }

    fn create(&mut self, c: &Create) -> Effects {
        let kind = c.kind();
        self.target(Some(kind), &c.name, Access::Create);
        let mut e = security_or_schema(kind);
        if c.or_replace {
            e = e.or(DROPS);
            if kind == ObjectKind::Table {
                e = e.or(REPLACES);
            }
        }
        match &c.body {
            CreateBody::Database {
                from_connection,
                properties,
            } => {
                if let Some(conn) = from_connection {
                    self.object(Some(ObjectKind::Connection), conn, Access::Usage);
                }
                self.secret |= has_secret(properties);
            }
            CreateBody::Schema { clone, .. } => {
                if let Some(source) = clone {
                    self.object(Some(ObjectKind::Schema), source, Access::Read);
                    e = e.or(READS).or(WRITES);
                }
            }
            CreateBody::Table(t) => {
                if let Some(q) = &t.as_query {
                    self.reads(q.as_ref(), None);
                    e = e.or(READS).or(WRITES);
                }
                if let Some((source, _)) = &t.clone {
                    self.object(Some(ObjectKind::Table), source, Access::Read);
                    e = e.or(READS).or(WRITES);
                }
            }
            CreateBody::View { query, .. } => {
                // The view's definition names what it reads; creating it
                // reads nothing.
                self.reads(query.as_ref(), None);
            }
            CreateBody::DynamicTable(d) => {
                self.reads(d.query.as_ref(), None);
                e = e.or(READS).or(WRITES);
            }
            CreateBody::Stream { on_table, .. } => {
                self.object(Some(ObjectKind::Table), on_table, Access::Read);
            }
            CreateBody::Task(t) => {
                for after in &t.after {
                    self.object(Some(ObjectKind::Task), after, Access::Usage);
                }
                if let Some((first, rest)) = &t.when {
                    self.object(Some(ObjectKind::Stream), first, Access::Read);
                    for (_, s) in rest {
                        self.object(Some(ObjectKind::Stream), s, Access::Read);
                    }
                }
                e = e.or(METADATA).or(match &t.body {
                    TaskBody::Statement(s) => self.statement(s),
                    TaskBody::Block(all) => {
                        all.iter().fold(NONE, |acc, s| acc.or(self.statement(s)))
                    }
                    TaskBody::Code(_) => READS.or(WRITES),
                });
            }
            CreateBody::Stage { properties } => self.secret |= has_secret(properties),
            CreateBody::Pipe { copy, .. } => {
                e = e.or(self.copy(copy));
            }
            CreateBody::Connection { properties } | CreateBody::User { properties } => {
                self.secret |= has_secret(properties);
            }
            CreateBody::Model { query, .. } => {
                self.reads(query.as_ref(), None);
                e = e.or(READS);
            }
            CreateBody::Role { .. }
            | CreateBody::Function(_)
            | CreateBody::RowAccessPolicy(_)
            | CreateBody::MaskingPolicy(_)
            | CreateBody::Tag { .. } => {}
        }
        e
    }

    fn alter(&mut self, a: &Alter) -> Effects {
        self.target(Some(a.kind), &a.name, Access::Alter);
        let base = security_or_schema(a.kind);
        match &a.action {
            AlterAction::Set(p) => {
                self.secret |= has_secret(p);
                base
            }
            AlterAction::Unset(_) | AlterAction::AddAfter(_) | AlterAction::RemoveAfter(_) => base,
            AlterAction::RenameTo(to) => {
                self.object(Some(a.kind), to, Access::Create);
                base
            }
            AlterAction::SetTags(_)
            | AlterAction::UnsetTags(_)
            | AlterAction::ResetPassword
            | AlterAction::SetSecure
            | AlterAction::UnsetSecure => base.or(SECURITY),
            AlterAction::Resume | AlterAction::ResumeAfter(_) | AlterAction::Suspend => {
                base.or(METADATA)
            }
            AlterAction::Refresh(_) => base.or(READS).or(WRITES),
            AlterAction::Maintenance(m) => match m {
                Maintenance::Optimize { .. } | Maintenance::RewriteManifests => {
                    base.or(WRITES).or(METADATA)
                }
                Maintenance::ExpireSnapshots { .. } | Maintenance::RemoveOrphanFiles { .. } => {
                    base.or(METADATA).or(DROPS)
                }
            },
            AlterAction::Table(t) => match t {
                TableAction::DropColumn { .. } => base.or(DROPS),
                TableAction::SwapWith(other) => {
                    self.object(Some(ObjectKind::Table), other, Access::Alter);
                    base.or(REPLACES)
                }
                TableAction::AddRowAccessPolicy { policy, .. } => {
                    self.object(Some(ObjectKind::RowAccessPolicy), policy, Access::Usage);
                    base.or(SECURITY)
                }
                TableAction::DropRowAccessPolicy(policy) => {
                    self.object(Some(ObjectKind::RowAccessPolicy), policy, Access::Usage);
                    base.or(SECURITY)
                }
                TableAction::AlterColumn { change, .. } => match change {
                    ColumnChange::SetMaskingPolicy(policy) => {
                        self.object(Some(ObjectKind::MaskingPolicy), policy, Access::Usage);
                        base.or(SECURITY)
                    }
                    ColumnChange::UnsetMaskingPolicy => base.or(SECURITY),
                    _ => base,
                },
                TableAction::AddColumn { .. }
                | TableAction::RenameColumn { .. }
                | TableAction::PartitionBy(_)
                | TableAction::ClusterBy(_)
                | TableAction::DropClusterBy => base,
            },
        }
    }

    fn copy(&mut self, c: &Copy) -> Effects {
        match c {
            Copy::Load { table, from, .. } => {
                self.target(Some(ObjectKind::Table), table, Access::Write);
                match from {
                    CopySource::Stage(s) => {
                        self.object(Some(ObjectKind::Stage), &s.stage, Access::Read);
                    }
                    CopySource::Query(q) => self.reads(q.as_ref(), None),
                }
                WRITES.or(EXTERNAL)
            }
            Copy::Unload { stage, from, .. } => {
                self.target(Some(ObjectKind::Stage), &stage.stage, Access::Write);
                match from {
                    UnloadSource::Table(t) => {
                        self.object(Some(ObjectKind::Table), t, Access::Read);
                    }
                    UnloadSource::Query(q) => self.reads(q.as_ref(), None),
                }
                Effects {
                    exports_data: true,
                    ..READS.or(EXTERNAL)
                }
            }
        }
    }
}

/// The change a query ends with (`WITH ... DELETE`), if it is one.
fn dml_in(q: &Query) -> Option<&upstream::Statement> {
    match q.body.as_ref() {
        SetExpr::Insert(s) | SetExpr::Update(s) | SetExpr::Delete(s) | SetExpr::Merge(s) => Some(s),
        _ => None,
    }
}

fn table_name(t: &TableFactor) -> Option<&ObjectName> {
    match t {
        TableFactor::Table { name, .. } => Some(name),
        _ => None,
    }
}

/// Roles, users and governance policies change security; every other kind
/// changes the schema.
fn security_or_schema(kind: ObjectKind) -> Effects {
    match kind {
        ObjectKind::Role
        | ObjectKind::User
        | ObjectKind::RowAccessPolicy
        | ObjectKind::MaskingPolicy
        | ObjectKind::Tag => SECURITY,
        _ => SCHEMA,
    }
}
