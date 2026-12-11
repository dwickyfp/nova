//! The admission validator (ADR-002 §6.3).
//!
//! Runs on every parsed statement before name resolution, authorization or
//! planning. It is an allowlist that fails closed:
//!
//! - Every upstream node the LakeSpace dialect accepts is destructured **without
//!   `..`**. A field added by an sqlparser upgrade stops the build until it is
//!   reviewed here (NSQL-VAL-001/002).
//! - An enum arm that is not listed is rejected. A variant added upstream
//!   therefore rejects the statement; it is never passed through.
//! - Clauses the planner would drop silently are rejected until a rewrite
//!   exists: `AT`/`BEFORE`, `CHANGES`, and `SAMPLE` other than on a named
//!   table (NSQL-VAL-003..005), and
//!   `CONNECT BY` (NSQL-VAL-006).
//!
//! The validator reads only the statement text. It never looks up objects, so
//! a rejection reveals nothing about what exists (NSQL-VAL-008).

use sqlparser::ast::{
    self as sql, Assignment, AssignmentTarget, BinaryOperator, CastKind, CeilFloorKind,
    ConnectByKind, Cte, DataType, Delete, Distinct, ExceptSelectItem, ExcludeSelectItem, Expr,
    Fetch, FromTable, Function, FunctionArg, FunctionArgExpr, FunctionArgOperator,
    FunctionArgumentClause, FunctionArgumentList, FunctionArguments, GroupByExpr, Ident,
    IlikeSelectItem, Insert, Join, JoinConstraint, JoinOperator, LimitClause, Merge, MergeAction,
    MergeClause, MergeClauseKind, MergeInsertExpr, MergeInsertKind, MergeUpdateExpr,
    MergeUpdateKind, NamedWindowDefinition, NamedWindowExpr, ObjectName, ObjectNamePart, Offset,
    OrderBy, OrderByExpr, OrderByKind, PivotValueSource, Query, RenameSelectItem,
    ReplaceSelectElement, ReplaceSelectItem, Select, SelectFlavor, SelectItem,
    SelectItemQualifiedWildcardKind, SetExpr, SetOperator, Spanned, TableAlias,
    TableAliasColumnDef, TableFactor, TableFunctionArgs, TableObject, TableSample, TableSampleKind,
    TableSampleModifier, TableSampleQuantity, TableSampleSeed, TableSampleSeedModifier,
    TableSampleUnit, TableVersion, TableWithJoins, UnaryOperator, Update, UpdateTableFromKind,
    Value, ValueWithSpan, Values, WildcardAdditionalOptions, WindowFrame, WindowFrameBound,
    WindowSpec, WindowType, With,
};
use sqlparser::tokenizer::Span;

use crate::ast::*;
use crate::error::{ErrorCode, LakeSpaceError, Position, Result};
use crate::features::{Phase, feature};
use crate::functions;
use crate::parser::util::span_position;
use crate::parser::{INTERNAL_PREFIX, TYPE_REF_PREFIX};
use crate::types::{LakeSpaceType, classify_data_type};

/// What the validator admits.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ValidationContext {
    /// Forms from a later phase than this are `LAKESPACE_FEATURE_UNSUPPORTED`.
    pub release: Phase,
    /// A transaction is open on the session (ADR-002 Q4).
    pub in_transaction: bool,
}

impl Default for ValidationContext {
    fn default() -> Self {
        ValidationContext {
            release: Phase::V1,
            in_transaction: false,
        }
    }
}

/// Admits or rejects one parsed statement.
pub fn validate(stmt: &ParsedStatement, ctx: &ValidationContext) -> Result<()> {
    let at = Some(stmt.position);
    validate_inner(stmt, ctx).map_err(|e| e.at_if_unset(at).with_statement_index(stmt.index))
}

fn validate_inner(stmt: &ParsedStatement, ctx: &ValidationContext) -> Result<()> {
    for (id, pos) in &stmt.features {
        gate(id, ctx.release, Some(*pos))?;
    }
    if ctx.in_transaction {
        if matches!(stmt.statement, Statement::Begin) {
            return Err(LakeSpaceError::new(
                ErrorCode::DdlInTransaction,
                "a transaction is already open",
            )
            .with_hint("COMMIT or ROLLBACK first; LakeSpace has no nested transactions"));
        }
        if !stmt.statement.allowed_in_transaction() {
            return Err(LakeSpaceError::new(
                ErrorCode::DdlInTransaction,
                format!(
                    "{} cannot run inside a transaction",
                    stmt.statement.kind_name()
                ),
            )
            .with_hint(
                "COMMIT or ROLLBACK first; only queries and DML run between BEGIN and COMMIT",
            ));
        }
    }
    let mut v = Validator {
        refs: &stmt.type_refs,
        release: ctx.release,
        defining: Vec::new(),
        policy: None,
    };
    v.statement(&stmt.statement)
}

fn gate(id: &str, release: Phase, at: Option<Position>) -> Result<()> {
    let f = feature(id);
    if f.phase > release {
        let mut e = LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            format!("{} is reserved for {}", f.form, f.phase),
        )
        .with_feature(f.id)
        .at_if_unset(at);
        if let Some(h) = f.hint {
            e = e.with_hint(h);
        }
        return Err(e);
    }
    Ok(())
}

fn pos(span: Span) -> Option<Position> {
    span_position(span)
}

fn syntax(span: Span, msg: impl Into<String>) -> LakeSpaceError {
    LakeSpaceError::new(ErrorCode::SyntaxError, msg).at_if_unset(pos(span))
}

fn not_lakespace(span: Span, what: &str) -> LakeSpaceError {
    syntax(span, format!("{what} is not LakeSpace SQL"))
}

fn synonym(span: Span, written: &str, canonical: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::SynonymNotAllowed,
        format!("{written} is not LakeSpace SQL"),
    )
    .with_hint(format!("use {canonical}"))
    .at_if_unset(pos(span))
}

/// A clause the frontend parses but cannot plan yet. It is rejected rather
/// than passed to the planner, which would drop it (ADR-002 §6.3).
fn not_rewritten(span: Span, what: &str, feature_id: Option<&str>) -> LakeSpaceError {
    let mut e = LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!("{what} is not implemented yet"),
    )
    .at_if_unset(pos(span));
    if let Some(f) = feature_id {
        e = e.with_feature(f);
    }
    e
}

fn reserved_at(id: &str, span: Span) -> LakeSpaceError {
    let f = feature(id);
    let mut e = LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!("{} is reserved for {}", f.form, f.phase),
    )
    .with_feature(f.id)
    .at_if_unset(pos(span));
    if let Some(h) = f.hint {
        e = e.with_hint(h);
    }
    e
}

fn empty<T>(v: &[T], what: &str, span: Span) -> Result<()> {
    if v.is_empty() {
        Ok(())
    } else {
        Err(not_lakespace(span, what))
    }
}

fn is_comparison(op: &BinaryOperator) -> bool {
    matches!(
        op,
        BinaryOperator::Eq
            | BinaryOperator::NotEq
            | BinaryOperator::Lt
            | BinaryOperator::LtEq
            | BinaryOperator::Gt
            | BinaryOperator::GtEq
    )
}

struct Validator<'a> {
    refs: &'a [LakeSpaceType],
    release: Phase,
    /// Names of non-recursive CTEs whose bodies are being checked (QRY-007).
    defining: Vec<String>,
    /// Inside a policy body: the policy's feature ID (POL-006).
    policy: Option<&'static str>,
}

