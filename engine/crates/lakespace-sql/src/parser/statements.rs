//! Statement-level parsing: dispatch and every LakeSpace-owned statement.

use sqlparser::ast::{Ident, ObjectName, Query};
use sqlparser::parser::Parser;
use sqlparser::tokenizer::{Token, TokenWithSpan};

use super::properties::{
    self, COPY_PROPERTIES, OPTIMIZE_OPTIONS, SESSION_PARAMETERS, parse_properties,
    parse_unset_keys, require, table_for,
};
use super::reserved;
use super::util::*;
use crate::ast::*;
use crate::error::{ErrorCode, LakeSpaceError, Position, Result};
use crate::features::{Phase, feature};
use crate::types::{LakeSpaceType, parse_type};

/// Per-statement parse state.
#[derive(Debug, Default)]
pub(crate) struct Ctx {
    pub(crate) features: Vec<(&'static str, Position)>,
    in_task_block: bool,
    /// Statements nested in EXPLAIN, task bodies and pipes.
    depth: usize,
}

/// The deepest statement nesting the parser accepts.
const MAX_STATEMENT_DEPTH: usize = 8;

impl Ctx {
    /// Records a v1/v1.x feature for the validator's phase gate; rejects a
    /// later-phase form at once.
    fn use_feature(&mut self, id: &'static str, at: &TokenWithSpan) -> Result<()> {
        if feature(id).phase >= Phase::P2 {
            return Err(reserved(id, at));
        }
        self.features.push((id, location(at)));
        Ok(())
    }

    fn use_kind(&mut self, kind: ObjectKind, at: &TokenWithSpan) -> Result<()> {
        match kind.feature() {
            Some(id) => self.use_feature(id, at),
            None => Ok(()),
        }
    }
}

fn upstream<T>(
    r: std::result::Result<T, sqlparser::parser::ParserError>,
    at: &TokenWithSpan,
) -> Result<T> {
    r.map_err(|e| from_parser_error(e, Some(location(at))))
}

fn parse_query(p: &mut Parser) -> Result<Box<Query>> {
    let at = p.peek_token();
    upstream(p.parse_query(), &at)
}

fn parse_expr(p: &mut Parser) -> Result<sqlparser::ast::Expr> {
    let at = p.peek_token();
    upstream(p.parse_expr(), &at)
}

fn synonym_stmt(tok: &TokenWithSpan, written: &str, canonical: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::SynonymNotAllowed,
        format!("{written} is not a LakeSpace statement"),
    )
    .with_hint(format!("use {canonical}"))
    .at(location(tok))
}

pub(crate) fn parse_statement(p: &mut Parser, ctx: &mut Ctx) -> Result<Statement> {
    if ctx.depth >= MAX_STATEMENT_DEPTH {
        let at = p.peek_token();
        return Err(syntax_at(&at, "the statement is nested too deeply"));
    }
    ctx.depth += 1;
    let r = parse_statement_inner(p, ctx);
    ctx.depth -= 1;
    r
}

fn parse_statement_inner(p: &mut Parser, ctx: &mut Ctx) -> Result<Statement> {
    let tok = p.peek_token();
    if tok.token == Token::LParen {
        return Ok(Statement::Query(parse_query(p)?));
    }
    let Some(word) = word_upper(&tok) else {
        return Err(syntax_at(
            &tok,
            format!("expected a statement, found {}", describe(&tok)),
        ));
    };
    match word.as_str() {
        "SELECT" | "WITH" => Ok(Statement::Query(parse_query(p)?)),
        "VALUES" => {
            Err(syntax_at(&tok, "a VALUES list is not a statement").with_hint("use SELECT"))
        }
        "INSERT" => parse_insert(p, ctx),
        "UPDATE" | "DELETE" => Ok(Statement::Dml(Box::new(upstream(
            p.parse_statement(),
            &tok,
        )?))),
        "MERGE" => parse_merge(p),
        "CREATE" => parse_create(p, ctx),
        "ALTER" => parse_alter(p, ctx),
        "DROP" => parse_drop(p, ctx),
        "UNDROP" => parse_undrop(p, ctx),
        "SHOW" => parse_show(p, ctx),
        "DESCRIBE" => parse_describe(p, ctx),
        "DESC" => Err(synonym_stmt(&tok, "desc", "DESCRIBE")),
        "USE" => parse_use(p),
        "EXPLAIN" => parse_explain(p, ctx),
        "BEGIN" | "COMMIT" | "ROLLBACK" | "START" | "END" => parse_transaction(p, ctx, &word),
        "GRANT" => parse_grant(p),
        "REVOKE" => parse_revoke(p),
        "EXECUTE" => {
            p.next_token();
            let at = p.peek_token();
            if eat(p, "TASK") {
                ctx.use_feature("pipeline.task", &at)?;
                Ok(Statement::ExecuteTask(parse_object_name(p)?))
            } else {
                Err(syntax_at(&at, "only EXECUTE TASK is a LakeSpace statement"))
            }
        }
        "COPY" => parse_copy(p, ctx).map(|c| Statement::Copy(Box::new(c))),
        "GET" => {
            p.next_token();
            let at = p.peek_token();
            let stage = parse_stage_ref(p)?;
            if stage.path.is_none() {
                return Err(syntax_at(&at, "GET reads one file of a stage")
                    .with_hint("write GET @stage/path/to/file"));
            }
            Ok(Statement::Get(stage))
        }
        "PUT" => {
            p.next_token();
            parse_put(p).map(Statement::Put)
        }
        "LIST" | "REMOVE" => {
            p.next_token();
            let stage = parse_stage_ref(p)?;
            let like = if eat(p, "LIKE") {
                Some(parse_string(p)?)
            } else {
                None
            };
            let files = StageFiles { stage, like };
            Ok(if word == "LIST" {
                Statement::List(files)
            } else {
                Statement::Remove(files)
            })
        }
        "CALL" => parse_call(p).map(Statement::Call),
        "CANCEL" => {
            p.next_token();
            let at = p.peek_token();
            if eat(p, "QUERY") {
                Ok(Statement::CancelQuery(parse_string(p)?))
            } else {
                Err(syntax_at(&at, "only CANCEL QUERY is a LakeSpace statement")
                    .with_hint("write CANCEL QUERY '<query id>'"))
            }
        }
        "COMMENT" => Err(syntax_at(&tok, "COMMENT ON is not a LakeSpace statement")
            .with_hint("use ALTER <kind> <name> SET COMMENT = '...'")),
        "TRUNCATE" => Err(syntax_at(&tok, "TRUNCATE is not a LakeSpace statement")
            .with_hint("use DELETE FROM <table> or INSERT OVERWRITE")),
        "OPTIMIZE" => Err(syntax_at(&tok, "OPTIMIZE is an action on ALTER TABLE")
            .with_hint("use ALTER TABLE <table> OPTIMIZE")),
        "SET" | "UNSET" => Err(syntax_at(&tok, "session settings use ALTER SESSION")
            .with_hint("use ALTER SESSION SET <parameter> = <value>")),
        _ => Err(syntax_at(
            &tok,
            format!("{} is not a LakeSpace statement", word.to_lowercase()),
        )),
    }
}

// ---------------------------------------------------------------------------
// DML entry points

fn parse_insert(p: &mut Parser, ctx: &mut Ctx) -> Result<Statement> {
    let tok = p.peek_token();
    if peek_nth_is(p, 1, "ALL") || peek_nth_is(p, 1, "FIRST") {
        let at = p.peek_nth_token(1);
        return Err(reserved("dml.insert_multi_table", &at));
    }
    // INSERT [OVERWRITE] INTO name BY NAME query
    let mut n = 1;
    if peek_nth_is(p, n, "OVERWRITE") {
        n += 1;
    }
    if peek_nth_is(p, n, "INTO") {
        n += 1;
        if matches!(p.peek_nth_token_ref(n).token, Token::Word(_)) {
            n += 1;
            while p.peek_nth_token_ref(n).token == Token::Period
                && matches!(p.peek_nth_token_ref(n + 1).token, Token::Word(_))
            {
                n += 2;
            }
            if peek_nth_is(p, n, "BY") && peek_nth_is(p, n + 1, "NAME") {
                p.next_token();
                let overwrite = eat(p, "OVERWRITE");
                expect_word(p, "INTO")?;
                let table = parse_object_name(p)?;
                expect_words(p, &["BY", "NAME"])?;
                let _ = ctx;
                return Ok(Statement::InsertByName {
                    overwrite,
                    table,
                    source: parse_query(p)?,
                });
            }
        }
    }
    Ok(Statement::Dml(Box::new(upstream(
        p.parse_statement(),
        &tok,
    )?)))
}

fn parse_merge(p: &mut Parser) -> Result<Statement> {
    let tok = p.peek_token();
    // `UPDATE ALL BY NAME` / `INSERT ALL BY NAME` are LakeSpace v1 forms the
    // upstream parser cannot read; they are not implemented in this frontend yet.
    let mut i = 0;
    loop {
        let t = p.peek_nth_token_ref(i);
        if matches!(t.token, Token::EOF | Token::SemiColon) {
            break;
        }
        if (is_word(t, "UPDATE") || is_word(t, "INSERT"))
            && peek_nth_is(p, i + 1, "ALL")
            && peek_nth_is(p, i + 2, "BY")
        {
            let at = p.peek_nth_token(i + 1);
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "merge by name is not implemented yet",
            )
            .with_feature("dml.merge_by_name")
            .at(location(&at)));
        }
        i += 1;
    }
    Ok(Statement::Dml(Box::new(upstream(
        p.parse_statement(),
        &tok,
    )?)))
}

// ---------------------------------------------------------------------------
// Kinds

/// Parses the kind keywords after CREATE/ALTER/DROP/UNDROP/DESCRIBE.
fn parse_kind(p: &mut Parser) -> Result<(ObjectKind, TokenWithSpan)> {
    let tok = p.peek_token();
    let word = word_upper(&tok).unwrap_or_default();
    match word.as_str() {
        "TEMPORARY" | "TEMP" | "TRANSIENT" | "VOLATILE" | "ICEBERG" | "EXTERNAL" | "HYBRID"
        | "EVENT" => {
            return Err(syntax_at(
                &tok,
                format!("there is no {} table kind", word.to_lowercase()),
            )
            .with_hint("CREATE TABLE always creates a managed Iceberg v3 table"));
        }
        "MATERIALIZED" => {
            return Err(syntax_at(&tok, "there is no materialized view")
                .with_hint("use CREATE DYNAMIC TABLE"));
        }
        "FILE" if peek_nth_is(p, 1, "FORMAT") => {
            return Err(reserved("pipeline.file_format_object", &tok));
        }
        _ => {}
    }
    for kind in ObjectKind::ALL {
        let kws = kind.keywords();
        if kws.iter().enumerate().all(|(i, w)| peek_nth_is(p, i, w)) {
            // DYNAMIC TABLE / SEMANTIC VIEW / SECURE VIEW must win over TABLE / VIEW;
            // ALL lists multi-word kinds after their prefixes only where unambiguous.
            for _ in kws {
                p.next_token();
            }
            return Ok((*kind, tok));
        }
    }
    Err(syntax_at(
        &tok,
        format!("expected an object kind, found {}", describe(&tok)),
    ))
}

// ---------------------------------------------------------------------------
// CREATE

fn parse_create(p: &mut Parser, ctx: &mut Ctx) -> Result<Statement> {
    let create_tok = p.next_token();
    if peek_is(p, "OR") && peek_nth_is(p, 1, "ALTER") {
        let at = p.peek_token();
        return Err(reserved("ddl.create_or_alter", &at));
    }
    let or_replace = eat_all(p, &["OR", "REPLACE"]);
    let (kind, kind_tok) = parse_kind(p)?;
    ctx.use_kind(kind, &kind_tok)?;
    let if_not_exists = eat_all(p, &["IF", "NOT", "EXISTS"]);
    if or_replace && if_not_exists {
        return Err(LakeSpaceError::new(
            ErrorCode::PropertyConflict,
            "or replace and if not exists cannot be combined",
        )
        .with_hint("keep one of them")
        .at(location(&create_tok)));
    }
    let name = parse_object_name(p)?;
    if kind == ObjectKind::Role && or_replace {
        protected_role(&name, &create_tok)?;
    }
    let table = table_for(kind);
    let body = match kind {
        ObjectKind::Database => {
            let mut from_connection = None;
            if peek_is(p, "FROM") && peek_nth_is(p, 1, "CONNECTION") {
                let at = p.next_token();
                p.next_token();
                ctx.use_feature("ddl.linked_database", &at)?;
                from_connection = Some(parse_object_name(p)?);
            }
            reject_clone(p)?;
            CreateBody::Database {
                from_connection,
                properties: parse_properties(p, table)?,
            }
        }
        ObjectKind::Schema => {
            reject_clone(p)?;
            CreateBody::Schema {
                clone: None,
                properties: parse_properties(p, table)?,
            }
        }
        ObjectKind::Table => CreateBody::Table(parse_create_table(p, ctx)?),
        ObjectKind::View | ObjectKind::SecureView => {
            let columns = parse_view_columns(p)?;
            let properties = parse_properties(p, table)?;
            expect_word(p, "AS")?;
            CreateBody::View {
                secure: kind == ObjectKind::SecureView,
                columns,
                properties,
                query: parse_query(p)?,
            }
        }
        ObjectKind::DynamicTable => {
            let columns = parse_view_columns(p)?;
            let (partition_by, cluster_by) = parse_table_clauses(p)?;
            let at = p.peek_token();
            let properties = parse_properties(p, table)?;
            require(&properties, &["TARGET_LAG"], &at)?;
            expect_word(p, "AS")?;
            CreateBody::DynamicTable(CreateDynamicTable {
                columns,
                partition_by,
                cluster_by,
                properties,
                query: parse_query(p)?,
            })
        }
        ObjectKind::Stream => {
            expect_word(p, "ON")?;
            let on = p.peek_token();
            if !eat(p, "TABLE") {
                return Err(
                    syntax_at(&on, "a stream reads a table").with_hint("write ON TABLE <name>")
                );
            }
            let on_table = parse_object_name(p)?;
            let at = if eat(p, "AT") {
                Some(parse_point(p)?)
            } else {
                None
            };
            CreateBody::Stream {
                on_table,
                at,
                properties: parse_properties(p, table)?,
            }
        }
        ObjectKind::Task => CreateBody::Task(parse_create_task(p, ctx)?),
        ObjectKind::Stage => CreateBody::Stage {
            properties: parse_properties(p, table)?,
        },
        ObjectKind::Function => CreateBody::Function(parse_create_function(p, ctx, table)?),
        ObjectKind::Pipe => {
            let properties = parse_properties(p, table)?;
            expect_word(p, "AS")?;
            let at = p.peek_token();
            if !peek_is(p, "COPY") {
                return Err(syntax_at(&at, "a pipe body is one COPY INTO statement"));
            }
            CreateBody::Pipe {
                properties,
                copy: Box::new(parse_copy(p, ctx)?),
            }
        }
        ObjectKind::Connection => {
            let at = p.peek_token();
            let properties = parse_properties(p, table)?;
            require(&properties, &["TYPE", "ENDPOINT", "SECRET"], &at)?;
            CreateBody::Connection { properties }
        }
        ObjectKind::Role => CreateBody::Role {
            properties: parse_properties(p, table)?,
        },
        ObjectKind::User => CreateBody::User {
            properties: parse_properties(p, table)?,
        },
        ObjectKind::Model => {
            let at = p.peek_token();
            let properties = parse_properties(p, table)?;
            require(&properties, &["TYPE"], &at)?;
            expect_word(p, "AS")?;
            CreateBody::Model {
                properties,
                query: parse_query(p)?,
            }
        }
        ObjectKind::RowAccessPolicy | ObjectKind::MaskingPolicy => {
            let policy = parse_policy(p, ctx, kind)?;
            if kind == ObjectKind::RowAccessPolicy {
                CreateBody::RowAccessPolicy(policy)
            } else {
                CreateBody::MaskingPolicy(policy)
            }
        }
        // Phase 2 kinds were rejected by `use_kind`.
        ObjectKind::Tag | ObjectKind::SemanticView => {
            return Err(reserved(kind.feature().unwrap_or("gov.tag"), &kind_tok));
        }
    };
    Ok(Statement::Create(Box::new(Create {
        or_replace,
        if_not_exists,
        name,
        body,
    })))
}

/// The rest of `CREATE FUNCTION f`: `(x type, ...) RETURNS type [LANGUAGE
/// SQL] [COMMENT = '...'] AS '<expression>'`, or the body between `$$` and
/// `$$` (ddl.md §10). SQL is the only language: Python, Java and
/// JavaScript functions are not served.
fn parse_create_function(
    p: &mut Parser,
    ctx: &mut Ctx,
    table: properties::Table,
) -> Result<CreateFunction> {
    expect_token(p, Token::LParen)?;
    let mut params: Vec<(Ident, LakeSpaceType)> = Vec::new();
    if !p.consume_token(&Token::RParen) {
        loop {
            let name = parse_ident(p)?;
            if params.iter().any(|(n, _)| folded(n) == folded(&name)) {
                return Err(LakeSpaceError::new(
                    ErrorCode::SyntaxError,
                    format!("argument {} is named twice", folded(&name)),
                )
                .at_if_unset(span_position(name.span)));
            }
            let t = lakespace_type(p, ctx)?;
            params.push((name, t));
            if !p.consume_token(&Token::Comma) {
                break;
            }
        }
        expect_token(p, Token::RParen)?;
    }
    expect_word(p, "RETURNS")?;
    let at = p.peek_token();
    if peek_is(p, "TABLE") {
        return Err(LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            "a function that returns a table is not served",
        )
        .with_hint("return one value, or create a view")
        .at(location(&at)));
    }
    let returns = lakespace_type(p, ctx)?;
    if eat(p, "LANGUAGE") {
        let language = p.next_token();
        if word_upper(&language).as_deref() != Some("SQL") {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "only SQL functions are served",
            )
            .with_hint("write the body as one SQL expression")
            .at(location(&language)));
        }
    }
    let properties = parse_properties(p, table)?;
    expect_word(p, "AS")?;
    let tok = p.next_token();
    let body = match &tok.token {
        Token::SingleQuotedString(s) => s.clone(),
        Token::DollarQuotedString(s) => s.value.clone(),
        _ => {
            return Err(syntax_at(&tok, "a function body is a string")
                .with_hint("write AS '<expression>' or AS $$<expression>$$"));
        }
    };
    if body.trim().is_empty() {
        return Err(syntax_at(&tok, "a function body is one expression"));
    }
    Ok(CreateFunction {
        params,
        returns,
        properties,
        body,
    })
}

fn reject_clone(p: &mut Parser) -> Result<()> {
    if peek_is(p, "CLONE") {
        let at = p.peek_token();
        return Err(reserved("ddl.clone", &at));
    }
    Ok(())
}

fn protected_role(name: &ObjectName, at: &TokenWithSpan) -> Result<()> {
    if name.to_string().eq_ignore_ascii_case("accountadmin") {
        return Err(LakeSpaceError::new(
            ErrorCode::PermissionDenied,
            "accountadmin is a protected role",
        )
        .at(location(at)));
    }
    Ok(())
}