impl Validator<'_> {
    // -----------------------------------------------------------------------
    // LakeSpace statements

    fn statement(&mut self, s: &Statement) -> Result<()> {
        match s {
            Statement::Query(q) => self.query(q),
            Statement::Dml(d) => self.dml(d),
            Statement::InsertByName {
                overwrite: _,
                table: _,
                source,
            } => self.query(source),
            Statement::Create(c) => self.create(c),
            Statement::Alter(a) => self.alter(a),
            Statement::Explain(e) => {
                if e.analyze && !matches!(e.statement, Statement::Query(_)) {
                    return Err(LakeSpaceError::new(
                        ErrorCode::FeatureUnsupported,
                        "explain analyze runs queries only",
                    )
                    .with_hint(
                        "EXPLAIN ANALYZE would run the statement; use EXPLAIN for DML and DDL",
                    ));
                }
                self.statement(&e.statement)
            }
            Statement::Copy(c) => self.copy(c),
            Statement::Drop(_)
            | Statement::Undrop(_)
            | Statement::Show(_)
            | Statement::ShowGrants(_)
            | Statement::Describe(_)
            | Statement::Use(_)
            | Statement::AlterSession(_)
            | Statement::AlterAccount(_)
            | Statement::Begin
            | Statement::Commit
            | Statement::Rollback
            | Statement::Grant(_)
            | Statement::Revoke(_)
            | Statement::ExecuteTask(_)
            | Statement::List(_)
            | Statement::Remove(_)
            | Statement::Get(_)
            | Statement::Put(_)
            | Statement::CancelQuery(_)
            | Statement::Call(_) => Ok(()),
        }
    }

    fn create(&mut self, c: &Create) -> Result<()> {
        match &c.body {
            CreateBody::Table(t) => {
                for col in &t.columns {
                    self.column(col)?;
                }
                if let Some(q) = &t.as_query {
                    self.query(q)?;
                }
                Ok(())
            }
            CreateBody::View { query, .. } | CreateBody::Model { query, .. } => self.query(query),
            CreateBody::DynamicTable(d) => self.query(&d.query),
            CreateBody::Stream { at, .. } => match at {
                Some(Point::Timestamp(e)) => self.expr(e),
                _ => Ok(()),
            },
            CreateBody::Task(t) => match &t.body {
                TaskBody::Statement(s) => self.statement(s),
                TaskBody::Block(list) => list.iter().try_for_each(|s| self.statement(s)),
                TaskBody::Code(_) => Ok(()),
            },
            CreateBody::Pipe { copy, .. } => self.copy(copy),
            CreateBody::RowAccessPolicy(p) => self.policy_body(p, "gov.row_access_policy"),
            CreateBody::MaskingPolicy(p) => self.policy_body(p, "gov.masking_policy"),
            CreateBody::Database { .. }
            | CreateBody::Schema { .. }
            | CreateBody::Stage { .. }
            | CreateBody::Function(_)
            | CreateBody::Connection { .. }
            | CreateBody::Role { .. }
            | CreateBody::User { .. }
            | CreateBody::Tag { .. } => Ok(()),
        }
    }

    fn column(&mut self, col: &ColumnDef) -> Result<()> {
        self.lakespace_type(&col.data_type, pos(col.name.span))?;
        match &col.default {
            Some(e) => self.expr(e),
            None => Ok(()),
        }
    }

    fn alter(&mut self, a: &Alter) -> Result<()> {
        match &a.action {
            AlterAction::Table(TableAction::AddColumn { column, .. }) => self.column(column),
            AlterAction::Table(TableAction::AlterColumn {
                change: ColumnChange::SetDataType(t),
                name,
            }) => self.lakespace_type(t, pos(name.span)),
            AlterAction::Table(TableAction::AlterColumn {
                change: ColumnChange::SetDefault(e),
                ..
            }) => self.expr(e),
            AlterAction::Maintenance(Maintenance::Optimize {
                filter: Some(e), ..
            }) => self.expr(e),
            _ => Ok(()),
        }
    }

    fn copy(&mut self, c: &Copy) -> Result<()> {
        match c {
            Copy::Load {
                from: CopySource::Query(q),
                ..
            }
            | Copy::Unload {
                from: UnloadSource::Query(q),
                ..
            } => self.query(q),
            Copy::Load {
                from: CopySource::Stage(_),
                ..
            }
            | Copy::Unload {
                from: UnloadSource::Table(_),
                ..
            } => Ok(()),
        }
    }

    /// A branch may use the policy arguments, literals, operators and
    /// built-in scalar functions; no subqueries, UDFs or session-identity
    /// functions (NSQL-POL-006).
    fn policy_body(&mut self, p: &CreatePolicy, feature_id: &'static str) -> Result<()> {
        for (_, t) in &p.params {
            self.lakespace_type(t, None)?;
        }
        let outer = self.policy.replace(feature_id);
        let r = p
            .branches
            .iter()
            .try_for_each(|b| self.expr(&b.result))
            .and_then(|_| self.expr(&p.otherwise));
        self.policy = outer;
        r
    }

    fn lakespace_type(&self, t: &LakeSpaceType, at: Option<Position>) -> Result<()> {
        if let Some(f) = t.later_phase_feature() {
            gate(f, self.release, at)?;
        }
        Ok(())
    }

    /// Maps an upstream type in a cast or typed literal, resolving opaque
    /// complex-type references.
    fn data_type(&self, dt: &DataType, span: Span) -> Result<()> {
        if let DataType::Custom(name, modifiers) = dt
            && let [ObjectNamePart::Identifier(id)] = name.0.as_slice()
            && let Some(n) = id.value.strip_prefix(TYPE_REF_PREFIX)
        {
            if !modifiers.is_empty() {
                return Err(syntax(span, "unexpected type modifiers"));
            }
            let t = n
                .parse::<usize>()
                .ok()
                .and_then(|i| self.refs.get(i))
                .ok_or_else(|| syntax(span, "unknown type"))?;
            return self.lakespace_type(t, pos(span));
        }
        let t = classify_data_type(dt, pos(span))?;
        self.lakespace_type(&t, pos(span))
    }

    // -----------------------------------------------------------------------
    // Upstream DML

    fn dml(&mut self, s: &sql::Statement) -> Result<()> {
        match s {
            sql::Statement::Insert(i) => self.insert(i),
            sql::Statement::Update(u) => self.update(u),
            sql::Statement::Delete(d) => self.delete(d),
            sql::Statement::Merge(m) => self.merge(m),
            other => Err(not_lakespace(other.span(), "this statement")),
        }
    }

    fn insert(&mut self, i: &Insert) -> Result<()> {
        let Insert {
            insert_token,
            optimizer_hints,
            or,
            ignore,
            into,
            table,
            table_alias,
            columns,
            overwrite: _,
            source,
            assignments,
            partitioned,
            after_columns,
            has_table_keyword,
            on,
            returning,
            output,
            replace_into,
            priority,
            insert_alias,
            settings,
            format_clause,
            multi_table_insert_type,
            multi_table_into_clauses,
            multi_table_when_clauses,
            multi_table_else_clause,
        } = i;
        let span = insert_token.0.span;
        if multi_table_insert_type.is_some()
            || !multi_table_into_clauses.is_empty()
            || !multi_table_when_clauses.is_empty()
            || multi_table_else_clause.is_some()
        {
            return Err(reserved_at("dml.insert_multi_table", span));
        }
        empty(optimizer_hints, "an optimizer hint", span)?;
        if or.is_some()
            || *ignore
            || *replace_into
            || priority.is_some()
            || on.is_some()
            || insert_alias.is_some()
        {
            return Err(not_lakespace(span, "this INSERT form"));
        }
        if !*into || *has_table_keyword {
            return Err(syntax(span, "INSERT names its target with INTO")
                .with_hint("write INSERT INTO <table>"));
        }
        if table_alias.is_some()
            || partitioned.is_some()
            || !after_columns.is_empty()
            || settings.is_some()
            || format_clause.is_some()
        {
            return Err(not_lakespace(span, "this INSERT clause"));
        }
        if returning.is_some() || output.is_some() {
            return Err(not_lakespace(span, "a RETURNING clause"));
        }
        if !assignments.is_empty() {
            return Err(syntax(span, "INSERT ... SET is not LakeSpace SQL")
                .with_hint("use INSERT INTO t (columns) VALUES (...)"));
        }
        match table {
            TableObject::TableName(name) => self.object_name(name)?,
            TableObject::TableFunction(_) | TableObject::TableQuery(_) => {
                return Err(not_lakespace(span, "an INSERT target that is not a table"));
            }
        }
        for c in columns {
            if c.0.len() != 1 {
                return Err(syntax(c.span(), "an insert column is a plain column name"));
            }
        }
        match source {
            Some(q) => self.query(q),
            None => Err(syntax(span, "INSERT needs VALUES or a query")),
        }
    }

    fn update(&mut self, u: &Update) -> Result<()> {
        let Update {
            update_token,
            optimizer_hints,
            table,
            assignments,
            from,
            selection,
            returning,
            output,
            or,
            order_by,
            limit,
        } = u;
        let span = update_token.0.span;
        empty(optimizer_hints, "an optimizer hint", span)?;
        if returning.is_some()
            || output.is_some()
            || or.is_some()
            || !order_by.is_empty()
            || limit.is_some()
        {
            return Err(not_lakespace(span, "this UPDATE clause"));
        }
        if !table.joins.is_empty() {
            return Err(
                syntax(span, "UPDATE names one table").with_hint("join other tables in FROM")
            );
        }
        self.table_with_joins(table)?;
        for a in assignments {
            self.assignment(a)?;
        }
        match from {
            None => {}
            Some(UpdateTableFromKind::AfterSet(list)) => {
                list.iter().try_for_each(|t| self.table_with_joins(t))?
            }
            Some(UpdateTableFromKind::BeforeSet(_)) => {
                return Err(
                    syntax(span, "FROM comes after SET").with_hint("write UPDATE t SET ... FROM s")
                );
            }
        }
        self.opt_expr(selection.as_ref())
    }

    fn assignment(&mut self, a: &Assignment) -> Result<()> {
        let Assignment { target, value } = a;
        match target {
            AssignmentTarget::ColumnName(n) if n.0.len() == 1 => {}
            AssignmentTarget::ColumnName(n) => {
                return Err(syntax(
                    n.span(),
                    "an assignment target is a plain column name",
                ));
            }
            AssignmentTarget::Tuple(t) => {
                return Err(not_lakespace(
                    t.first().map(|n| n.span()).unwrap_or(Span::empty()),
                    "a tuple assignment",
                ));
            }
        }
        self.expr(value)
    }

    fn delete(&mut self, d: &Delete) -> Result<()> {
        let Delete {
            delete_token,
            optimizer_hints,
            tables,
            from,
            using,
            selection,
            returning,
            output,
            order_by,
            limit,
        } = d;
        let span = delete_token.0.span;
        empty(optimizer_hints, "an optimizer hint", span)?;
        if !tables.is_empty()
            || returning.is_some()
            || output.is_some()
            || !order_by.is_empty()
            || limit.is_some()
        {
            return Err(not_lakespace(span, "this DELETE clause"));
        }
        match from {
            FromTable::WithFromKeyword(list) => {
                if list.len() != 1 || !list[0].joins.is_empty() {
                    return Err(syntax(span, "DELETE names one table")
                        .with_hint("join other tables in USING"));
                }
                self.table_with_joins(&list[0])?;
            }
            FromTable::WithoutKeyword(_) => {
                return Err(syntax(span, "DELETE names its table with FROM")
                    .with_hint("write DELETE FROM <table>"));
            }
        }
        if let Some(list) = using {
            list.iter().try_for_each(|t| self.table_with_joins(t))?;
        }
        self.opt_expr(selection.as_ref())
    }

    fn merge(&mut self, m: &Merge) -> Result<()> {
        let Merge {
            merge_token,
            optimizer_hints,
            into,
            table,
            source,
            on,
            clauses,
            output,
        } = m;
        let span = merge_token.0.span;
        empty(optimizer_hints, "an optimizer hint", span)?;
        if !*into {
            return Err(syntax(span, "MERGE names its target with INTO")
                .with_hint("write MERGE INTO <table>"));
        }
        if output.is_some() {
            return Err(not_lakespace(span, "an OUTPUT clause"));
        }
        self.table_factor(table)?;
        self.table_factor(source)?;
        self.expr(on)?;
        for c in clauses {
            self.merge_clause(c)?;
        }
        Ok(())
    }

    fn merge_clause(&mut self, c: &MergeClause) -> Result<()> {
        let MergeClause {
            when_token,
            clause_kind,
            predicate,
            action,
        } = c;
        let span = when_token.0.span;
        match clause_kind {
            MergeClauseKind::Matched | MergeClauseKind::NotMatched => {}
            MergeClauseKind::NotMatchedByTarget => {
                return Err(synonym(span, "not matched by target", "NOT MATCHED"));
            }
            MergeClauseKind::NotMatchedBySource => {
                return Err(reserved_at("dml.merge_not_matched_by_source", span));
            }
        }
        self.opt_expr(predicate.as_ref())?;
        match action {
            MergeAction::Insert(MergeInsertExpr {
                insert_token: _,
                columns,
                kind_token: _,
                kind,
                insert_predicate,
            }) => {
                if insert_predicate.is_some() {
                    return Err(not_lakespace(span, "a predicate on a MERGE INSERT"));
                }
                for col in columns {
                    if col.0.len() != 1 {
                        return Err(syntax(
                            col.span(),
                            "an insert column is a plain column name",
                        ));
                    }
                }
                match kind {
                    MergeInsertKind::Values(v) => self.values(v),
                    // `INSERT ALL BY NAME`: the parser refuses a written `INSERT *`.
                    MergeInsertKind::Wildcard if columns.is_empty() => Ok(()),
                    MergeInsertKind::Row | MergeInsertKind::Wildcard => {
                        Err(not_lakespace(span, "this MERGE INSERT form"))
                    }
                }
            }
            MergeAction::Update(MergeUpdateExpr {
                update_token: _,
                kind,
                update_predicate,
                delete_predicate,
            }) => {
                if update_predicate.is_some() || delete_predicate.is_some() {
                    return Err(not_lakespace(span, "a predicate on a MERGE UPDATE"));
                }
                match kind {
                    MergeUpdateKind::Set(list) => list.iter().try_for_each(|a| self.assignment(a)),
                    // `UPDATE ALL BY NAME`: the parser refuses a written `UPDATE SET *`.
                    MergeUpdateKind::Wildcard => Ok(()),
                }
            }
            MergeAction::Delete { delete_token: _ } => Ok(()),
            MergeAction::DoNothing { .. } => Err(not_lakespace(span, "DO NOTHING")),
        }
    }

    // -----------------------------------------------------------------------
    // Queries

    fn query(&mut self, q: &Query) -> Result<()> {
        let Query {
            with,
            body,
            order_by,
            limit_clause,
            fetch,
            locks,
            for_clause,
            settings,
            format_clause,
            pipe_operators,
        } = q;
        let span = q.span();
        if let Some(Fetch { .. }) = fetch {
            return Err(syntax(span, "FETCH FIRST is not LakeSpace SQL").with_hint("use LIMIT"));
        }
        empty(locks, "a locking clause", span)?;
        empty(pipe_operators, "a pipe operator", span)?;
        if for_clause.is_some() || settings.is_some() || format_clause.is_some() {
            return Err(not_lakespace(span, "this query clause"));
        }
        if let Some(w) = with {
            self.with(w)?;
        }
        self.set_expr(body)?;
        if let Some(o) = order_by {
            self.order_by(o)?;
        }
        match limit_clause {
            None => Ok(()),
            Some(LimitClause::LimitOffset {
                limit,
                offset,
                limit_by,
            }) => {
                empty(limit_by, "LIMIT BY", span)?;
                self.opt_expr(limit.as_ref())?;
                match offset {
                    Some(Offset { value, rows: _ }) => self.expr(value),
                    None => Ok(()),
                }
            }
            Some(LimitClause::OffsetCommaLimit { .. }) => {
                Err(syntax(span, "LIMIT offset, count is not LakeSpace SQL")
                    .with_hint("write LIMIT count OFFSET offset"))
            }
        }
    }

    /// Checks each CTE body. A non-recursive CTE may not name itself (QRY-007).
    fn with(&mut self, w: &With) -> Result<()> {
        let With {
            with_token: _,
            recursive,
            cte_tables,
        } = w;
        for cte in cte_tables {
            let Cte {
                alias,
                query,
                from,
                materialized,
                closing_paren_token: _,
            } = cte;
            if from.is_some() {
                return Err(not_lakespace(alias.name.span, "CTE FROM"));
            }
            if materialized.is_some() {
                return Err(not_lakespace(alias.name.span, "[NOT] MATERIALIZED"));
            }
            self.table_alias(alias)?;
            if *recursive {
                self.query(query)?;
            } else {
                self.defining.push(folded(&alias.name));
                let r = self.query(query);
                self.defining.pop();
                r?;
            }
        }
        Ok(())
    }

    fn set_expr(&mut self, s: &SetExpr) -> Result<()> {
        match s {
            SetExpr::Select(sel) => self.select(sel),
            SetExpr::Query(q) => self.query(q),
            SetExpr::SetOperation {
                left,
                op,
                set_quantifier: _,
                right,
            } => {
                if *op == SetOperator::Minus {
                    return Err(synonym(s.span(), "minus", "EXCEPT"));
                }
                self.set_expr(left)?;
                self.set_expr(right)
            }
            SetExpr::Values(v) => self.values(v),
            SetExpr::Insert(_) | SetExpr::Update(_) | SetExpr::Delete(_) | SetExpr::Merge(_) => {
                Err(not_lakespace(s.span(), "a statement inside a query"))
            }
            SetExpr::Table(_) => Err(not_lakespace(s.span(), "TABLE <name> as a query")
                .with_hint("use SELECT * FROM <name>")),
        }
    }

    fn values(&mut self, v: &Values) -> Result<()> {
        let Values {
            explicit_row,
            value_keyword: _,
            rows,
        } = v;
        if *explicit_row {
            return Err(not_lakespace(Span::empty(), "VALUES ROW(...)"));
        }
        for row in rows {
            for e in row.iter() {
                self.expr(e)?;
            }
        }
        Ok(())
    }

    fn select(&mut self, s: &Select) -> Result<()> {
        let Select {
            select_token,
            optimizer_hints,
            distinct,
            select_modifiers,
            top,
            top_before_distinct: _,
            projection,
            exclude,
            into,
            from,
            lateral_views,
            prewhere,
            selection,
            connect_by,
            group_by,
            cluster_by,
            distribute_by,
            sort_by,
            having,
            named_window,
            qualify,
            window_before_qualify: _,
            value_table_mode,
            flavor,
        } = s;
        let span = select_token.0.span;
        empty(optimizer_hints, "an optimizer hint", span)?;
        if top.is_some() {
            return Err(syntax(span, "TOP is not LakeSpace SQL").with_hint("use LIMIT"));
        }
        if let Some(c) = connect_by.first() {
            let at = match c {
                ConnectByKind::ConnectBy { connect_token, .. } => connect_token.0.span,
                ConnectByKind::StartWith { start_token, .. } => start_token.0.span,
            };
            return Err(
                syntax(at, "CONNECT BY is not LakeSpace SQL").with_hint("use WITH RECURSIVE")
            );
        }
        match distinct {
            None | Some(Distinct::Distinct) | Some(Distinct::All) => {}
            Some(Distinct::On(_)) => {
                return Err(not_lakespace(span, "DISTINCT ON")
                    .with_hint("use QUALIFY ROW_NUMBER() OVER (...) = 1"));
            }
        }
        if select_modifiers.is_some()
            || exclude.is_some()
            || into.is_some()
            || value_table_mode.is_some()
            || prewhere.is_some()
        {
            return Err(not_lakespace(span, "this SELECT clause"));
        }
        empty(lateral_views, "LATERAL VIEW", span)?;
        empty(cluster_by, "CLUSTER BY in a query", span)?;
        empty(distribute_by, "DISTRIBUTE BY", span)?;
        empty(sort_by, "SORT BY", span)?;
        if *flavor != SelectFlavor::Standard {
            return Err(syntax(span, "a query starts with SELECT"));
        }
        for item in projection {
            self.select_item(item)?;
        }
        for t in from {
            self.table_with_joins(t)?;
        }
        self.opt_expr(selection.as_ref())?;
        match group_by {
            GroupByExpr::All(mods) => empty(mods, "a GROUP BY modifier", span)?,
            GroupByExpr::Expressions(list, mods) => {
                empty(mods, "a GROUP BY modifier", span)?;
                list.iter().try_for_each(|e| self.expr(e))?;
            }
        }
        self.opt_expr(having.as_ref())?;
        for NamedWindowDefinition(_, w) in named_window {
            match w {
                NamedWindowExpr::NamedWindow(_) => {}
                NamedWindowExpr::WindowSpec(spec) => self.window_spec(spec)?,
            }
        }
        self.opt_expr(qualify.as_ref())
    }

    fn select_item(&mut self, item: &SelectItem) -> Result<()> {
        match item {
            SelectItem::UnnamedExpr(e) => self.expr(e),
            SelectItem::ExprWithAlias { expr, alias } => {
                self.alias(alias)?;
                self.expr(expr)
            }
            SelectItem::ExprWithAliases { expr, .. } => {
                Err(not_lakespace(expr.span(), "a multi-name alias"))
            }
            SelectItem::Wildcard(o) => self.wildcard(o),
            SelectItem::QualifiedWildcard(kind, o) => match kind {
                SelectItemQualifiedWildcardKind::ObjectName(_) => self.wildcard(o),
                SelectItemQualifiedWildcardKind::Expr(e) => {
                    Err(not_lakespace(e.span(), "an expression wildcard"))
                }
            },
        }
    }

    fn alias(&self, a: &Ident) -> Result<()> {
        if a.quote_style.is_none() && a.value.to_ascii_lowercase().starts_with("lakespace$") {
            return Err(syntax(
                a.span,
                "names that start with lakespace$ are reserved for system columns",
            ));
        }
        Ok(())
    }

    fn wildcard(&mut self, o: &WildcardAdditionalOptions) -> Result<()> {
        let WildcardAdditionalOptions {
            wildcard_token,
            opt_ilike,
            opt_exclude,
            opt_except,
            opt_replace,
            opt_rename,
            opt_alias,
        } = o;
        let span = wildcard_token.0.span;
        if let Some(ExceptSelectItem { .. }) = opt_except {
            return Err(synonym(span, "* except", "* EXCLUDE"));
        }
        if opt_alias.is_some() {
            return Err(not_lakespace(span, "an alias on *"));
        }
        // grammar/query.md: ILIKE and EXCLUDE are mutually exclusive; either
        // may be followed by REPLACE and RENAME.
        if let Some(IlikeSelectItem { pattern: _ }) = opt_ilike
            && opt_exclude.is_some()
        {
            return Err(syntax(span, "* ILIKE cannot be combined with EXCLUDE"));
        }
        match opt_exclude {
            None | Some(ExcludeSelectItem::Single(_)) | Some(ExcludeSelectItem::Multiple(_)) => {}
        }
        if let Some(ReplaceSelectItem { items }) = opt_replace {
            for item in items {
                let ReplaceSelectElement {
                    expr,
                    column_name,
                    as_keyword,
                } = item.as_ref();
                if !*as_keyword {
                    return Err(syntax(
                        column_name.span,
                        "write REPLACE (expression AS column)",
                    ));
                }
                self.expr(expr)?;
            }
        }
        match opt_rename {
            None | Some(RenameSelectItem::Single(_)) => Ok(()),
            Some(RenameSelectItem::Multiple(list)) => {
                list.iter().try_for_each(|r| self.alias(&r.alias))
            }
        }
    }

    fn table_with_joins(&mut self, t: &TableWithJoins) -> Result<()> {
        let TableWithJoins { relation, joins } = t;
        self.table_factor(relation)?;
        for j in joins {
            self.join(j)?;
        }
        Ok(())
    }

    fn join(&mut self, j: &Join) -> Result<()> {
        let Join {
            relation,
            global,
            join_operator,
        } = j;
        let span = relation.span();
        if *global {
            return Err(not_lakespace(span, "GLOBAL JOIN"));
        }
        self.table_factor(relation)?;
        let constraint = match join_operator {
            JoinOperator::Join(c)
            | JoinOperator::Inner(c)
            | JoinOperator::Left(c)
            | JoinOperator::LeftOuter(c)
            | JoinOperator::Right(c)
            | JoinOperator::RightOuter(c)
            | JoinOperator::FullOuter(c)
            | JoinOperator::CrossJoin(c) => c,
            JoinOperator::AsOf {
                match_condition,
                constraint,
            } => {
                self.asof_match(match_condition, span)?;
                constraint
            }
            JoinOperator::Semi(_)
            | JoinOperator::LeftSemi(_)
            | JoinOperator::RightSemi(_)
            | JoinOperator::Anti(_)
            | JoinOperator::LeftAnti(_)
            | JoinOperator::RightAnti(_) => {
                return Err(not_lakespace(span, "a semi or anti join")
                    .with_hint("use EXISTS or NOT EXISTS"));
            }
            JoinOperator::CrossApply | JoinOperator::OuterApply => {
                return Err(not_lakespace(span, "APPLY").with_hint("use a LATERAL join"));
            }
            JoinOperator::StraightJoin(_)
            | JoinOperator::ArrayJoin
            | JoinOperator::LeftArrayJoin
            | JoinOperator::InnerArrayJoin => {
                return Err(not_lakespace(span, "this join"));
            }
        };
        match constraint {
            JoinConstraint::On(e) => self.expr(e),
            JoinConstraint::Using(cols) => {
                for c in cols {
                    if c.0.len() != 1 {
                        return Err(syntax(c.span(), "USING takes column names"));
                    }
                }
                Ok(())
            }
            JoinConstraint::None => Ok(()),
            JoinConstraint::Natural => Err(syntax(span, "NATURAL JOIN is not LakeSpace SQL")
                .with_hint("name the join columns with USING (...)")),
        }
    }

    /// `MATCH_CONDITION (left op right)` of an `ASOF JOIN` (query.md §2):
    /// one ordered comparison.
    #[inline(never)]
    fn asof_match(&mut self, e: &Expr, span: Span) -> Result<()> {
        gate("query.asof_join", self.release, pos(span))?;
        let mut comparison = e;
        while let Expr::Nested(inner) = comparison {
            comparison = inner;
        }
        if !matches!(
            comparison,
            Expr::BinaryOp {
                op: BinaryOperator::Gt
                    | BinaryOperator::GtEq
                    | BinaryOperator::Lt
                    | BinaryOperator::LtEq,
                left: _,
                right: _,
            }
        ) {
            return Err(syntax(
                e.span(),
                "MATCH_CONDITION takes one comparison with >=, >, <= or <",
            )
            .with_hint("for example MATCH_CONDITION (t.at >= q.at)"));
        }
        self.expr(e)
    }

    fn table_alias(&mut self, a: &TableAlias) -> Result<()> {
        let TableAlias {
            explicit: _,
            name,
            columns,
            at,
        } = a;
        if at.is_some() {
            return Err(not_lakespace(name.span, "this alias form"));
        }
        self.alias(name)?;
        for TableAliasColumnDef { name, data_type } in columns {
            if data_type.is_some() {
                return Err(not_lakespace(name.span, "a typed alias column"));
            }
            self.alias(name)?;
        }
        Ok(())
    }

    fn opt_alias(&mut self, a: &Option<TableAlias>) -> Result<()> {
        match a {
            Some(a) => self.table_alias(a),
            None => Ok(()),
        }
    }

    /// `SAMPLE (n ROWS | p PERCENT) [SEED (s)]` on a table (grammar/query.md
    /// §2.2); the planner rewrites it to a sample operator. Any other form
    /// is held: it would otherwise reach the planner and be dropped.
    fn sample(&self, s: &Option<TableSampleKind>, span: Span, on_table: bool) -> Result<()> {
        let sample = match s {
            None => return Ok(()),
            Some(TableSampleKind::BeforeTableAlias(t) | TableSampleKind::AfterTableAlias(t)) => t,
        };
        let TableSample {
            modifier,
            name,
            quantity,
            seed,
            bucket,
            offset,
        } = sample.as_ref();
        if *modifier == TableSampleModifier::TableSample {
            return Err(synonym(span, "tablesample", "SAMPLE"));
        }
        if !on_table {
            return Err(not_rewritten(
                span,
                "SAMPLE on a subquery or table function",
                None,
            ));
        }
        let shape = || {
            syntax(span, "this SAMPLE form is not LakeSpace SQL")
                .with_hint("use SAMPLE (n ROWS) or SAMPLE (p PERCENT), with an optional SEED (s)")
        };
        if name.is_some() || bucket.is_some() || offset.is_some() {
            return Err(shape());
        }
        let Some(TableSampleQuantity {
            parenthesized: true,
            value,
            unit: Some(unit),
        }) = quantity
        else {
            return Err(shape());
        };
        let number = match value {
            Expr::Value(ValueWithSpan {
                value: Value::Number(n, _),
                ..
            }) => n.parse::<f64>().ok(),
            _ => None,
        };
        let fits = match unit {
            TableSampleUnit::Rows => number.is_some_and(|n| n >= 0.0 && n.fract() == 0.0),
            TableSampleUnit::Percent => number.is_some_and(|p| (0.0..=100.0).contains(&p)),
        };
        if !fits {
            return Err(shape());
        }
        match seed {
            None => Ok(()),
            Some(TableSampleSeed {
                modifier: TableSampleSeedModifier::Repeatable,
                ..
            }) => Err(synonym(span, "repeatable", "SEED")),
            Some(TableSampleSeed {
                modifier: TableSampleSeedModifier::Seed,
                value:
                    ValueWithSpan {
                        value: Value::Number(n, _),
                        ..
                    },
            }) if n.parse::<i64>().is_ok() => Ok(()),
            Some(_) => Err(shape()),
        }
    }

    fn object_name(&mut self, n: &ObjectName) -> Result<()> {
        for part in &n.0 {
            match part {
                ObjectNamePart::Identifier(_) => {}
                ObjectNamePart::Function(f) => {
                    if !f.name.value.eq_ignore_ascii_case("IDENTIFIER") {
                        return Err(not_lakespace(f.name.span, "a function in a name"));
                    }
                    match f.args.as_slice() {
                        [
                            FunctionArg::Unnamed(FunctionArgExpr::Expr(Expr::Value(
                                ValueWithSpan {
                                    value: Value::Placeholder(_),
                                    ..
                                },
                            ))),
                        ] => {}
                        _ => {
                            return Err(syntax(
                                f.name.span,
                                "IDENTIFIER takes a parameter, not a string",
                            )
                            .with_hint(
                                "write the name directly, or bind it with IDENTIFIER(:name)",
                            ));
                        }
                    }
                }
            }
        }
        if n.0.len() > 3 {
            return Err(syntax(
                n.span(),
                "a name has at most three parts: database.schema.name",
            ));
        }
        Ok(())
    }

    fn table_factor(&mut self, t: &TableFactor) -> Result<()> {
        let span = t.span();
        match t {
            TableFactor::Table {
                name,
                alias,
                args,
                with_hints,
                version,
                with_ordinality,
                partitions,
                json_path,
                sample,
                index_hints,
            } => {
                if let [ObjectNamePart::Identifier(id)] = name.0.as_slice()
                    && !self.defining.is_empty()
                    && self.defining.contains(&folded(id))
                {
                    return Err(syntax(id.span, format!("{} refers to itself", id.value))
                        .with_hint("add RECURSIVE"));
                }
                self.object_name(name)?;
                empty(with_hints, "a table hint", span)?;
                empty(partitions, "PARTITION (...)", span)?;
                empty(index_hints, "an index hint", span)?;
                if *with_ordinality || json_path.is_some() {
                    return Err(not_lakespace(span, "this table clause"));
                }
                match version {
                    None => {}
                    Some(v @ TableVersion::Function(_)) => {
                        let (_, point) = crate::plan::travel::point_of(v)
                            .map_err(|e| e.at_if_unset(pos(span)))?;
                        if let crate::ast::Point::Timestamp(e) = &point {
                            self.expr(e)?;
                        }
                        if args.is_some() {
                            return Err(not_lakespace(span, "time travel on a table function"));
                        }
                    }
                    Some(v @ TableVersion::Changes { .. }) => {
                        gate("query.changes", self.release, pos(span))?;
                        let range = crate::plan::travel::changes_of(v)
                            .map_err(|e| e.at_if_unset(pos(span)))?;
                        for point in std::iter::once(&range.start).chain(&range.end) {
                            if let crate::ast::Point::Timestamp(e) = point {
                                self.expr(e)?;
                            }
                        }
                        if args.is_some() {
                            return Err(not_lakespace(span, "CHANGES on a table function"));
                        }
                    }
                    Some(
                        TableVersion::ForSystemTimeAsOf(_)
                        | TableVersion::TimestampAsOf(_)
                        | TableVersion::VersionAsOf(_),
                    ) => {
                        return Err(syntax(span, "this time-travel form is not LakeSpace SQL")
                            .with_hint("use AT (TIMESTAMP => ...) or AT (SNAPSHOT => ...)"));
                    }
                }
                self.sample(sample, span, args.is_none())?;
                if let Some(TableFunctionArgs { args, settings }) = args {
                    if settings.is_some() {
                        return Err(not_lakespace(span, "SETTINGS"));
                    }
                    self.table_function_name(name)?;
                    self.table_function_args(args, span)?;
                    args.iter().try_for_each(|a| self.function_arg(a))?;
                }
                self.opt_alias(alias)
            }
            TableFactor::Derived {
                lateral: _,
                subquery,
                alias,
                sample,
            } => {
                self.sample(sample, span, false)?;
                self.query(subquery)?;
                self.opt_alias(alias)
            }
            TableFactor::TableFunction { expr, alias } => {
                if let Expr::Function(f) = expr
                    && let FunctionArguments::List(list) = &f.args
                {
                    self.table_function_args(&list.args, span)?;
                }
                self.expr(expr)?;
                self.opt_alias(alias)
            }
            TableFactor::Function {
                lateral: _,
                name,
                args,
                with_ordinality,
                alias,
            } => {
                if *with_ordinality {
                    return Err(not_lakespace(span, "WITH ORDINALITY"));
                }
                self.object_name(name)?;
                self.table_function_name(name)?;
                self.table_function_args(args, span)?;
                for a in args {
                    self.function_arg(a)?;
                }
                self.opt_alias(alias)
            }
            TableFactor::NestedJoin {
                table_with_joins,
                alias,
            } => {
                self.table_with_joins(table_with_joins)?;
                self.opt_alias(alias)
            }
            TableFactor::Pivot { .. } => self.pivot(t),
            TableFactor::Unpivot { .. } => self.unpivot(t),
            TableFactor::UnpivotExpr { .. } => Err(not_lakespace(span, "UNPIVOT of an expression")),
            TableFactor::MatchRecognize { .. } => Err(reserved_at("query.match_recognize", span)),
            TableFactor::SemanticView { .. } => Err(reserved_at("query.semantic_view", span)),
            TableFactor::UNNEST { .. } => {
                Err(not_lakespace(span, "UNNEST").with_hint("use LATERAL FLATTEN(INPUT => ...)"))
            }
            TableFactor::JsonTable { .. }
            | TableFactor::OpenJsonTable { .. }
            | TableFactor::XmlTable { .. } => Err(not_lakespace(span, "this table function")),
        }
    }

    /// `PIVOT` (query.md §2.4). Kept out of [`Self::table_factor`], which
    /// recurses, so its stack frame stays small.
    #[inline(never)]
    fn pivot(&mut self, t: &TableFactor) -> Result<()> {
        let span = t.span();
        let TableFactor::Pivot {
            table,
            aggregate_functions,
            value_column,
            value_source,
            default_on_null,
            alias,
        } = t
        else {
            return Ok(());
        };
        gate("query.pivot", self.release, pos(span))?;
        self.table_factor(table)?;
        let one_call = matches!(
            aggregate_functions.as_slice(),
            [a] if a.alias.is_none() && matches!(&a.expr, Expr::Function(f) if f.over.is_none())
        );
        if !one_call {
            return Err(not_lakespace(span, "this PIVOT aggregate")
                .with_hint("PIVOT takes one aggregate call: PIVOT (SUM(x) FOR k IN (...))"));
        }
        self.expr(&aggregate_functions[0].expr)?;
        if !matches!(
            value_column.as_slice(),
            [Expr::Identifier(_) | Expr::CompoundIdentifier(_)]
        ) {
            return Err(
                not_lakespace(span, "a PIVOT on several columns or an expression")
                    .with_hint("pivot on one column of the input"),
            );
        }
        if default_on_null.is_some() {
            return Err(not_lakespace(span, "DEFAULT ON NULL")
                .with_hint("use COALESCE on the pivoted columns"));
        }
        match value_source {
            PivotValueSource::List(values) => {
                if values.is_empty() {
                    return Err(not_lakespace(span, "an empty PIVOT value list"));
                }
                for v in values {
                    self.expr(&v.expr)?;
                }
            }
            PivotValueSource::Any(order_by) => {
                for o in order_by {
                    self.order_by_expr(o)?;
                }
            }
            PivotValueSource::Subquery(q) => self.query(q)?,
        }
        self.opt_alias(alias)
    }

    /// `UNPIVOT` (query.md §2.4), out of line like [`Self::pivot`].
    #[inline(never)]
    fn unpivot(&mut self, t: &TableFactor) -> Result<()> {
        let span = t.span();
        let TableFactor::Unpivot {
            table,
            value,
            columns,
            alias,
            ..
        } = t
        else {
            return Ok(());
        };
        gate("query.unpivot", self.release, pos(span))?;
        self.table_factor(table)?;
        if !matches!(value, Expr::Identifier(_)) {
            return Err(not_lakespace(span, "an UNPIVOT value that is not a name"));
        }
        if columns.is_empty()
            || !columns
                .iter()
                .all(|c| matches!(c.expr, Expr::Identifier(_) | Expr::CompoundIdentifier(_)))
        {
            return Err(not_lakespace(span, "an UNPIVOT list that is not columns")
                .with_hint("list columns of the input: UNPIVOT (v FOR k IN (c1, c2))"));
        }
        self.opt_alias(alias)
    }

    /// The only v1 table function is `FLATTEN`; its synonyms get a hint.
    fn table_function_name(&self, name: &ObjectName) -> Result<()> {
        if let [ObjectNamePart::Identifier(id)] = name.0.as_slice()
            && let Some(canonical) = functions::synonym(&id.value)
        {
            return Err(synonym(id.span, &id.value.to_lowercase(), canonical));
        }
        Ok(())
    }

    /// Table functions take named arguments only (NSQL-QRY-015).
    fn table_function_args(&self, args: &[FunctionArg], span: Span) -> Result<()> {
        if args.iter().any(|a| matches!(a, FunctionArg::Unnamed(_))) {
            return Err(syntax(span, "table function arguments are named")
                .with_hint("write FLATTEN(INPUT => ...)"));
        }
        Ok(())
    }

    fn order_by(&mut self, o: &OrderBy) -> Result<()> {
        let OrderBy { kind, interpolate } = o;
        if interpolate.is_some() {
            return Err(not_lakespace(Span::empty(), "INTERPOLATE"));
        }
        match kind {
            OrderByKind::All(_) => {
                Err(not_lakespace(Span::empty(), "ORDER BY ALL").with_hint("name the sort columns"))
            }
            OrderByKind::Expressions(list) => list.iter().try_for_each(|e| self.order_by_expr(e)),
        }
    }

    fn order_by_expr(&mut self, o: &OrderByExpr) -> Result<()> {
        let OrderByExpr {
            expr,
            options: _,
            with_fill,
        } = o;
        if with_fill.is_some() {
            return Err(not_lakespace(expr.span(), "WITH FILL"));
        }
        self.expr(expr)
    }

    fn window_spec(&mut self, w: &WindowSpec) -> Result<()> {
        let WindowSpec {
            window_name: _,
            partition_by,
            order_by,
            window_frame,
        } = w;
        partition_by.iter().try_for_each(|e| self.expr(e))?;
        order_by.iter().try_for_each(|e| self.order_by_expr(e))?;
        if let Some(WindowFrame {
            units: _,
            start_bound,
            end_bound,
        }) = window_frame
        {
            self.frame_bound(start_bound)?;
            if let Some(b) = end_bound {
                self.frame_bound(b)?;
            }
        }
        Ok(())
    }

    fn frame_bound(&mut self, b: &WindowFrameBound) -> Result<()> {
        match b {
            WindowFrameBound::CurrentRow
            | WindowFrameBound::Preceding(None)
            | WindowFrameBound::Following(None) => Ok(()),
            WindowFrameBound::Preceding(Some(e)) | WindowFrameBound::Following(Some(e)) => {
                self.expr(e)
            }
        }
    }

    // -----------------------------------------------------------------------
    // Expressions

    fn opt_expr(&mut self, e: Option<&Expr>) -> Result<()> {
        match e {
            Some(e) => self.expr(e),
            None => Ok(()),
        }
    }

    fn subquery(&mut self, q: &Query, span: Span) -> Result<()> {
        if let Some(f) = self.policy {
            return Err(policy_error(span, "a subquery", f));
        }
        self.query(q)
    }

    fn expr(&mut self, e: &Expr) -> Result<()> {
        let span = e.span();
        match e {
            Expr::Identifier(_) | Expr::CompoundIdentifier(_) => Ok(()),
            Expr::CompoundFieldAccess { root, access_chain } => {
                self.expr(root)?;
                for a in access_chain {
                    match a {
                        sql::AccessExpr::Dot(e) => self.expr(e)?,
                        sql::AccessExpr::Subscript(sql::Subscript::Index { index }) => {
                            self.expr(index)?
                        }
                        sql::AccessExpr::Subscript(sql::Subscript::Slice { .. }) => {
                            return Err(not_lakespace(span, "an array slice"));
                        }
                    }
                }
                Ok(())
            }
            Expr::JsonAccess { value, path } => {
                self.expr(value)?;
                for elem in &path.path {
                    match elem {
                        sql::JsonPathElem::Dot { .. } => {}
                        sql::JsonPathElem::Bracket { key }
                        | sql::JsonPathElem::ColonBracket { key } => self.expr(key)?,
                    }
                }
                Ok(())
            }
            Expr::IsFalse(x)
            | Expr::IsNotFalse(x)
            | Expr::IsTrue(x)
            | Expr::IsNotTrue(x)
            | Expr::IsNull(x)
            | Expr::IsNotNull(x) => self.expr(x),
            Expr::IsDistinctFrom(a, b) | Expr::IsNotDistinctFrom(a, b) => {
                self.expr(a)?;
                self.expr(b)
            }
            Expr::InList {
                expr,
                list,
                negated: _,
            } => {
                self.expr(expr)?;
                list.iter().try_for_each(|x| self.expr(x))
            }
            Expr::InSubquery {
                expr,
                subquery,
                negated: _,
            } => {
                self.expr(expr)?;
                self.subquery(subquery, span)
            }
            Expr::Between {
                expr,
                negated: _,
                low,
                high,
            } => {
                self.expr(expr)?;
                self.expr(low)?;
                self.expr(high)
            }
            Expr::BinaryOp { left, op, right } => {
                self.binary_op(op, span)?;
                if is_comparison(op) {
                    let chained =
                        |x: &Expr| matches!(x, Expr::BinaryOp { op, .. } if is_comparison(op));
                    if chained(left) || chained(right) {
                        return Err(syntax(span, "comparisons do not chain")
                            .with_hint("write a < b AND b < c"));
                    }
                }
                self.expr(left)?;
                self.expr(right)
            }
            Expr::Like {
                negated: _,
                any: _,
                expr,
                pattern,
                escape_char,
            }
            | Expr::ILike {
                negated: _,
                any: _,
                expr,
                pattern,
                escape_char,
            } => {
                self.expr(expr)?;
                self.expr(pattern)?;
                match escape_char {
                    Some(c) => self.expr(c),
                    None => Ok(()),
                }
            }
            Expr::RLike { regexp, .. } => {
                let written = if *regexp { "regexp" } else { "rlike" };
                Err(synonym(span, written, "REGEXP_LIKE(s, pattern)"))
            }
            Expr::AnyOp {
                left,
                compare_op,
                right,
                is_some,
            } => {
                if *is_some {
                    return Err(synonym(span, "some", "ANY"));
                }
                self.binary_op(compare_op, span)?;
                self.expr(left)?;
                self.quantified(right, span)
            }
            Expr::AllOp {
                left,
                compare_op,
                right,
            } => {
                self.binary_op(compare_op, span)?;
                self.expr(left)?;
                self.quantified(right, span)
            }
            Expr::UnaryOp { op, expr } => match op {
                UnaryOperator::Plus | UnaryOperator::Minus | UnaryOperator::Not => self.expr(expr),
                _ => Err(not_lakespace(span, &format!("the {op} operator"))),
            },
            Expr::Cast {
                kind,
                expr,
                data_type,
                format,
            } => {
                match kind {
                    CastKind::Cast | CastKind::TryCast | CastKind::DoubleColon => {}
                    CastKind::SafeCast => return Err(synonym(span, "safe_cast", "TRY_CAST")),
                }
                if format.is_some() {
                    return Err(not_lakespace(span, "CAST ... FORMAT"));
                }
                self.data_type(data_type, span)?;
                self.expr(expr)
            }
            Expr::Extract { .. } => Err(synonym(span, "extract", "DATE_PART(unit, t)")),
            Expr::Ceil { expr, field } | Expr::Floor { expr, field } => {
                match field {
                    CeilFloorKind::DateTimeField(sql::DateTimeField::NoDateTime)
                    | CeilFloorKind::Scale(_) => {}
                    CeilFloorKind::DateTimeField(_) => {
                        return Err(not_lakespace(span, "CEIL/FLOOR ... TO unit")
                            .with_hint("use DATE_TRUNC"));
                    }
                }
                self.expr(expr)
            }
            Expr::Position { expr, r#in } => {
                self.expr(expr)?;
                self.expr(r#in)
            }
            Expr::Substring {
                expr,
                substring_from,
                substring_for,
                special,
                shorthand,
            } => {
                if *shorthand {
                    return Err(synonym(span, "substr", "SUBSTRING"));
                }
                if !*special && substring_from.is_some() {
                    return Err(syntax(span, "SUBSTRING takes its arguments in order")
                        .with_hint("write SUBSTRING(s, start, length)"));
                }
                self.expr(expr)?;
                if let Some(x) = substring_from {
                    self.expr(x)?;
                }
                if let Some(x) = substring_for {
                    self.expr(x)?;
                }
                Ok(())
            }
            Expr::Trim {
                trim_where: _,
                trim_what,
                expr,
                trim_characters,
            } => {
                self.expr(expr)?;
                if let Some(x) = trim_what {
                    self.expr(x)?;
                }
                if let Some(list) = trim_characters {
                    list.iter().try_for_each(|x| self.expr(x))?;
                }
                Ok(())
            }
            Expr::Nested(x) => self.expr(x),
            Expr::Value(v) => self.value(v),
            Expr::TypedString(sql::TypedString {
                data_type,
                value,
                uses_odbc_syntax,
            }) => {
                if *uses_odbc_syntax {
                    return Err(not_lakespace(span, "ODBC escape syntax"));
                }
                self.data_type(data_type, span)?;
                self.value(value)
            }
            Expr::Function(f) => self.function(f),
            Expr::Case {
                case_token: _,
                end_token: _,
                operand,
                conditions,
                else_result,
            } => {
                if let Some(o) = operand {
                    self.expr(o)?;
                }
                for sql::CaseWhen { condition, result } in conditions {
                    self.expr(condition)?;
                    self.expr(result)?;
                }
                match else_result {
                    Some(x) => self.expr(x),
                    None => Ok(()),
                }
            }
            Expr::Exists {
                subquery,
                negated: _,
            }
            | Expr::Subquery(subquery) => self.subquery(subquery, span),
            Expr::GroupingSets(sets) | Expr::Cube(sets) | Expr::Rollup(sets) => {
                sets.iter().flatten().try_for_each(|x| self.expr(x))
            }
            Expr::Tuple(list) => list.iter().try_for_each(|x| self.expr(x)),
            Expr::Array(sql::Array { elem: _, named }) => {
                let written = if *named { "array[...]" } else { "[...]" };
                Err(synonym(span, written, "ARRAY_CONSTRUCT(...)"))
            }
            Expr::Convert { .. } => Err(synonym(span, "convert", "CAST")),
            Expr::AtTimeZone { .. } => {
                Err(synonym(span, "at time zone", "CONVERT_TIMEZONE(zone, t)"))
            }
            Expr::Dictionary(_) => Err(synonym(span, "{...}", "OBJECT_CONSTRUCT(...)")),
            Expr::Struct { .. } => Err(synonym(
                span,
                "struct(...)",
                "STRUCT_CONSTRUCT(name => value, ...)",
            )),
            Expr::Interval(sql::Interval {
                value,
                leading_field: _,
                leading_precision,
                last_field,
                fractional_seconds_precision,
            }) => {
                if leading_precision.is_some()
                    || last_field.is_some()
                    || fractional_seconds_precision.is_some()
                {
                    return Err(not_lakespace(span, "this interval form"));
                }
                self.expr(value)
            }
            Expr::IsUnknown(_)
            | Expr::IsNotUnknown(_)
            | Expr::IsJson { .. }
            | Expr::IsNormalized { .. }
            | Expr::InUnnest { .. }
            | Expr::SimilarTo { .. }
            | Expr::Overlay { .. }
            | Expr::Collate { .. }
            | Expr::Prefixed { .. }
            | Expr::Named { .. }
            | Expr::Map(_)
            | Expr::MatchAgainst { .. }
            | Expr::Wildcard(_)
            | Expr::QualifiedWildcard(..)
            | Expr::OuterJoin(_)
            | Expr::Prior(_)
            | Expr::Lambda(_)
            | Expr::MemberOf(_) => Err(not_lakespace(span, "this expression")),
        }
    }

    /// `x = ANY (subquery)`.
    fn quantified(&mut self, right: &Expr, span: Span) -> Result<()> {
        match right {
            Expr::Subquery(q) => self.subquery(q, span),
            other => self.expr(other),
        }
    }

    fn binary_op(&self, op: &BinaryOperator, span: Span) -> Result<()> {
        use BinaryOperator as B;
        match op {
            B::Plus
            | B::Minus
            | B::Multiply
            | B::Divide
            | B::Modulo
            | B::StringConcat
            | B::Gt
            | B::Lt
            | B::GtEq
            | B::LtEq
            | B::Eq
            | B::NotEq
            | B::And
            | B::Or => Ok(()),
            B::Spaceship => Err(synonym(
                span,
                "<=>",
                "IS NOT DISTINCT FROM or EQUAL_NULL(a, b)",
            )),
            B::DuckIntegerDivide | B::MyIntegerDivide => {
                Err(not_lakespace(span, "integer division operator").with_hint("use TRUNC(a / b)"))
            }
            other => Err(not_lakespace(span, &format!("the {other} operator"))),
        }
    }

    fn value(&self, v: &ValueWithSpan) -> Result<()> {
        match &v.value {
            Value::Number(..)
            | Value::SingleQuotedString(_)
            | Value::DollarQuotedString(_)
            | Value::HexStringLiteral(_)
            | Value::Boolean(_)
            | Value::Null
            | Value::Placeholder(_) => Ok(()),
            _ => Err(not_lakespace(v.span, "this literal form")),
        }
    }

    fn function(&mut self, f: &Function) -> Result<()> {
        let Function {
            name,
            uses_odbc_syntax,
            parameters,
            args,
            within_group,
            filter,
            null_treatment: _,
            over,
        } = f;
        let span = name.span();
        // The planner lowers LakeSpace forms to internal functions named `lakespace$...`;
        // user SQL cannot call them directly.
        if name.0.iter().any(|p| {
            p.as_ident()
                .is_some_and(|id| id.value.to_lowercase().starts_with(INTERNAL_PREFIX))
        }) {
            return Err(syntax(span, "unknown function"));
        }
        let simple = match name.0.as_slice() {
            [ObjectNamePart::Identifier(id)] if id.quote_style.is_none() => Some(id.value.as_str()),
            _ => None,
        };
        if let Some(canonical) = simple.and_then(functions::synonym) {
            return Err(synonym(
                span,
                &simple.unwrap_or_default().to_lowercase(),
                canonical,
            ));
        }
        let def = simple.and_then(functions::lookup);
        if let Some(feat) = self.policy {
            match def {
                Some(d) if d.policy => {}
                Some(d) => {
                    return Err(policy_error(
                        span,
                        &format!("{} in a branch", d.name.to_lowercase()),
                        feat,
                    ));
                }
                None => return Err(policy_error(span, "a user-defined function", feat)),
            }
        }
        if *uses_odbc_syntax {
            return Err(not_lakespace(span, "ODBC escape syntax"));
        }
        if !matches!(parameters, FunctionArguments::None) {
            return Err(not_lakespace(span, "parameterized function syntax"));
        }
        match args {
            FunctionArguments::None => {}
            FunctionArguments::Subquery(q) => self.subquery(q, span)?,
            FunctionArguments::List(FunctionArgumentList {
                duplicate_treatment: _,
                args,
                clauses,
            }) => {
                let units = date_unit_positions(def, args.len());
                for (n, a) in args.iter().enumerate() {
                    if units.contains(&n) {
                        date_unit_arg(a, def.map_or("", |d| d.name), span)?;
                    } else {
                        self.function_arg(a)?;
                    }
                }
                for c in clauses {
                    match c {
                        FunctionArgumentClause::IgnoreOrRespectNulls(_) => {}
                        FunctionArgumentClause::OrderBy(_) => {
                            return Err(not_lakespace(span, "ORDER BY inside a function call")
                                .with_hint("use WITHIN GROUP (ORDER BY ...)"));
                        }
                        FunctionArgumentClause::Where(_)
                        | FunctionArgumentClause::Limit(_)
                        | FunctionArgumentClause::OnOverflow(_)
                        | FunctionArgumentClause::Having(_)
                        | FunctionArgumentClause::Separator(_)
                        | FunctionArgumentClause::JsonNullClause(_)
                        | FunctionArgumentClause::JsonReturningClause(_) => {
                            return Err(not_lakespace(span, "this function argument clause"));
                        }
                    }
                }
            }
        }
        within_group
            .iter()
            .try_for_each(|o| self.order_by_expr(o))?;
        if filter.is_some() {
            return Err(not_lakespace(span, "FILTER (WHERE ...)")
                .with_hint("use CASE inside the aggregate or the *_IF function"));
        }
        match over {
            None | Some(WindowType::NamedWindow(_)) => Ok(()),
            Some(WindowType::WindowSpec(spec)) => self.window_spec(spec),
        }
    }

    fn function_arg(&mut self, a: &FunctionArg) -> Result<()> {
        let arg = match a {
            FunctionArg::Named {
                name,
                arg,
                operator,
            } => {
                if *operator != FunctionArgOperator::RightArrow {
                    return Err(syntax(
                        name.span,
                        "a named argument is written name => value",
                    ));
                }
                arg
            }
            FunctionArg::ExprNamed { name, .. } => {
                return Err(syntax(
                    name.span(),
                    "a named argument is written name => value",
                ));
            }
            FunctionArg::Unnamed(arg) => arg,
        };
        match arg {
            FunctionArgExpr::Expr(e) => self.expr(e),
            FunctionArgExpr::Wildcard => Ok(()),
            FunctionArgExpr::QualifiedWildcard(n) => {
                Err(not_lakespace(n.span(), "a qualified * argument"))
            }
            FunctionArgExpr::WildcardWithOptions(o) => Err(not_lakespace(
                o.wildcard_token.0.span,
                "* with options as an argument",
            )),
        }
    }
}