fn lakespace_type(p: &mut Parser, ctx: &mut Ctx) -> Result<LakeSpaceType> {
    let at = p.peek_token();
    let t = parse_type(p)?;
    if let Some(f) = t.later_phase_feature() {
        ctx.use_feature(f, &at)?;
    }
    Ok(t)
}

fn parse_view_columns(p: &mut Parser) -> Result<Vec<ViewColumn>> {
    let mut cols = Vec::new();
    if p.consume_token(&Token::LParen) {
        loop {
            let name = parse_ident(p)?;
            let comment = if eat(p, "COMMENT") {
                expect_token(p, Token::Eq)?;
                Some(parse_string(p)?)
            } else {
                None
            };
            cols.push(ViewColumn { name, comment });
            if !p.consume_token(&Token::Comma) {
                break;
            }
        }
        expect_token(p, Token::RParen)?;
    }
    Ok(cols)
}

fn parse_partition_transform(p: &mut Parser) -> Result<PartitionTransform> {
    let tok = p.peek_token();
    let word = word_upper(&tok).unwrap_or_default();
    let call = p.peek_nth_token_ref(1).token == Token::LParen;
    if call {
        match word.as_str() {
            "YEAR" | "MONTH" | "DAY" | "HOUR" => {
                p.next_token();
                p.next_token();
                let c = parse_ident(p)?;
                expect_token(p, Token::RParen)?;
                return Ok(match word.as_str() {
                    "YEAR" => PartitionTransform::Year(c),
                    "MONTH" => PartitionTransform::Month(c),
                    "DAY" => PartitionTransform::Day(c),
                    _ => PartitionTransform::Hour(c),
                });
            }
            "BUCKET" | "TRUNCATE" => {
                p.next_token();
                p.next_token();
                let n = parse_uint(p)?;
                expect_token(p, Token::Comma)?;
                let c = parse_ident(p)?;
                expect_token(p, Token::RParen)?;
                return Ok(if word == "BUCKET" {
                    PartitionTransform::Bucket(n, c)
                } else {
                    PartitionTransform::Truncate(n, c)
                });
            }
            _ => {
                return Err(syntax_at(
                    &tok,
                    format!("{} is not a partition transform", word.to_lowercase()),
                )
                .with_hint("use a column, YEAR, MONTH, DAY, HOUR, BUCKET or TRUNCATE"));
            }
        }
    }
    Ok(PartitionTransform::Identity(parse_ident(p)?))
}

fn parse_transforms(p: &mut Parser) -> Result<Vec<PartitionTransform>> {
    expect_token(p, Token::LParen)?;
    let mut out = vec![parse_partition_transform(p)?];
    while p.consume_token(&Token::Comma) {
        out.push(parse_partition_transform(p)?);
    }
    expect_token(p, Token::RParen)?;
    Ok(out)
}

fn parse_table_clauses(p: &mut Parser) -> Result<(Vec<PartitionTransform>, Vec<Ident>)> {
    let mut partition_by = Vec::new();
    let mut cluster_by = Vec::new();
    loop {
        let tok = p.peek_token();
        if eat_all(p, &["PARTITION", "BY"]) {
            if !partition_by.is_empty() {
                return Err(LakeSpaceError::new(
                    ErrorCode::PropertyConflict,
                    "partition by is given twice",
                )
                .at(location(&tok)));
            }
            partition_by = parse_transforms(p)?;
        } else if eat_all(p, &["CLUSTER", "BY"]) {
            if !cluster_by.is_empty() {
                return Err(LakeSpaceError::new(
                    ErrorCode::PropertyConflict,
                    "cluster by is given twice",
                )
                .at(location(&tok)));
            }
            cluster_by = parse_paren_ident_list(p)?;
        } else {
            let w = word_upper(&tok).unwrap_or_default();
            if matches!(
                w.as_str(),
                "USING"
                    | "ENGINE"
                    | "DISTRIBUTED"
                    | "PROPERTIES"
                    | "PARTITIONED"
                    | "DUPLICATE"
                    | "LOCATION"
            ) {
                return Err(syntax_at(
                    &tok,
                    format!("{} is not a LakeSpace table clause", w.to_lowercase()),
                )
                .with_hint("a table takes PARTITION BY, CLUSTER BY and KEY = value properties"));
            }
            return Ok((partition_by, cluster_by));
        }
    }
}

fn parse_column_def(p: &mut Parser, ctx: &mut Ctx) -> Result<ColumnDef> {
    let name = parse_ident(p)?;
    let data_type = lakespace_type(p, ctx)?;
    let mut col = ColumnDef {
        name,
        data_type,
        not_null: false,
        default: None,
        comment: None,
        masking_policy: None,
    };
    loop {
        let tok = p.peek_token();
        let dup = |what: &str| {
            LakeSpaceError::new(
                ErrorCode::PropertyConflict,
                format!("{what} is given twice"),
            )
            .at(location(&tok))
        };
        if eat_all(p, &["NOT", "NULL"]) {
            if col.not_null {
                return Err(dup("not null"));
            }
            col.not_null = true;
        } else if eat(p, "DEFAULT") {
            if col.default.is_some() {
                return Err(dup("default"));
            }
            col.default = Some(Box::new(parse_expr(p)?));
        } else if eat(p, "COMMENT") {
            if col.comment.is_some() {
                return Err(dup("comment"));
            }
            expect_token(p, Token::Eq)?;
            col.comment = Some(parse_string(p)?);
        } else if eat_all(p, &["WITH", "MASKING", "POLICY"]) {
            ctx.use_feature("ddl.column_masking_policy", &tok)?;
            col.masking_policy = Some(parse_object_name(p)?);
        } else if peek_is(p, "NULL") {
            return Err(
                syntax_at(&tok, "columns are nullable unless NOT NULL is written")
                    .with_hint("remove NULL"),
            );
        } else if peek_is(p, "PRIMARY") || peek_is(p, "UNIQUE") || peek_is(p, "REFERENCES") {
            return Err(syntax_at(&tok, "constraints are written after the columns")
                .with_hint("add PRIMARY KEY (column) as a table element"));
        } else if peek_is(p, "AUTOINCREMENT") || peek_is(p, "IDENTITY") || peek_is(p, "COLLATE") {
            return Err(syntax_at(
                &tok,
                format!("{} is not a LakeSpace column option", describe(&tok)),
            ));
        } else {
            return Ok(col);
        }
    }
}

fn parse_create_table(p: &mut Parser, ctx: &mut Ctx) -> Result<CreateTable> {
    reject_clone(p)?;
    if peek_is(p, "LIKE") {
        let at = p.peek_token();
        return Err(
            syntax_at(&at, "CREATE TABLE ... LIKE is not a LakeSpace form")
                .with_hint("use CREATE TABLE ... AS SELECT"),
        );
    }
    let mut t = CreateTable {
        columns: Vec::new(),
        primary_key: None,
        partition_by: Vec::new(),
        cluster_by: Vec::new(),
        properties: Vec::new(),
        as_query: None,
        clone: None,
    };
    let mut has_elements = false;
    if p.consume_token(&Token::LParen) {
        has_elements = true;
        loop {
            let tok = p.peek_token();
            if peek_is(p, "CONSTRAINT") || peek_is(p, "PRIMARY") {
                let name = if eat(p, "CONSTRAINT") {
                    Some(parse_ident(p)?)
                } else {
                    None
                };
                expect_words(p, &["PRIMARY", "KEY"])?;
                let cols = parse_paren_ident_list(p)?;
                if peek_is(p, "NOT") && peek_nth_is(p, 1, "ENFORCED") {
                    let at = p.peek_token();
                    return Err(
                        syntax_at(&at, "NOT ENFORCED is implied").with_hint("remove NOT ENFORCED")
                    );
                }
                if t.primary_key.is_some() {
                    return Err(LakeSpaceError::new(
                        ErrorCode::PropertyConflict,
                        "primary key is given twice",
                    )
                    .at(location(&tok)));
                }
                t.primary_key = Some((name, cols));
            } else if peek_is(p, "UNIQUE") || peek_is(p, "FOREIGN") || peek_is(p, "CHECK") {
                return Err(syntax_at(
                    &tok,
                    "the only table constraint is an informational PRIMARY KEY",
                ));
            } else {
                t.columns.push(parse_column_def(p, ctx)?);
            }
            if !p.consume_token(&Token::Comma) {
                break;
            }
        }
        expect_token(p, Token::RParen)?;
    }
    let (partition_by, cluster_by) = parse_table_clauses(p)?;
    t.partition_by = partition_by;
    t.cluster_by = cluster_by;
    t.properties = parse_properties(p, table_for(ObjectKind::Table))?;
    let at = p.peek_token();
    if eat(p, "AS") {
        t.as_query = Some(parse_query(p)?);
    } else if !has_elements {
        return Err(syntax_at(&at, "expected column definitions or AS query"));
    }
    if has_elements && t.columns.is_empty() {
        return Err(syntax_at(&at, "a table needs at least one column"));
    }
    Ok(t)
}

fn parse_point(p: &mut Parser) -> Result<Point> {
    expect_token(p, Token::LParen)?;
    let tok = p.next_token();
    let word = word_upper(&tok).unwrap_or_default();
    expect_token(p, Token::RArrow)?;
    let point = match word.as_str() {
        "SNAPSHOT" => Point::Snapshot(parse_uint(p)?),
        "TIMESTAMP" => Point::Timestamp(Box::new(parse_expr(p)?)),
        "OFFSET" => Point::Offset(properties::parse_duration(p)?),
        "QUERY" => Point::Query(parse_string(p)?),
        "STATEMENT" => return Err(synonym_stmt(&tok, "statement", "QUERY =>")),
        _ => {
            return Err(syntax_at(
                &tok,
                "expected SNAPSHOT, TIMESTAMP, OFFSET or QUERY",
            ));
        }
    };
    expect_token(p, Token::RParen)?;
    Ok(point)
}

fn parse_create_task(p: &mut Parser, ctx: &mut Ctx) -> Result<CreateTask> {
    let after = if eat(p, "AFTER") {
        parse_name_list(p)?
    } else {
        Vec::new()
    };
    let mut when = None;
    if eat(p, "WHEN") {
        let parse_cond = |p: &mut Parser| -> Result<ObjectName> {
            let at = p.peek_token();
            if !eat(p, "STREAM") {
                return Err(syntax_at(&at, "a task condition is STREAM <name> HAS DATA"));
            }
            let name = parse_object_name(p)?;
            expect_words(p, &["HAS", "DATA"])?;
            Ok(name)
        };
        let first = parse_cond(p)?;
        let mut rest = Vec::new();
        loop {
            let c = if eat(p, "AND") {
                Connective::And
            } else if eat(p, "OR") {
                Connective::Or
            } else {
                break;
            };
            rest.push((c, parse_cond(p)?));
        }
        when = Some((first, rest));
    }
    let at = p.peek_token();
    let properties = parse_properties(p, table_for(ObjectKind::Task))?;
    let has = |k: &str| properties.iter().any(|pr| pr.key == k);
    let python = properties
        .iter()
        .any(|pr| pr.key == "LANGUAGE" && pr.value.to_string() == "PYTHON");
    if has("FINALIZER_OF") && (!after.is_empty() || has("SCHEDULE")) {
        return Err(LakeSpaceError::new(
            ErrorCode::InvalidProperty,
            "a finalizer has neither AFTER nor SCHEDULE",
        )
        .at(location(&at)));
    }
    if !after.is_empty() && has("SCHEDULE") {
        return Err(LakeSpaceError::new(
            ErrorCode::InvalidProperty,
            "a child task (AFTER) has no schedule",
        )
        .at(location(&at)));
    }
    if after.is_empty() && !has("FINALIZER_OF") && !has("SCHEDULE") && when.is_none() {
        return Err(LakeSpaceError::new(
            ErrorCode::InvalidProperty,
            "a root task needs SCHEDULE, WHEN or both",
        )
        .at(location(&at)));
    }
    if !python && (has("RUNTIME_VERSION") || has("PACKAGES")) {
        return Err(LakeSpaceError::new(
            ErrorCode::InvalidProperty,
            "runtime_version and packages apply to LANGUAGE = PYTHON only",
        )
        .at(location(&at)));
    }
    expect_word(p, "AS")?;
    let body_tok = p.peek_token();
    let body = match &body_tok.token {
        Token::DollarQuotedString(s) => {
            if !python {
                return Err(syntax_at(&body_tok, "a $$ body needs LANGUAGE = PYTHON"));
            }
            p.next_token();
            TaskBody::Code(s.value.clone())
        }
        _ if python => {
            return Err(syntax_at(
                &body_tok,
                "a Python task body is written between $$ and $$",
            ));
        }
        _ if peek_is(p, "BEGIN") => {
            p.next_token();
            let mut stmts = Vec::new();
            let outer = ctx.in_task_block;
            ctx.in_task_block = true;
            loop {
                if eat(p, "END") {
                    break;
                }
                stmts.push(parse_statement(p, ctx)?);
                expect_token(p, Token::SemiColon)?;
            }
            ctx.in_task_block = outer;
            if stmts.is_empty() {
                return Err(syntax_at(
                    &body_tok,
                    "a task block needs at least one statement",
                ));
            }
            TaskBody::Block(stmts)
        }
        _ => TaskBody::Statement(Box::new(parse_statement(p, ctx)?)),
    };
    Ok(CreateTask {
        after,
        when,
        properties,
        body,
    })
}

fn parse_policy(p: &mut Parser, ctx: &mut Ctx, kind: ObjectKind) -> Result<CreatePolicy> {
    expect_word(p, "ON")?;
    expect_token(p, Token::LParen)?;
    let mut params = Vec::new();
    loop {
        let name = parse_ident(p)?;
        let t = lakespace_type(p, ctx)?;
        params.push((name, t));
        if !p.consume_token(&Token::Comma) {
            break;
        }
    }
    let close = p.peek_token();
    expect_token(p, Token::RParen)?;
    if kind == ObjectKind::MaskingPolicy && params.len() != 1 {
        return Err(syntax_at(
            &close,
            "a masking policy takes exactly one argument",
        ));
    }
    let properties = parse_properties(p, table_for(kind))?;
    expect_word(p, "AS")?;
    let body = p.peek_token();
    let allowed_form = || {
        LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            "a policy body is one CASE on CURRENT_ROLE()",
        )
        .with_hint("write CASE WHEN CURRENT_ROLE() IN (role, ...) THEN ... ELSE ... END")
        .with_feature(kind.feature().unwrap_or_default())
        .at(location(&body))
    };
    if !eat(p, "CASE") || !peek_is(p, "WHEN") {
        return Err(allowed_form());
    }
    let mut branches: Vec<RoleBranch> = Vec::new();
    while eat(p, "WHEN") {
        let test = p.peek_token();
        if !(eat(p, "CURRENT_ROLE")
            && p.consume_token(&Token::LParen)
            && p.consume_token(&Token::RParen))
        {
            return Err(allowed_form().at(location(&test)));
        }
        let (roles, single) = if p.consume_token(&Token::Eq) {
            (vec![parse_ident(p)?], true)
        } else if eat(p, "IN") {
            (parse_paren_ident_list(p)?, false)
        } else {
            return Err(allowed_form().at(location(&test)));
        };
        for r in &roles {
            if branches
                .iter()
                .any(|b| b.roles.iter().any(|o| o.value == r.value))
                || roles.iter().filter(|o| o.value == r.value).count() > 1
            {
                return Err(LakeSpaceError::new(
                    ErrorCode::SyntaxError,
                    format!("role {} is named in two branches", r.value),
                )
                .with_hint("name each role in one branch")
                .at_if_unset(span_position(r.span)));
            }
        }
        expect_word(p, "THEN")?;
        branches.push(RoleBranch {
            roles,
            single,
            result: parse_expr(p)?,
        });
    }
    let else_tok = p.peek_token();
    if !eat(p, "ELSE") {
        return Err(syntax_at(
            &else_tok,
            "a policy needs an ELSE branch for every other role",
        ));
    }
    let otherwise = parse_expr(p)?;
    expect_word(p, "END")?;
    Ok(CreatePolicy {
        params,
        properties,
        branches,
        otherwise,
    })
}

// ---------------------------------------------------------------------------
// ALTER, DROP, UNDROP

fn parse_alter(p: &mut Parser, ctx: &mut Ctx) -> Result<Statement> {
    let alter_tok = p.next_token();
    if peek_is(p, "SESSION") || peek_is(p, "ACCOUNT") {
        let session = eat(p, "SESSION");
        if !session {
            p.next_token();
        }
        let change = parse_property_change(p, SESSION_PARAMETERS)?;
        return Ok(if session {
            Statement::AlterSession(change)
        } else {
            Statement::AlterAccount(change)
        });
    }
    let (kind, kind_tok) = parse_kind(p)?;
    ctx.use_kind(kind, &kind_tok)?;
    let if_exists = eat_all(p, &["IF", "EXISTS"]);
    let name = parse_object_name(p)?;
    if kind == ObjectKind::Role {
        protected_role(&name, &alter_tok)?;
    }
    let tok = p.peek_token();
    let w = word_upper(&tok).unwrap_or_default();
    let table = table_for(kind);
    let action = match w.as_str() {
        "SET" if peek_nth_is(p, 1, "TAGS") => {
            return Err(reserved("gov.tag", &p.peek_nth_token(1)));
        }
        "UNSET" if peek_nth_is(p, 1, "TAGS") => {
            return Err(reserved("gov.tag", &p.peek_nth_token(1)));
        }
        "SET" | "UNSET" if peek_nth_is(p, 1, "SECURE") => {
            return Err(reserved("ddl.secure_view", &p.peek_nth_token(1)));
        }
        "SET" if kind == ObjectKind::Stream && peek_nth_is(p, 1, "MODE") => {
            return Err(LakeSpaceError::new(
                ErrorCode::InvalidProperty,
                "a stream's mode is fixed when it is created",
            )
            .with_hint("use CREATE OR REPLACE STREAM with the new MODE")
            .at(location(&p.peek_nth_token(1))));
        }
        "SET" | "UNSET" => match parse_property_change(p, table)? {
            PropertyChange::Set(props) => AlterAction::Set(props),
            PropertyChange::Unset(keys) => AlterAction::Unset(keys),
        },
        "RENAME" if peek_nth_is(p, 1, "TO") => {
            p.next_token();
            p.next_token();
            AlterAction::RenameTo(parse_object_name(p)?)
        }
        _ => match kind {
            ObjectKind::Table => parse_table_action(p, ctx)?,
            ObjectKind::Task if eat_all(p, &["RESUME", "AFTER"]) => {
                AlterAction::ResumeAfter(parse_string(p)?)
            }
            ObjectKind::Task if eat(p, "RESUME") => AlterAction::Resume,
            ObjectKind::Task if eat(p, "SUSPEND") => AlterAction::Suspend,
            ObjectKind::Task if eat_all(p, &["ADD", "AFTER"]) => {
                AlterAction::AddAfter(parse_name_list(p)?)
            }
            ObjectKind::Task if eat_all(p, &["REMOVE", "AFTER"]) => {
                AlterAction::RemoveAfter(parse_name_list(p)?)
            }
            ObjectKind::DynamicTable | ObjectKind::Pipe if eat(p, "REFRESH") => {
                AlterAction::Refresh(None)
            }
            ObjectKind::DynamicTable | ObjectKind::Pipe if eat(p, "SUSPEND") => {
                AlterAction::Suspend
            }
            ObjectKind::DynamicTable | ObjectKind::Pipe if eat(p, "RESUME") => AlterAction::Resume,
            ObjectKind::Database if eat(p, "REFRESH") => {
                ctx.use_feature("ddl.database_refresh", &tok)?;
                AlterAction::Refresh(if eat(p, "SCHEMA") {
                    Some(parse_ident(p)?)
                } else {
                    None
                })
            }
            ObjectKind::User if eat_all(p, &["RESET", "PASSWORD"]) => AlterAction::ResetPassword,
            _ => {
                return Err(syntax_at(
                    &tok,
                    format!(
                        "expected an action for alter {}, found {}",
                        kind.to_string().to_lowercase(),
                        describe(&tok)
                    ),
                ));
            }
        },
    };
    Ok(Statement::Alter(Box::new(Alter {
        kind,
        if_exists,
        name,
        action,
    })))
}