/// Argument positions that hold a date unit keyword (ADR-002 §4 rule 3).
fn date_unit_positions(def: Option<&functions::Function>, argc: usize) -> Vec<usize> {
    match def {
        Some(d) if d.unit_first => vec![0],
        Some(d) if d.name == "LAST_DAY" && argc == 2 => vec![1],
        _ => Vec::new(),
    }
}

fn date_unit_arg(a: &FunctionArg, function: &str, call: Span) -> Result<()> {
    let example = format!("{function}(MONTH, ...)");
    let expr = match a {
        FunctionArg::Unnamed(FunctionArgExpr::Expr(e)) => e,
        _ => {
            return Err(syntax(
                call,
                format!("expected a date unit, for example {example}"),
            ));
        }
    };
    match expr {
        Expr::Identifier(id) if id.quote_style.is_none() => match functions::date_unit(&id.value) {
            Ok(_) => Ok(()),
            Err(Some(canonical)) => Err(synonym(id.span, &id.value.to_lowercase(), canonical)),
            Err(None) => Err(syntax(id.span, format!("{} is not a date unit", id.value))
                .with_hint(format!("use one of {}", functions::DATE_UNITS.join(", ")))),
        },
        Expr::Value(ValueWithSpan {
            value: Value::SingleQuotedString(s),
            span,
        }) => {
            let hint = match functions::date_unit(s) {
                Ok(u) | Err(Some(u)) => format!("write the unit without quotes: {u}"),
                Err(None) => format!("write the unit as a keyword, for example {example}"),
            };
            Err(syntax(*span, "a date unit is a keyword, not a string").with_hint(hint))
        }
        other => Err(syntax(
            other.span(),
            format!("expected a date unit, for example {example}"),
        )),
    }
}