fn parse_property_change(p: &mut Parser, table: properties::Table) -> Result<PropertyChange> {
    let tok = p.next_token();
    if is_word(&tok, "SET") {
        let at = p.peek_token();
        let props = parse_properties(p, table)?;
        if props.is_empty() {
            return Err(syntax_at(
                &at,
                format!("expected KEY = value, found {}", describe(&at)),
            ));
        }
        Ok(PropertyChange::Set(props))
    } else if is_word(&tok, "UNSET") {
        Ok(PropertyChange::Unset(parse_unset_keys(p, table)?))
    } else {
        Err(syntax_at(&tok, "expected SET or UNSET"))
    }
}

fn parse_table_action(p: &mut Parser, ctx: &mut Ctx) -> Result<AlterAction> {
    let tok = p.peek_token();
    let maint = |ctx: &mut Ctx| ctx.use_feature("maint.actions", &tok);
    let a = if eat_all(p, &["ADD", "COLUMN"]) {
        let if_not_exists = eat_all(p, &["IF", "NOT", "EXISTS"]);
        TableAction::AddColumn {
            if_not_exists,
            column: parse_column_def(p, ctx)?,
        }
    } else if eat_all(p, &["ADD", "ROW", "ACCESS", "POLICY"]) {
        ctx.use_feature("gov.row_access_policy", &tok)?;
        let policy = parse_object_name(p)?;
        expect_word(p, "ON")?;
        TableAction::AddRowAccessPolicy {
            policy,
            columns: parse_paren_ident_list(p)?,
        }
    } else if peek_is(p, "ADD") {
        return Err(
            syntax_at(&tok, "expected ADD COLUMN or ADD ROW ACCESS POLICY")
                .with_hint("write ADD COLUMN"),
        );
    } else if eat_all(p, &["DROP", "COLUMN"]) {
        let if_exists = eat_all(p, &["IF", "EXISTS"]);
        TableAction::DropColumn {
            if_exists,
            name: parse_ident(p)?,
        }
    } else if eat_all(p, &["DROP", "CLUSTER", "BY"]) {
        TableAction::DropClusterBy
    } else if eat_all(p, &["DROP", "ROW", "ACCESS", "POLICY"]) {
        ctx.use_feature("gov.row_access_policy", &tok)?;
        TableAction::DropRowAccessPolicy(parse_object_name(p)?)
    } else if eat_all(p, &["RENAME", "COLUMN"]) {
        let from = parse_ident(p)?;
        expect_word(p, "TO")?;
        TableAction::RenameColumn {
            from,
            to: parse_ident(p)?,
        }
    } else if eat_all(p, &["ALTER", "COLUMN"]) {
        let name = parse_ident(p)?;
        TableAction::AlterColumn {
            name,
            change: parse_column_change(p, ctx)?,
        }
    } else if eat_all(p, &["PARTITION", "BY"]) {
        TableAction::PartitionBy(parse_transforms(p)?)
    } else if eat_all(p, &["CLUSTER", "BY"]) {
        TableAction::ClusterBy(parse_paren_ident_list(p)?)
    } else if peek_is(p, "SWAP") && peek_nth_is(p, 1, "WITH") {
        return Err(reserved("ddl.swap_with", &tok));
    } else if eat(p, "OPTIMIZE") {
        maint(ctx)?;
        let filter = if eat(p, "WHERE") {
            Some(Box::new(parse_expr(p)?))
        } else {
            None
        };
        let options = parse_properties(p, OPTIMIZE_OPTIONS)?;
        return Ok(AlterAction::Maintenance(Maintenance::Optimize {
            filter,
            options,
        }));
    } else if eat_all(p, &["EXPIRE", "SNAPSHOTS"]) {
        maint(ctx)?;
        let at = p.peek_token();
        let keep = if eat_all(p, &["OLDER", "THAN"]) {
            ExpireKeep::OlderThan(properties::parse_duration(p)?)
        } else if eat_all(p, &["RETAIN", "LAST"]) {
            ExpireKeep::RetainLast(parse_uint(p)?)
        } else {
            return Err(syntax_at(
                &at,
                "expected OLDER THAN <duration> or RETAIN LAST <n>",
            ));
        };
        let dry_run = eat_all(p, &["DRY", "RUN"]);
        return Ok(AlterAction::Maintenance(Maintenance::ExpireSnapshots {
            keep,
            dry_run,
        }));
    } else if eat_all(p, &["REMOVE", "ORPHAN", "FILES"]) {
        maint(ctx)?;
        let older_than = if eat_all(p, &["OLDER", "THAN"]) {
            Some(properties::parse_duration(p)?)
        } else {
            None
        };
        let dry_run = eat_all(p, &["DRY", "RUN"]);
        return Ok(AlterAction::Maintenance(Maintenance::RemoveOrphanFiles {
            older_than,
            dry_run,
        }));
    } else if eat_all(p, &["REWRITE", "MANIFESTS"]) {
        maint(ctx)?;
        return Ok(AlterAction::Maintenance(Maintenance::RewriteManifests));
    } else {
        return Err(syntax_at(
            &tok,
            format!("expected a table action, found {}", describe(&tok)),
        ));
    };
    Ok(AlterAction::Table(a))
}

fn parse_column_change(p: &mut Parser, ctx: &mut Ctx) -> Result<ColumnChange> {
    let tok = p.peek_token();
    Ok(if eat_all(p, &["SET", "DATA", "TYPE"]) {
        ColumnChange::SetDataType(lakespace_type(p, ctx)?)
    } else if eat_all(p, &["SET", "NOT", "NULL"]) {
        ColumnChange::SetNotNull
    } else if eat_all(p, &["DROP", "NOT", "NULL"]) {
        ColumnChange::DropNotNull
    } else if eat_all(p, &["SET", "DEFAULT"]) {
        ColumnChange::SetDefault(Box::new(parse_expr(p)?))
    } else if eat_all(p, &["DROP", "DEFAULT"]) {
        ColumnChange::DropDefault
    } else if eat_all(p, &["SET", "COMMENT"]) {
        expect_token(p, Token::Eq)?;
        ColumnChange::SetComment(parse_string(p)?)
    } else if eat_all(p, &["UNSET", "COMMENT"]) {
        ColumnChange::UnsetComment
    } else if eat_all(p, &["SET", "MASKING", "POLICY"]) {
        ctx.use_feature("gov.masking_policy", &tok)?;
        ColumnChange::SetMaskingPolicy(parse_object_name(p)?)
    } else if eat_all(p, &["UNSET", "MASKING", "POLICY"]) {
        ctx.use_feature("gov.masking_policy", &tok)?;
        ColumnChange::UnsetMaskingPolicy
    } else if peek_is(p, "TYPE") || peek_is(p, "SET") && peek_nth_is(p, 1, "TYPE") {
        return Err(syntax_at(&tok, "a column type change is SET DATA TYPE")
            .with_hint("write SET DATA TYPE <type>"));
    } else {
        return Err(syntax_at(
            &tok,
            format!("expected a column change, found {}", describe(&tok)),
        ));
    })
}

fn parse_drop(p: &mut Parser, ctx: &mut Ctx) -> Result<Statement> {
    let drop_tok = p.next_token();
    let (kind, kind_tok) = parse_kind(p)?;
    ctx.use_kind(kind, &kind_tok)?;
    let if_exists = eat_all(p, &["IF", "EXISTS"]);
    let name = parse_object_name(p)?;
    if kind == ObjectKind::Role {
        protected_role(&name, &drop_tok)?;
    }
    let behavior = if eat(p, "CASCADE") {
        Some(DropBehavior::Cascade)
    } else if eat(p, "RESTRICT") {
        Some(DropBehavior::Restrict)
    } else {
        None
    };
    Ok(Statement::Drop(Drop {
        kind,
        if_exists,
        name,
        behavior,
    }))
}

fn parse_undrop(p: &mut Parser, ctx: &mut Ctx) -> Result<Statement> {
    let tok = p.next_token();
    ctx.use_feature("ddl.undrop", &tok)?;
    let (kind, kind_tok) = parse_kind(p)?;
    ctx.use_kind(kind, &kind_tok)?;
    let name = parse_object_name(p)?;
    let rename_to = if eat_all(p, &["RENAME", "TO"]) {
        Some(parse_object_name(p)?)
    } else {
        None
    };
    Ok(Statement::Undrop(Undrop {
        kind,
        name,
        rename_to,
    }))
}

// ---------------------------------------------------------------------------
// SHOW, DESCRIBE, USE, EXPLAIN, transactions

/// Plural show kinds, each with the feature that gates it.
const SHOW_KINDS: &[(&[&str], Option<&str>)] = &[
    (&["DATABASES"], None),
    (&["SCHEMAS"], None),
    (&["TABLES"], None),
    (&["VIEWS"], None),
    (&["DYNAMIC", "TABLES"], Some("pipeline.dynamic_table")),
    (&["STREAMS"], Some("pipeline.stream")),
    (&["TASKS"], Some("pipeline.task")),
    (&["TASK", "RUNS"], Some("pipeline.task")),
    (&["LOADS"], None),
    (&["STAGES"], None),
    (&["USER", "FUNCTIONS"], None),
    (&["PIPES"], Some("pipeline.pipe")),
    (&["CONNECTIONS"], Some("ddl.connection")),
    (&["ROLES"], None),
    (&["USERS"], None),
    (&["MODELS"], Some("ddl.model")),
    (&["SEMANTIC", "VIEWS"], Some("ddl.semantic_view")),
    (
        &["ROW", "ACCESS", "POLICIES"],
        Some("gov.row_access_policy"),
    ),
    (&["MASKING", "POLICIES"], Some("gov.masking_policy")),
    (&["TAGS"], Some("gov.tag")),
    (&["COLUMNS"], None),
    (&["FUNCTIONS"], None),
    (&["PARAMETERS"], None),
    (&["QUERIES"], None),
    (&["TABLE", "HEALTH"], Some("maint.table_health")),
];

fn parse_show_kind(p: &mut Parser, ctx: &mut Ctx) -> Result<Vec<&'static str>> {
    let tok = p.peek_token();
    for (words, feat) in SHOW_KINDS {
        if words.iter().enumerate().all(|(i, w)| peek_nth_is(p, i, w)) {
            if let Some(f) = feat {
                ctx.use_feature(f, &tok)?;
            }
            for _ in *words {
                p.next_token();
            }
            return Ok(words.to_vec());
        }
    }
    if peek_is(p, "TERSE") {
        return Err(syntax_at(&tok, "SHOW has no TERSE form")
            .with_hint("select the columns you need from information_schema"));
    }
    Err(syntax_at(
        &tok,
        format!("expected what to show, found {}", describe(&tok)),
    ))
}

fn parse_scope(p: &mut Parser) -> Result<Scope> {
    let tok = p.next_token();
    let w = word_upper(&tok).unwrap_or_default();
    Ok(match w.as_str() {
        "ACCOUNT" => Scope::Account,
        "SESSION" => Scope::Session,
        "DATABASE" => Scope::Database(parse_object_name(p)?),
        "SCHEMA" => Scope::Schema(parse_object_name(p)?),
        "TABLE" => Scope::Table(parse_object_name(p)?),
        "ROLE" => Scope::Role(parse_ident(p)?),
        "USER" => Scope::User(parse_ident(p)?),
        _ => {
            return Err(syntax_at(
                &tok,
                "expected ACCOUNT, DATABASE, SCHEMA, TABLE, SESSION, ROLE or USER",
            ));
        }
    })
}

/// The scope of a `SHOW`: a scope keyword, or as in Snowflake a bare name,
/// which names a schema (`SHOW TABLES IN lake.sales`).
fn parse_show_scope(p: &mut Parser) -> Result<Scope> {
    const KEYWORDS: [&str; 7] = [
        "ACCOUNT", "SESSION", "DATABASE", "SCHEMA", "TABLE", "ROLE", "USER",
    ];
    let tok = p.peek_token();
    let bare = match &tok.token {
        Token::Word(w) => {
            w.quote_style.is_some() || !KEYWORDS.contains(&w.value.to_uppercase().as_str())
        }
        _ => false,
    };
    if bare && !peek_is(p, "LIMIT") {
        return Ok(Scope::Schema(parse_object_name(p)?));
    }
    parse_scope(p)
}

fn parse_show(p: &mut Parser, ctx: &mut Ctx) -> Result<Statement> {
    p.next_token();
    let tok = p.peek_token();
    if eat_all(p, &["EFFECTIVE", "ACCESS"]) {
        let at = p.peek_token();
        if !eat_all(p, &["TO", "ROLE"]) {
            return Err(syntax_at(&at, "SHOW EFFECTIVE ACCESS names a role")
                .with_hint("write TO ROLE <role> ON TABLE <table>"));
        }
        let role = parse_ident(p)?;
        let at = p.peek_token();
        if !eat_all(p, &["ON", "TABLE"]) {
            return Err(syntax_at(&at, "SHOW EFFECTIVE ACCESS names a table")
                .with_hint("write ON TABLE <table>"));
        }
        let table = parse_object_name(p)?;
        return Ok(Statement::ShowGrants(ShowGrants::Effective { role, table }));
    }
    if eat(p, "GRANTS") {
        let at = p.peek_token();
        let g = if eat(p, "ON") {
            ShowGrants::On(parse_grant_target(p)?.0)
        } else if eat_all(p, &["TO", "ROLE"]) {
            ShowGrants::ToRole(parse_ident(p)?)
        } else if eat_all(p, &["TO", "USER"]) {
            ShowGrants::ToUser(parse_ident(p)?)
        } else if eat_all(p, &["OF", "ROLE"]) {
            ShowGrants::OfRole(parse_ident(p)?)
        } else {
            return Err(syntax_at(&at, "SHOW GRANTS names its scope").with_hint(
                "write ON <kind> <name>, TO ROLE <role>, TO USER <user> or OF ROLE <role>",
            ));
        };
        return Ok(Statement::ShowGrants(g));
    }
    let _ = tok;
    let kind = parse_show_kind(p, ctx)?;
    let like = if eat(p, "LIKE") {
        Some(parse_string(p)?)
    } else {
        None
    };
    let at = p.peek_token();
    if peek_is(p, "STARTS") || peek_is(p, "FROM") {
        return Err(
            syntax_at(&at, format!("{} is not a SHOW clause", describe(&at)))
                .with_hint("use LIKE or IN"),
        );
    }
    let scope = if eat(p, "IN") {
        Some(parse_show_scope(p)?)
    } else {
        None
    };
    let limit = if eat(p, "LIMIT") {
        Some(parse_uint(p)?)
    } else {
        None
    };
    Ok(Statement::Show(Show {
        kind,
        like,
        scope,
        limit,
    }))
}

fn parse_describe(p: &mut Parser, ctx: &mut Ctx) -> Result<Statement> {
    p.next_token();
    if eat(p, "SESSION") {
        return Ok(Statement::Describe(Describe::Session));
    }
    if eat(p, "QUERY") {
        return Ok(Statement::Describe(Describe::Query(parse_string(p)?)));
    }
    let at = p.peek_token();
    let (kind, kind_tok) = parse_kind(p).map_err(|_| {
        syntax_at(&at, "DESCRIBE names the object kind").with_hint("write DESCRIBE TABLE <name>")
    })?;
    ctx.use_kind(kind, &kind_tok)?;
    Ok(Statement::Describe(Describe::Object(
        kind,
        parse_object_name(p)?,
    )))
}

fn parse_use(p: &mut Parser) -> Result<Statement> {
    p.next_token();
    let tok = p.peek_token();
    if eat(p, "DATABASE") {
        return Ok(Statement::Use(Use::Database(parse_object_name(p)?)));
    }
    if eat(p, "SCHEMA") {
        return Ok(Statement::Use(Use::Schema(parse_object_name(p)?)));
    }
    if peek_is(p, "SECONDARY") {
        return Err(syntax_at(&tok, "a LakeSpace session has one active role")
            .with_hint("use USE ROLE <role>"));
    }
    if eat(p, "ROLE") {
        return Ok(Statement::Use(Use::Role(parse_ident(p)?)));
    }
    Err(syntax_at(&tok, "USE names the kind")
        .with_hint("write USE DATABASE, USE SCHEMA or USE ROLE"))
}

fn parse_explain(p: &mut Parser, ctx: &mut Ctx) -> Result<Statement> {
    p.next_token();
    let mode = if eat(p, "LOGICAL") {
        Some(ExplainMode::Logical)
    } else if eat(p, "PHYSICAL") {
        Some(ExplainMode::Physical)
    } else if eat(p, "DISTRIBUTED") {
        Some(ExplainMode::Distributed)
    } else {
        None
    };
    let analyze = eat(p, "ANALYZE");
    let statement = parse_statement(p, ctx)?;
    Ok(Statement::Explain(Box::new(Explain {
        mode,
        analyze,
        statement,
    })))
}

fn parse_transaction(p: &mut Parser, ctx: &mut Ctx, word: &str) -> Result<Statement> {
    let tok = p.next_token();
    if ctx.in_task_block {
        return Err(syntax_at(
            &tok,
            "a task block is not a transaction; BEGIN, COMMIT and ROLLBACK are not allowed in it",
        )
        .with_hint("use one statement, for example MERGE, for an atomic write"));
    }
    let next = p.peek_token();
    match word {
        "START" => {
            if eat(p, "TRANSACTION") {
                return Err(synonym_stmt(&tok, "start transaction", "BEGIN"));
            }
            Err(syntax_at(&tok, "start is not a LakeSpace statement"))
        }
        "END" => Err(synonym_stmt(&tok, "end", "COMMIT")),
        _ => {
            if peek_is(p, "TRANSACTION") || peek_is(p, "WORK") || peek_is(p, "NAME") {
                return Err(synonym_stmt(
                    &next,
                    &format!("{} {}", word.to_lowercase(), describe(&next)),
                    word,
                ));
            }
            if word == "ROLLBACK" && peek_is(p, "TO") {
                return Err(syntax_at(&next, "LakeSpace has no savepoints"));
            }
            Ok(match word {
                "BEGIN" => Statement::Begin,
                "COMMIT" => Statement::Commit,
                _ => Statement::Rollback,
            })
        }
    }
}