fn policy_error(span: Span, what: &str, feature_id: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!("{what} is not allowed in a policy body"),
    )
    .with_hint("a branch uses the policy arguments, literals and built-in functions")
    .with_feature(feature_id)
    .at_if_unset(pos(span))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parser::parse;

    fn check(sql: &str) -> Result<()> {
        let ctx = ValidationContext {
            release: Phase::V1x,
            in_transaction: false,
        };
        for s in parse(sql)? {
            validate(&s, &ctx)?;
        }
        Ok(())
    }

    #[test]
    fn admits_plain_queries() {
        for sql in [
            "select a, sum(b) from t where c > 1 group by all having sum(b) > 2 qualify row_number() over (partition by a order by b) = 1",
            "select * exclude (a) from t",
            "select * rename (a as b) from t",
            "with x as (select 1 as a) select a from x union all by name select 2 as a",
            "with recursive r as (select 1 as n union all select n + 1 from r where n < 3) select n from r",
            "select v:a.b[0]::varchar from t",
            "select try_cast(a as int) from t",
            "select a::array(int) from t",
            "select * from t, lateral flatten(input => t.v) f",
            "update t set a = s.a from s where t.id = s.id",
            "delete from t using s where t.id = s.id",
            "merge into t using s on t.id = s.id when matched then update set a = s.a when not matched then insert (id) values (s.id)",
        ] {
            check(sql).unwrap_or_else(|e| panic!("{sql}: {e}"));
        }
    }
}