// ---------------------------------------------------------------------------
// GRANT and REVOKE

const PLURAL_KINDS: &[(&str, ObjectKind)] = &[
    ("DATABASES", ObjectKind::Database),
    ("SCHEMAS", ObjectKind::Schema),
    ("TABLES", ObjectKind::Table),
    ("VIEWS", ObjectKind::View),
    ("STREAMS", ObjectKind::Stream),
    ("TASKS", ObjectKind::Task),
    ("STAGES", ObjectKind::Stage),
    ("PIPES", ObjectKind::Pipe),
    ("MODELS", ObjectKind::Model),
];

/// Privileges that apply to each kind (governance.md §2).
fn privileges_for(kind: Option<ObjectKind>) -> &'static [&'static str] {
    match kind {
        None => &["MONITOR"],
        Some(ObjectKind::Database | ObjectKind::Schema) => &["USAGE", "MONITOR"],
        Some(ObjectKind::Table) => &["SELECT", "INSERT", "UPDATE", "DELETE"],
        Some(
            ObjectKind::View
            | ObjectKind::Stream
            | ObjectKind::SemanticView
            | ObjectKind::SecureView,
        ) => &["SELECT"],
        Some(ObjectKind::DynamicTable) => &["SELECT", "OPERATE", "MONITOR"],
        Some(ObjectKind::Stage) => &["READ", "WRITE", "USAGE"],
        Some(ObjectKind::Task | ObjectKind::Pipe) => &["OPERATE", "MONITOR"],
        Some(ObjectKind::Connection | ObjectKind::Model | ObjectKind::Function) => &["USAGE"],
        Some(ObjectKind::RowAccessPolicy | ObjectKind::MaskingPolicy) => &["APPLY"],
        // A service principal's role acts as the user (IDENTITY_ASSERTION.md).
        Some(ObjectKind::User) => &["IMPERSONATE"],
        Some(ObjectKind::Role | ObjectKind::Tag) => &[],
    }
}

fn create_privileges_for(kind: Option<ObjectKind>) -> &'static [ObjectKind] {
    match kind {
        None => &[
            ObjectKind::Database,
            ObjectKind::Role,
            ObjectKind::User,
            ObjectKind::Connection,
        ],
        Some(ObjectKind::Database) => &[ObjectKind::Schema],
        Some(ObjectKind::Schema) => &[
            ObjectKind::Table,
            ObjectKind::View,
            ObjectKind::DynamicTable,
            ObjectKind::Stream,
            ObjectKind::Task,
            ObjectKind::Stage,
            ObjectKind::Function,
            ObjectKind::Pipe,
            ObjectKind::Model,
            ObjectKind::SemanticView,
            ObjectKind::RowAccessPolicy,
            ObjectKind::MaskingPolicy,
        ],
        _ => &[],
    }
}

const PRIVILEGE_WORDS: &[&str] = &[
    "SELECT",
    "INSERT",
    "UPDATE",
    "DELETE",
    "USAGE",
    "MONITOR",
    "OPERATE",
    "APPLY",
    "READ",
    "WRITE",
    "IMPERSONATE",
];

fn parse_privileges(p: &mut Parser) -> Result<(Option<Vec<Privilege>>, Vec<TokenWithSpan>)> {
    let tok = p.peek_token();
    if eat(p, "ALL") {
        if peek_is(p, "PRIVILEGES") {
            let at = p.peek_token();
            return Err(synonym_stmt(&at, "all privileges", "ALL"));
        }
        return Ok((None, vec![tok]));
    }
    let mut out = Vec::new();
    let mut toks = Vec::new();
    loop {
        let t = p.next_token();
        let w = word_upper(&t).unwrap_or_default();
        if w == "CREATE" {
            let (k, _) = parse_kind(p)?;
            out.push(Privilege::Create(k));
        } else if let Some(word) = PRIVILEGE_WORDS.iter().find(|x| **x == w) {
            out.push(Privilege::Named(word));
        } else if w == "OWNERSHIP" {
            return Err(syntax_at(&t, "ownership is granted on its own")
                .with_hint("write GRANT OWNERSHIP ON ... TO ROLE ..."));
        } else {
            return Err(syntax_at(
                &t,
                format!("{} is not a privilege", describe(&t)),
            ));
        }
        toks.push(t);
        if !p.consume_token(&Token::Comma) {
            break;
        }
    }
    Ok((Some(out), toks))
}

/// Returns the target and its kind (`None` for the account).
fn parse_grant_target(p: &mut Parser) -> Result<(GrantTarget, Option<ObjectKind>)> {
    let tok = p.peek_token();
    if eat(p, "ACCOUNT") {
        return Ok((GrantTarget::Account, None));
    }
    if peek_is(p, "ALL") || peek_is(p, "FUTURE") {
        let future = eat(p, "FUTURE");
        if !future {
            p.next_token();
        }
        let kt = p.next_token();
        let w = word_upper(&kt).unwrap_or_default();
        let Some((word, kind)) = PLURAL_KINDS.iter().find(|(x, _)| *x == w) else {
            return Err(syntax_at(&kt, "expected a plural kind such as TABLES"));
        };
        expect_word(p, "IN")?;
        let st = p.peek_token();
        let scope = parse_scope(p)?;
        if !matches!(scope, Scope::Database(_) | Scope::Schema(_)) {
            return Err(syntax_at(&st, "the scope is IN DATABASE or IN SCHEMA"));
        }
        return Ok((
            GrantTarget::InScope {
                future,
                kind: vec![word],
                scope,
            },
            Some(*kind),
        ));
    }
    let (kind, _) = parse_kind(p).map_err(|_| {
        syntax_at(&tok, "a grant target names its kind").with_hint("write ON TABLE <name>")
    })?;
    Ok((GrantTarget::Object(kind, parse_object_name(p)?), Some(kind)))
}

fn check_privileges(
    privs: &Option<Vec<Privilege>>,
    toks: &[TokenWithSpan],
    kind: Option<ObjectKind>,
) -> Result<()> {
    let Some(list) = privs else { return Ok(()) };
    for (pr, t) in list.iter().zip(toks) {
        let ok = match pr {
            Privilege::Named(n) => privileges_for(kind).contains(n),
            Privilege::Create(k) => create_privileges_for(kind).contains(k),
        };
        if !ok {
            let on = kind
                .map(|k| k.to_string().to_lowercase())
                .unwrap_or_else(|| "account".into());
            return Err(LakeSpaceError::new(
                ErrorCode::InvalidProperty,
                format!("{} does not apply to {on}", pr.to_string().to_lowercase()),
            )
            .at(location(t)));
        }
    }
    Ok(())
}

fn parse_grantee(p: &mut Parser) -> Result<Grantee> {
    let tok = p.peek_token();
    if eat(p, "ROLE") {
        Ok(Grantee::Role(parse_ident(p)?))
    } else if eat(p, "USER") {
        Ok(Grantee::User(parse_ident(p)?))
    } else {
        Err(syntax_at(&tok, "the grantee kind is always written")
            .with_hint("write ROLE <name> or USER <name>"))
    }
}

fn expect_role(p: &mut Parser) -> Result<Ident> {
    let tok = p.peek_token();
    if !eat(p, "ROLE") {
        return Err(
            syntax_at(&tok, "privileges are granted to a role").with_hint("write TO ROLE <name>")
        );
    }
    parse_ident(p)
}

fn parse_grant(p: &mut Parser) -> Result<Statement> {
    p.next_token();
    if eat(p, "ROLE") {
        let role = parse_ident(p)?;
        expect_word(p, "TO")?;
        return Ok(Statement::Grant(Grant::Role {
            role,
            to: parse_grantee(p)?,
        }));
    }
    if eat(p, "OWNERSHIP") {
        expect_word(p, "ON")?;
        let (target, _) = parse_grant_target(p)?;
        expect_word(p, "TO")?;
        let role = expect_role(p)?;
        let current_grants = if eat_all(p, &["KEEP", "CURRENT", "GRANTS"]) {
            Some(true)
        } else if eat_all(p, &["DROP", "CURRENT", "GRANTS"]) {
            Some(false)
        } else {
            None
        };
        return Ok(Statement::Grant(Grant::Ownership {
            target,
            role,
            current_grants,
        }));
    }
    let (privileges, toks) = parse_privileges(p)?;
    expect_word(p, "ON")?;
    let (target, kind) = parse_grant_target(p)?;
    check_privileges(&privileges, &toks, kind)?;
    expect_word(p, "TO")?;
    let role = expect_role(p)?;
    let with_grant_option = eat_all(p, &["WITH", "GRANT", "OPTION"]);
    Ok(Statement::Grant(Grant::Privileges {
        privileges,
        target,
        role,
        with_grant_option,
    }))
}

fn parse_revoke(p: &mut Parser) -> Result<Statement> {
    let revoke_tok = p.next_token();
    if eat(p, "ROLE") {
        let role = parse_ident(p)?;
        expect_word(p, "FROM")?;
        return Ok(Statement::Revoke(Revoke::Role {
            role,
            from: parse_grantee(p)?,
        }));
    }
    let grant_option_for = eat_all(p, &["GRANT", "OPTION", "FOR"]);
    let (privileges, toks) = parse_privileges(p)?;
    expect_word(p, "ON")?;
    let (target, kind) = parse_grant_target(p)?;
    check_privileges(&privileges, &toks, kind)?;
    expect_word(p, "FROM")?;
    let role = expect_role(p)?;
    if role.value.eq_ignore_ascii_case("accountadmin") {
        return Err(LakeSpaceError::new(
            ErrorCode::PermissionDenied,
            "accountadmin is a protected role",
        )
        .at(location(&revoke_tok)));
    }
    Ok(Statement::Revoke(Revoke::Privileges {
        grant_option_for,
        privileges,
        target,
        role,
    }))
}

// ---------------------------------------------------------------------------
// Stages and COPY

/// `PUT 'file://<name>' @stage[/path] [OVERWRITE = TRUE|FALSE]`, after
/// `PUT`. The file is named in quotes: unquoted, `//` would start a comment.
/// Only the last part of the name is kept (`file:///tmp/a.csv` is `a.csv`);
/// the client sends the file's bytes with the statement.
fn parse_put(p: &mut Parser) -> Result<StagePut> {
    let at = p.peek_token();
    let source = match &at.token {
        Token::SingleQuotedString(s) => {
            p.next_token();
            s.clone()
        }
        _ if is_word(&at, "FILE") => {
            return Err(syntax_at(&at, "PUT names the file in quotes")
                .with_hint("write PUT 'file://orders.csv' @stage"));
        }
        _ => {
            return Err(syntax_at(
                &at,
                format!("expected 'file://<name>', found {}", describe(&at)),
            )
            .with_hint("write PUT 'file://orders.csv' @stage"));
        }
    };
    let scheme = "file://";
    let named = source
        .get(..scheme.len())
        .filter(|s| s.eq_ignore_ascii_case(scheme))
        .map(|_| &source[scheme.len()..])
        .ok_or_else(|| {
            syntax_at(&at, "PUT sends a local file, named 'file://<name>'")
                .with_hint("write PUT 'file://orders.csv' @stage")
        })?;
    let file = named.rsplit(['/', '\\']).next().unwrap_or_default();
    if file.is_empty() || file == "." || file == ".." || file.chars().any(char::is_control) {
        return Err(syntax_at(
            &at,
            "PUT names one file, such as 'file://orders.csv'",
        ));
    }
    let stage = parse_stage_ref(p)?;
    let mut overwrite = false;
    loop {
        let tok = p.peek_token();
        if eat(p, "OVERWRITE") {
            expect_token(p, Token::Eq)?;
            let value = p.next_token();
            overwrite = match word_upper(&value).as_deref() {
                Some("TRUE") => true,
                Some("FALSE") => false,
                _ => {
                    return Err(syntax_at(
                        &value,
                        format!("OVERWRITE is TRUE or FALSE, found {}", describe(&value)),
                    ));
                }
            };
        } else if let Some(option) = word_upper(&tok).filter(|w| {
            matches!(
                w.as_str(),
                "AUTO_COMPRESS" | "SOURCE_COMPRESSION" | "PARALLEL"
            )
        }) {
            return Err(
                syntax_at(&tok, format!("PUT takes OVERWRITE only, not {option}"))
                    .with_hint("the file is stored as it is sent"),
            );
        } else {
            break;
        }
    }
    Ok(StagePut {
        file: file.to_owned(),
        stage,
        overwrite,
    })
}

pub(crate) fn parse_stage_ref(p: &mut Parser) -> Result<StageRef> {
    let tok = p.next_token();
    if tok.token != Token::AtSign {
        return Err(syntax_at(
            &tok,
            "expected a stage reference such as @stage/path",
        ));
    }
    let stage = parse_object_name(p)?;
    let mut path = None;
    if p.peek_token_no_skip().token == Token::Div {
        p.next_token();
        let mut s = String::new();
        loop {
            let t = p.peek_token_no_skip();
            match &t.token {
                Token::Whitespace(_)
                | Token::EOF
                | Token::SemiColon
                | Token::LParen
                | Token::RParen
                | Token::Comma => break,
                Token::Word(w) => s.push_str(&w.value),
                other => s.push_str(&other.to_string()),
            }
            p.next_token_no_skip();
        }
        path = Some(s);
    }
    Ok(StageRef { stage, path })
}

fn parse_copy(p: &mut Parser, ctx: &mut Ctx) -> Result<Copy> {
    let tok = p.next_token();
    ctx.use_feature("pipeline.copy_into", &tok)?;
    expect_word(p, "INTO")?;
    if p.peek_token_ref().token == Token::AtSign {
        let stage = parse_stage_ref(p)?;
        expect_word(p, "FROM")?;
        let from = if p.consume_token(&Token::LParen) {
            let q = parse_query(p)?;
            expect_token(p, Token::RParen)?;
            UnloadSource::Query(q)
        } else {
            UnloadSource::Table(parse_object_name(p)?)
        };
        let properties = parse_properties(p, COPY_PROPERTIES)?;
        return Ok(Copy::Unload {
            stage,
            from,
            properties,
        });
    }
    let table = parse_object_name(p)?;
    let columns = if p.peek_token_ref().token == Token::LParen {
        parse_paren_ident_list(p)?
    } else {
        Vec::new()
    };
    expect_word(p, "FROM")?;
    let from = if p.consume_token(&Token::LParen) {
        let q = parse_query(p)?;
        expect_token(p, Token::RParen)?;
        CopySource::Query(q)
    } else {
        CopySource::Stage(parse_stage_ref(p)?)
    };
    let properties = parse_properties(p, COPY_PROPERTIES)?;
    Ok(Copy::Load {
        table,
        columns,
        from,
        properties,
    })
}

// ---------------------------------------------------------------------------
// CALL (ddl.md §12)

/// `CALL SYSTEM$<procedure>(<arguments>)`. Only the system procedures are
/// callable; each argument is a string (`'...'` or `$$...$$`) or `TRUE` /
/// `FALSE`, checked against the procedure's signature here so a mistake is
/// a syntax error at the argument, before the app is asked.
fn parse_call(p: &mut Parser) -> Result<Call> {
    p.next_token();
    let name_tok = p.next_token();
    let procedure = match &name_tok.token {
        Token::Word(w) if w.quote_style.is_none() => SystemProcedure::of(&w.value),
        _ => None,
    };
    let Some(procedure) = procedure else {
        let known = SystemProcedure::ALL
            .iter()
            .map(|x| x.sql_name())
            .collect::<Vec<_>>()
            .join(" and ");
        return Err(LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            format!(
                "CALL runs a system procedure; {} is not one",
                describe(&name_tok)
            ),
        )
        .with_hint(format!("the system procedures are {known}"))
        .at(location(&name_tok)));
    };
    expect_token(p, Token::LParen)?;
    let mut arguments = Vec::new();
    let mut toks = Vec::new();
    if p.peek_token().token != Token::RParen {
        loop {
            let tok = p.next_token();
            let argument = match &tok.token {
                Token::SingleQuotedString(s) => CallArgument::String(s.clone()),
                Token::DollarQuotedString(s) => CallArgument::String(s.value.clone()),
                Token::Word(w)
                    if w.quote_style.is_none() && w.value.eq_ignore_ascii_case("TRUE") =>
                {
                    CallArgument::Boolean(true)
                }
                Token::Word(w)
                    if w.quote_style.is_none() && w.value.eq_ignore_ascii_case("FALSE") =>
                {
                    CallArgument::Boolean(false)
                }
                _ => {
                    return Err(syntax_at(
                        &tok,
                        format!(
                            "an argument of {} is a string or TRUE or FALSE, found {}",
                            procedure.sql_name(),
                            describe(&tok)
                        ),
                    ));
                }
            };
            arguments.push(argument);
            toks.push(tok);
            if p.peek_token().token == Token::Comma {
                p.next_token();
            } else {
                break;
            }
        }
    }
    let close = p.peek_token();
    expect_token(p, Token::RParen)?;
    check_call_arguments(procedure, &arguments, &toks, &close)?;
    Ok(Call {
        procedure,
        arguments,
    })
}

/// The arguments of `SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML`: whether
/// each is a string, and its name for messages.
const CREATE_FROM_OSSIE: &[(bool, &str)] = &[
    (true, "the schema, '<database>.<schema>'"),
    (true, "the Ossie YAML"),
    (false, "validate_only, TRUE or FALSE"),
];
/// The argument of `SYSTEM$READ_OSSIE_YAML_FROM_SEMANTIC_VIEW`.
const READ_OSSIE: &[(bool, &str)] = &[(true, "the semantic view, '<database>.<schema>.<view>'")];

/// Each procedure's signature: its argument kinds, the optional ones last.
fn check_call_arguments(
    procedure: SystemProcedure,
    arguments: &[CallArgument],
    toks: &[TokenWithSpan],
    close: &TokenWithSpan,
) -> Result<()> {
    // (is a string, the argument's name), and how many are required.
    let (signature, required) = match procedure {
        SystemProcedure::CreateSemanticViewFromOssieYaml => (CREATE_FROM_OSSIE, 2),
        SystemProcedure::ReadOssieYamlFromSemanticView => (READ_OSSIE, 1),
    };
    let usage = || {
        let written = signature
            .iter()
            .enumerate()
            .map(|(i, (_, name))| {
                if i < required {
                    (*name).to_owned()
                } else {
                    format!("[{name}]")
                }
            })
            .collect::<Vec<_>>()
            .join(", ");
        format!("write CALL {}({written})", procedure.sql_name())
    };
    if arguments.len() < required || arguments.len() > signature.len() {
        return Err(syntax_at(
            close,
            format!(
                "{} takes {} argument{}{}",
                procedure.sql_name(),
                required,
                if required == 1 { "" } else { "s" },
                if signature.len() > required {
                    format!(" and {} optional", signature.len() - required)
                } else {
                    String::new()
                }
            ),
        )
        .with_hint(usage()));
    }
    for ((argument, tok), (string, name)) in arguments.iter().zip(toks).zip(signature) {
        let ok = matches!(argument, CallArgument::String(_)) == *string;
        if !ok {
            return Err(syntax_at(tok, format!("this argument is {name}")).with_hint(usage()));
        }
    }
    Ok(())
}
