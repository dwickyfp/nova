//! Translates one StarRocks view or materialized view definition into a
//! LakeSpace statement, or reports what an owner has to decide.
//!
//! 1. The header (`CREATE [MATERIALIZED] VIEW name (columns) clauses AS`) is
//!    read from `sqlparser`'s MySQL tokens; the query after `AS` is parsed
//!    with its MySQL parser.
//! 2. Every table name is resolved through the names file and written as a
//!    full LakeSpace name. `default_catalog` is StarRocks' internal catalog and is
//!    dropped; another catalog, an unmapped database or a source in another
//!    LakeSpace database (a view reads only its own database) is manual.
//! 3. Every function must be one whose StarRocks and LakeSpace meanings are the
//!    same ([`SAME`]); `IF` and `IFNULL` become `IFF` and `COALESCE`. Any
//!    other function and the `||` operator (OR in StarRocks) are manual.
//! 4. The statement is printed in LakeSpace quoting and must pass LakeSpace's own
//!    parser and admission validator, or the validator's message is the
//!    manual item.
//!
//! An asynchronous materialized view becomes a dynamic table: `EVERY
//! (INTERVAL n unit)` becomes `TARGET_LAG`, `REFRESH MANUAL` becomes
//! `TARGET_LAG = DOWNSTREAM` and `DEFERRED` becomes `INITIALIZE =
//! ON_SCHEDULE`. Physical clauses (partitioning, distribution, sort key,
//! storage properties) have no LakeSpace meaning and are info entries; a
//! property that changes the content or the refresh is manual.

use std::collections::{BTreeMap, BTreeSet};
use std::ops::ControlFlow;

use lakespace_sql::validate::{ValidationContext, validate};
use sqlparser::ast::{
    BinaryOperator, Expr, Ident, ObjectName, ObjectNamePart, Query, Statement, Visit, VisitMut,
    Visitor, visit_expressions, visit_expressions_mut, visit_relations_mut,
};
use sqlparser::dialect::MySqlDialect;
use sqlparser::keywords::ALL_KEYWORDS;
use sqlparser::parser::Parser;
use sqlparser::tokenizer::{Location, Token, TokenWithSpan, Tokenizer, Word};

use super::{ExportView, Names, TargetName, ViewKind, ViewReport, ViewStatus};
use crate::mapping::Finding;

/// Functions whose StarRocks meaning is LakeSpace's, by canonical LakeSpace name. A
/// function also has to be in LakeSpace's registry to be kept.
pub const SAME: [&str; 30] = [
    "ABS",
    "COALESCE",
    "CONCAT",
    "COUNT",
    "DAY",
    "DENSE_RANK",
    "FIRST_VALUE",
    "GREATEST",
    "HOUR",
    "IFF",
    "LAG",
    "LAST_VALUE",
    "LEAD",
    "LEAST",
    "LOWER",
    "LTRIM",
    "MAX",
    "MIN",
    "MINUTE",
    "MONTH",
    "NULLIF",
    "RANK",
    "REPLACE",
    "ROW_NUMBER",
    "RTRIM",
    "SUBSTRING",
    "SUM",
    "TRIM",
    "UPPER",
    "YEAR",
];

/// StarRocks spellings LakeSpace writes another way, with the same meaning.
/// (`SUBSTR` is parsed as the `SUBSTRING` expression and printed in full.)
const RENAMED: [(&str, &str); 2] = [("IF", "IFF"), ("IFNULL", "COALESCE")];

/// Functions LakeSpace has under the same name with another meaning.
const DIFFERENT: [(&str, &str); 8] = [
    (
        "AVG",
        "StarRocks averages integers as DOUBLE, LakeSpace as an exact decimal",
    ),
    ("LENGTH", "StarRocks counts bytes, LakeSpace characters"),
    (
        "DATE_TRUNC",
        "StarRocks takes the unit as a string, LakeSpace as a keyword",
    ),
    (
        "DATEDIFF",
        "StarRocks returns days between two dates, LakeSpace takes a unit first",
    ),
    (
        "DATE_ADD",
        "StarRocks takes an INTERVAL, LakeSpace DATEADD takes a unit",
    ),
    (
        "DATE_SUB",
        "StarRocks takes an INTERVAL, LakeSpace has DATEADD with a negative count",
    ),
    (
        "ROUND",
        "StarRocks and LakeSpace round halves of DOUBLE values differently",
    ),
    (
        "DATE_FORMAT",
        "StarRocks uses MySQL format codes, LakeSpace TO_CHAR uses its own",
    ),
];

/// Properties of a materialized view that only place or tune storage,
/// refresh batching or query rewrite. Keys starting with `session.` are
/// refresh session settings and count as these.
const PHYSICAL_PROPERTIES: [&str; 20] = [
    "auto_refresh_partitions_limit",
    "bloom_filter_columns",
    "colocate_with",
    "compression",
    "datacache.enable",
    "datacache.partition_duration",
    "enable_async_write_back",
    "enable_query_rewrite",
    "force_external_table_query_rewrite",
    "foreign_key_constraints",
    "mv_rewrite_staleness_second",
    "partition_refresh_number",
    "query_rewrite_consistency",
    "replicated_storage",
    "replication_num",
    "resource_group",
    "storage_cooldown_time",
    "storage_medium",
    "storage_volume",
    "unique_constraints",
];

/// Properties that change what the object holds or when it refreshes.
const MEANINGFUL_PROPERTIES: [(&str, &str); 3] = [
    (
        "partition_ttl",
        "StarRocks drops partitions older than this; a dynamic table keeps every row its query returns",
    ),
    (
        "partition_ttl_number",
        "StarRocks keeps only this many partitions; a dynamic table keeps every row its query returns",
    ),
    (
        "excluded_trigger_tables",
        "StarRocks does not refresh when these tables change; a dynamic table follows every source",
    ),
];

fn manual(code: &'static str, detail: impl Into<String>) -> Finding {
    Finding {
        column: None,
        code,
        detail: detail.into(),
    }
}

fn info(code: &'static str, detail: impl Into<String>) -> Finding {
    manual(code, detail)
}

/// The header of a definition: everything before the query.
#[derive(Debug, Default)]
struct Header {
    /// Column names and comments of the column list.
    columns: Vec<(String, Option<String>)>,
    comment: Option<String>,
    security: Option<String>,
    /// The tokens after `REFRESH`, if the clause is there.
    refresh: Option<Vec<Token>>,
    properties: Vec<(String, String)>,
    /// Clauses read and dropped: `partition_by`, `distributed_by`,
    /// `order_by`.
    physical: Vec<&'static str>,
    /// The last part of the defined name.
    name: String,
    /// Byte offset of the query in the text.
    query_at: usize,
}

const CLAUSES: [&str; 8] = [
    "AS",
    "COMMENT",
    "SECURITY",
    "PARTITION",
    "DISTRIBUTED",
    "ORDER",
    "REFRESH",
    "PROPERTIES",
];

fn upper(t: &Token) -> Option<String> {
    match t {
        Token::Word(Word {
            value,
            quote_style: None,
            ..
        }) => Some(value.to_ascii_uppercase()),
        _ => None,
    }
}

fn string(t: &Token) -> Option<String> {
    match t {
        Token::SingleQuotedString(s) | Token::DoubleQuotedString(s) => Some(s.clone()),
        _ => None,
    }
}

fn name_part(t: &Token) -> Option<String> {
    match t {
        Token::Word(w) => Some(w.value.clone()),
        _ => None,
    }
}

/// Byte offset of a 1-based line and character column in `text`.
fn offset(text: &str, at: Location) -> Option<usize> {
    let mut line = 1;
    let mut start = 0;
    for (i, c) in text.char_indices() {
        if line == at.line {
            break;
        }
        if c == '\n' {
            line += 1;
            start = i + 1;
        }
    }
    if line != at.line {
        return None;
    }
    let col = usize::try_from(at.column.checked_sub(1)?).ok()?;
    match text[start..].char_indices().nth(col) {
        Some((i, _)) => Some(start + i),
        None => Some(text.len()),
    }
}

struct HeaderReader<'a> {
    text: &'a str,
    tokens: Vec<TokenWithSpan>,
    at: usize,
}

impl HeaderReader<'_> {
    fn peek(&self) -> Option<&Token> {
        self.tokens.get(self.at).map(|t| &t.token)
    }

    fn next(&mut self) -> Option<Token> {
        let t = self.tokens.get(self.at).map(|t| t.token.clone());
        self.at += 1;
        t
    }

    fn keyword(&mut self, word: &str) -> bool {
        if self.peek().and_then(upper).as_deref() == Some(word) {
            self.at += 1;
            true
        } else {
            false
        }
    }

    fn expect(&mut self, word: &str) -> Result<(), String> {
        if self.keyword(word) {
            Ok(())
        } else {
            Err(format!("expected {word}"))
        }
    }

    /// Skips to the next clause keyword at depth 0, returning the tokens.
    fn clause_body(&mut self) -> Result<Vec<Token>, String> {
        let mut depth = 0usize;
        let mut out = vec![];
        while let Some(t) = self.peek() {
            if depth == 0 && upper(t).is_some_and(|w| CLAUSES.contains(&w.as_str())) {
                break;
            }
            match t {
                Token::LParen => depth += 1,
                Token::RParen => {
                    depth = depth
                        .checked_sub(1)
                        .ok_or("unbalanced parentheses in the header")?;
                }
                _ => {}
            }
            out.push(t.clone());
            self.at += 1;
        }
        Ok(out)
    }

    fn header(&mut self, materialized: bool) -> Result<Header, String> {
        let mut h = Header::default();
        self.expect("CREATE")?;
        if self.keyword("OR") {
            self.expect("REPLACE")?;
        }
        if materialized {
            self.expect("MATERIALIZED")?;
        }
        self.expect("VIEW")?;
        if self.keyword("IF") {
            self.expect("NOT")?;
            self.expect("EXISTS")?;
        }
        h.name = self
            .next()
            .as_ref()
            .and_then(name_part)
            .ok_or("expected a name")?;
        while self.peek() == Some(&Token::Period) {
            self.at += 1;
            h.name = self
                .next()
                .as_ref()
                .and_then(name_part)
                .ok_or("expected a name")?;
        }
        if self.peek() == Some(&Token::LParen) {
            self.at += 1;
            loop {
                let col = self
                    .next()
                    .as_ref()
                    .and_then(name_part)
                    .ok_or("the column list holds more than names and comments")?;
                let comment = if self.keyword("COMMENT") {
                    Some(
                        self.next()
                            .as_ref()
                            .and_then(string)
                            .ok_or("expected a column comment")?,
                    )
                } else {
                    None
                };
                h.columns.push((col, comment));
                match self.next() {
                    Some(Token::Comma) => continue,
                    Some(Token::RParen) => break,
                    _ => return Err("the column list holds more than names and comments".into()),
                }
            }
        }
        loop {
            let Some(word) = self.peek().and_then(upper) else {
                return Err("expected a clause or AS".into());
            };
            if word == "AS" {
                let at = self.tokens.get(self.at + 1).ok_or("nothing follows AS")?;
                h.query_at =
                    offset(self.text, at.span.start).ok_or("the query cannot be located")?;
                return Ok(h);
            }
            self.at += 1;
            match word.as_str() {
                "COMMENT" => {
                    h.comment = Some(
                        self.next()
                            .as_ref()
                            .and_then(string)
                            .ok_or("expected a comment")?,
                    );
                }
                "SECURITY" => {
                    h.security = Some(
                        self.next()
                            .as_ref()
                            .and_then(upper)
                            .ok_or("expected INVOKER or NONE")?,
                    );
                }
                "PARTITION" => {
                    self.clause_body()?;
                    h.physical.push("partition_by");
                }
                "DISTRIBUTED" => {
                    self.clause_body()?;
                    h.physical.push("distributed_by");
                }
                "ORDER" => {
                    self.clause_body()?;
                    h.physical.push("order_by");
                }
                "REFRESH" => h.refresh = Some(self.clause_body()?),
                "PROPERTIES" => h.properties = properties(&self.clause_body()?)?,
                other => return Err(format!("clause {other} is not known")),
            }
        }
    }
}

/// `( "k" = "v", ... )`.
fn properties(tokens: &[Token]) -> Result<Vec<(String, String)>, String> {
    let bad = || "PROPERTIES is not a list of \"key\" = \"value\"".to_owned();
    let inner = match tokens {
        [Token::LParen, inner @ .., Token::RParen] => inner,
        _ => return Err(bad()),
    };
    let mut out = vec![];
    for item in inner.split(|t| *t == Token::Comma) {
        if item.is_empty() && inner.is_empty() {
            continue;
        }
        match item {
            [k, Token::Eq, v] => out.push((string(k).ok_or_else(bad)?, string(v).ok_or_else(bad)?)),
            _ => return Err(bad()),
        }
    }
    Ok(out)
}

/// How a dynamic table refreshes.
struct Refresh {
    lag: String,
    deferred: bool,
}

fn refresh(tokens: &[Token], info_out: &mut Vec<Finding>) -> Result<Refresh, Finding> {
    let unread = |what: &str| {
        manual(
            "refresh",
            format!("the REFRESH clause cannot be read: {what}"),
        )
    };
    let mut it = tokens.iter();
    let word = |it: &mut std::slice::Iter<Token>| it.next().and_then(upper);
    let mut first = word(&mut it).ok_or_else(|| unread("it is empty"))?;
    let mut deferred = false;
    if first == "DEFERRED" || first == "IMMEDIATE" {
        deferred = first == "DEFERRED";
        first = word(&mut it).ok_or_else(|| unread("expected ASYNC or MANUAL"))?;
    }
    match first.as_str() {
        "MANUAL" => {
            if it.next().is_some() {
                return Err(unread("REFRESH MANUAL takes nothing more"));
            }
            info_out.push(info(
                "manual_refresh",
                "REFRESH MANUAL becomes TARGET_LAG = DOWNSTREAM: LakeSpace refreshes it only on ALTER DYNAMIC TABLE ... REFRESH or when a dynamic table reading it needs it",
            ));
            Ok(Refresh {
                lag: "DOWNSTREAM".into(),
                deferred,
            })
        }
        "ASYNC" => {
            let mut lag = None;
            while let Some(w) = word(&mut it) {
                let args: Vec<Token> = match it.next() {
                    Some(Token::LParen) => it
                        .by_ref()
                        .take_while(|t| **t != Token::RParen)
                        .cloned()
                        .collect(),
                    _ => return Err(unread("expected ( after START or EVERY")),
                };
                match w.as_str() {
                    "START" => info_out.push(info(
                        "refresh_start",
                        "START has no LakeSpace form: the first refresh runs on creation (or on schedule when DEFERRED)",
                    )),
                    "EVERY" => lag = Some(every(&args)?),
                    other => return Err(unread(&format!("{other} is not known"))),
                }
            }
            let lag = lag.ok_or_else(|| {
                manual(
                    "refresh_lag",
                    "REFRESH ASYNC without EVERY refreshes when a base table changes; LakeSpace needs a TARGET_LAG, so choose how stale it may be",
                )
            })?;
            Ok(Refresh { lag, deferred })
        }
        other => Err(manual(
            "refresh",
            format!("REFRESH {other} has no dynamic table form"),
        )),
    }
}

/// `INTERVAL n unit` as a LakeSpace duration.
fn every(args: &[Token]) -> Result<String, Finding> {
    let bad = || manual("refresh", "EVERY is not INTERVAL n unit");
    let (n, unit) = match args {
        [i, Token::Number(n, _), u] if upper(i).as_deref() == Some("INTERVAL") => (
            n.parse::<u64>().map_err(|_| bad())?,
            upper(u).ok_or_else(bad)?,
        ),
        _ => return Err(bad()),
    };
    if n == 0 {
        return Err(bad());
    }
    let (n, unit) = match unit.as_str() {
        "SECOND" | "MINUTE" | "HOUR" | "DAY" => (n, unit),
        "WEEK" => (n.checked_mul(7).ok_or_else(bad)?, "DAY".to_owned()),
        other => {
            return Err(manual(
                "refresh_lag",
                format!(
                    "EVERY {n} {other} has no fixed length; choose a TARGET_LAG in seconds, minutes, hours or days"
                ),
            ));
        }
    };
    Ok(if n == 1 {
        format!("1 {unit}")
    } else {
        format!("{n} {unit}S")
    })
}

/// A LakeSpace identifier: bare when it is lower case and not a keyword, else
/// double-quoted exactly.
pub fn sql_ident(name: &str) -> String {
    let simple = name
        .chars()
        .next()
        .is_some_and(|c| c.is_ascii_lowercase() || c == '_')
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
        && ALL_KEYWORDS
            .binary_search(&name.to_ascii_uppercase().as_str())
            .is_err();
    if simple {
        name.to_owned()
    } else {
        format!("\"{}\"", name.replace('"', "\"\""))
    }
}

fn sql_string(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

fn sql_name(n: &TargetName) -> String {
    format!(
        "{}.{}.{}",
        sql_ident(&n.database),
        sql_ident(&n.schema),
        sql_ident(&n.name)
    )
}

/// Re-spells a printed MySQL query in LakeSpace: backquoted names in LakeSpace quoting
/// and every string literal single-quoted. Backslashes are already
/// resolved, so a string keeps its characters exactly.
fn requote(printed: &str) -> Result<String, String> {
    let tokens = Tokenizer::new(&MySqlDialect {}, printed)
        .with_unescape(false)
        .tokenize()
        .map_err(|e| format!("the translated query cannot be read: {}", e.message))?;
    let mut out = String::with_capacity(printed.len());
    for t in tokens {
        match &t {
            Token::Word(Word {
                value,
                quote_style: Some('`'),
                ..
            }) => out.push_str(&sql_ident(&value.replace("``", "`"))),
            // Printed by sqlparser: a quote inside is doubled.
            Token::SingleQuotedString(raw) => {
                out.push('\'');
                out.push_str(raw);
                out.push('\'');
            }
            Token::DoubleQuotedString(raw) => out.push_str(&sql_string(&raw.replace("\"\"", "\""))),
            _ => out.push_str(&t.to_string()),
        }
    }
    Ok(out)
}

/// Collects the names of common table expressions.
#[derive(Default)]
struct CteNames(BTreeSet<String>);

impl Visitor for CteNames {
    type Break = ();

    fn pre_visit_query(&mut self, q: &Query) -> ControlFlow<()> {
        if let Some(with) = &q.with {
            for cte in &with.cte_tables {
                self.0.insert(cte.alias.name.value.clone());
            }
        }
        ControlFlow::Continue(())
    }
}

fn parts(name: &ObjectName) -> Option<Vec<String>> {
    name.0
        .iter()
        .map(|p| match p {
            ObjectNamePart::Identifier(i) => Some(i.value.clone()),
            _ => None,
        })
        .collect()
}

fn quoted(value: &str) -> Ident {
    Ident::with_quote('`', value)
}

/// What rewriting a query found.
#[derive(Default)]
struct Rewrite {
    manual: Vec<Finding>,
    /// StarRocks `(database, name)` of each table read, with its LakeSpace name.
    tables: BTreeMap<(String, String), TargetName>,
}

fn rewrite<T: Visit + VisitMut>(
    query: &mut T,
    own_db: &str,
    target: &TargetName,
    names: &Names,
) -> Rewrite {
    let mut ctes = CteNames::default();
    let _ = Visit::visit(query, &mut ctes);
    let mut rw = Rewrite::default();
    let _ = visit_relations_mut(query, |name: &mut ObjectName| {
        let Some(p) = parts(name) else {
            rw.manual
                .push(manual("table_name", "a table name is not a plain name"));
            return ControlFlow::<()>::Continue(());
        };
        let (db, table) = match p.as_slice() {
            [t] if ctes.0.contains(t) => return ControlFlow::Continue(()),
            [t] => (own_db.to_owned(), t.clone()),
            [db, t] => (db.clone(), t.clone()),
            [c, db, t] if c.eq_ignore_ascii_case("default_catalog") => (db.clone(), t.clone()),
            [c, _, _] => {
                rw.manual.push(manual(
                    "external_catalog",
                    format!("it reads catalog {c}; external catalogs are LakeSpace connections, so recreate it on the connection's tables"),
                ));
                return ControlFlow::Continue(());
            }
            _ => {
                rw.manual.push(manual(
                    "table_name",
                    format!("table name {} has too many parts", p.join(".")),
                ));
                return ControlFlow::Continue(());
            }
        };
        let Some(to) = names.resolve(&db, &table) else {
            rw.manual.push(manual(
                "unmapped_database",
                format!("it reads {db}.{table}, and database {db} has no LakeSpace database.schema in the names file"),
            ));
            return ControlFlow::Continue(());
        };
        if to.database != target.database {
            rw.manual.push(manual(
                "cross_database",
                format!("it reads {db}.{table}, which is {to} in another LakeSpace database than {target}; a LakeSpace view reads only its own database"),
            ));
        }
        *name = ObjectName(
            [&to.database, &to.schema, &to.name]
                .into_iter()
                .map(|s| ObjectNamePart::Identifier(quoted(s)))
                .collect(),
        );
        rw.tables.insert((db, table), to);
        ControlFlow::Continue(())
    });
    // Columns StarRocks qualifies with `database.table` (and the catalog)
    // follow their table.
    let tables = rw.tables.clone();
    let mut renamed_qualifier = BTreeSet::new();
    let _ = visit_expressions_mut(query, |e: &mut Expr| {
        if let Expr::CompoundIdentifier(ids) = e {
            let skip =
                usize::from(ids.len() == 4 && ids[0].value.eq_ignore_ascii_case("default_catalog"));
            let rest = &ids[skip..];
            if rest.len() == 3 {
                if let Some(to) = tables.get(&(rest[0].value.clone(), rest[1].value.clone())) {
                    let col = rest[2].clone();
                    *ids = vec![
                        quoted(&to.database),
                        quoted(&to.schema),
                        quoted(&to.name),
                        col,
                    ];
                }
            } else if rest.len() == 2 {
                for ((_, t), to) in &tables {
                    if *t == rest[0].value && to.name != *t {
                        renamed_qualifier.insert(t.clone());
                    }
                }
            }
        }
        ControlFlow::<()>::Continue(())
    });
    for t in renamed_qualifier {
        rw.manual.push(manual(
            "renamed_qualifier",
            format!("a column is qualified with table name {t}, which the names file renames"),
        ));
    }
    // Functions.
    let _ = visit_expressions_mut(query, |e: &mut Expr| {
        match e {
            Expr::Function(f) => {
                if let [ObjectNamePart::Identifier(id)] = f.name.0.as_mut_slice()
                    && let Some((_, to)) = RENAMED
                        .iter()
                        .find(|(from, _)| id.value.eq_ignore_ascii_case(from))
                {
                    *id = Ident::new(*to);
                }
            }
            Expr::Substring { shorthand, .. } => *shorthand = false,
            _ => {}
        }
        ControlFlow::<()>::Continue(())
    });
    let mut functions = BTreeSet::new();
    let mut operators = BTreeSet::new();
    let _ = visit_expressions(query, |e: &Expr| {
        match e {
            Expr::Function(f) => match f.name.0.as_slice() {
                [ObjectNamePart::Identifier(id)] => {
                    functions.insert(id.value.to_ascii_uppercase());
                }
                _ => {
                    functions.insert(f.name.to_string());
                }
            },
            Expr::BinaryOp {
                op: BinaryOperator::StringConcat,
                ..
            } => {
                operators.insert("||");
            }
            _ => {}
        }
        ControlFlow::<()>::Continue(())
    });
    for f in functions {
        let known = SAME.contains(&f.as_str()) && lakespace_sql::functions::lookup(&f).is_some();
        if known {
            continue;
        }
        let why = match DIFFERENT.iter().find(|(n, _)| *n == f) {
            Some((_, why)) => (*why).to_owned(),
            None if f.contains('.') => {
                "a user-defined function has no LakeSpace counterpart yet".to_owned()
            }
            None => "no LakeSpace function is known to have the same meaning".to_owned(),
        };
        rw.manual.push(manual("function", format!("{f}: {why}")));
    }
    for op in operators {
        rw.manual.push(manual(
            "operator",
            format!("{op} is OR in StarRocks by default and string concatenation in LakeSpace"),
        ));
    }
    rw
}

/// Translates one exported object. The report is `translated` with the
/// statement, or `manual` with the reasons.
pub fn translate(
    v: &ExportView,
    text: &str,
    names: &Names,
    exported: &BTreeSet<String>,
) -> ViewReport {
    let mut r = ViewReport {
        source: v.source(),
        kind: v.kind,
        status: ViewStatus::Manual,
        target: None,
        statement: None,
        reads: vec![],
        manual: vec![],
        info: vec![],
        error: None,
    };
    if v.kind == ViewKind::SynchronousMaterializedView {
        r.manual.push(manual(
            "synchronous_materialized_view",
            "a synchronous materialized view is a rollup StarRocks keeps inside its base table and uses only to rewrite queries; LakeSpace has no rollups, so queries read the table. Create a dynamic table for its query only if something names it",
        ));
        return r;
    }
    let Some(target) = names.resolve(&v.database, &v.name) else {
        r.manual.push(manual(
            "unmapped_database",
            format!(
                "database {} has no LakeSpace database.schema in the names file",
                v.database
            ),
        ));
        return r;
    };
    r.target = Some(target.to_string());
    let tokens = match Tokenizer::new(&MySqlDialect {}, text).tokenize_with_location() {
        Ok(t) => t
            .into_iter()
            .filter(|t| !matches!(t.token, Token::Whitespace(_)))
            .collect(),
        Err(e) => {
            r.manual.push(manual("unreadable_definition", e.message));
            return r;
        }
    };
    let materialized = v.kind == ViewKind::MaterializedView;
    let header = match (HeaderReader {
        text,
        tokens,
        at: 0,
    })
    .header(materialized)
    {
        Ok(h) => h,
        Err(e) => {
            r.manual.push(manual("unreadable_definition", e));
            return r;
        }
    };
    if header.name != v.name {
        r.manual.push(manual(
            "unreadable_definition",
            format!("the definition names {}, not {}", header.name, v.name),
        ));
        return r;
    }
    let query_text = text[header.query_at..].trim_end().trim_end_matches(';');
    let mut query = match Parser::new(&MySqlDialect {})
        .try_with_sql(query_text)
        .and_then(|mut p| p.parse_query())
    {
        Ok(q) => q,
        Err(e) => {
            r.manual.push(manual(
                "unreadable_query",
                format!("the query cannot be read: {e}"),
            ));
            return r;
        }
    };
    let rw = rewrite(&mut query, &v.database, &target, names);
    r.manual.extend(rw.manual);
    r.reads = rw
        .tables
        .keys()
        .map(|(db, t)| format!("{db}.{t}"))
        .filter(|s| exported.contains(s) && *s != v.source())
        .collect();

    let mut properties = String::new();
    if materialized {
        r.info.push(info(
            "no_query_rewrite",
            "StarRocks answered queries on the base tables from this view; in LakeSpace only queries that name the dynamic table read it",
        ));
        for p in &header.physical {
            r.info.push(info(
                p,
                "a storage layout clause; LakeSpace lays out the table itself",
            ));
        }
        for (k, _) in &header.properties {
            if let Some((_, why)) = MEANINGFUL_PROPERTIES.iter().find(|(n, _)| n == k) {
                r.manual.push(manual("property", format!("{k}: {why}")));
            } else if PHYSICAL_PROPERTIES.contains(&k.as_str()) || k.starts_with("session.") {
                r.info.push(info(
                    "property",
                    format!("{k} tunes StarRocks storage, refresh or rewrite and is dropped"),
                ));
            } else {
                r.manual.push(manual(
                    "property",
                    format!("{k} is not known; decide whether it matters"),
                ));
            }
        }
        match &header.refresh {
            None => r.manual.push(manual(
                "synchronous_materialized_view",
                "the definition has no REFRESH clause, so it is a synchronous rollup; LakeSpace has no rollups",
            )),
            Some(tokens) => match refresh(tokens, &mut r.info) {
                Ok(rf) => {
                    properties.push_str(&format!(" TARGET_LAG = {}", rf.lag));
                    if rf.deferred {
                        properties.push_str(" INITIALIZE = ON_SCHEDULE");
                    }
                }
                Err(f) => r.manual.push(f),
            },
        }
    } else {
        if !header.physical.is_empty() || !header.properties.is_empty() || header.refresh.is_some()
        {
            r.manual.push(manual(
                "unreadable_definition",
                "a view has materialized view clauses",
            ));
        }
        if header.security.as_deref() != Some("INVOKER") {
            r.info.push(info(
                "invoker_rights",
                "LakeSpace views run with the reader's rights: a reader needs SELECT on every table the view reads, where StarRocks checked only the view",
            ));
        }
    }
    if !r.manual.is_empty() {
        return r;
    }
    let body = match requote(&query.to_string()) {
        Ok(b) => b,
        Err(e) => {
            r.manual.push(manual("unreadable_query", e));
            return r;
        }
    };
    let mut sql = if materialized {
        format!("CREATE DYNAMIC TABLE {}", sql_name(&target))
    } else {
        format!("CREATE VIEW {}", sql_name(&target))
    };
    if !header.columns.is_empty() {
        let cols: Vec<String> = header
            .columns
            .iter()
            .map(|(c, comment)| match comment {
                Some(text) => format!("{} COMMENT = {}", sql_ident(c), sql_string(text)),
                None => sql_ident(c),
            })
            .collect();
        sql.push_str(&format!(" ({})", cols.join(", ")));
    }
    sql.push_str(&properties);
    if let Some(c) = header.comment.as_deref().filter(|c| !c.is_empty()) {
        sql.push_str(&format!(" COMMENT = {}", sql_string(c)));
    }
    sql.push_str(" AS ");
    sql.push_str(&body);
    match check(&sql) {
        Ok(()) => {
            r.status = ViewStatus::Translated;
            r.statement = Some(sql);
        }
        Err(e) => r.manual.push(manual("sql_refused", e)),
    }
    r
}

/// The statement must be one LakeSpace statement the admission validator admits.
pub fn check(sql: &str) -> Result<(), String> {
    let parsed = lakespace_sql::parse(sql).map_err(|e| e.to_string())?;
    match parsed.as_slice() {
        [one] => validate(one, &ValidationContext::default()).map_err(|e| e.to_string()),
        _ => Err("the translation is not one statement".into()),
    }
}

/// Translates one statement of a migrated task's body (W5 R7): a query,
/// `INSERT`, `UPDATE` or `DELETE` in StarRocks SQL run in database
/// `own_db`, for the task `target`. Names, functions and operators are
/// rewritten as in a view, by the same rules; anything else is a manual
/// item. Returns the LakeSpace statement, or every manual item found.
pub fn translate_statement(
    text: &str,
    own_db: &str,
    target: &TargetName,
    names: &Names,
) -> Result<String, Vec<Finding>> {
    let text = text.trim().trim_end_matches(';').trim();
    let parsed = Parser::new(&MySqlDialect {})
        .try_with_sql(text)
        .and_then(|mut p| p.parse_statements());
    let mut statement = match parsed {
        Ok(mut v) if v.len() == 1 => v.remove(0),
        Ok(_) => {
            return Err(vec![manual(
                "statement",
                "a task body element must hold one statement",
            )]);
        }
        Err(e) => {
            return Err(vec![manual(
                "unreadable_statement",
                format!("the statement cannot be read: {e}"),
            )]);
        }
    };
    match &statement {
        Statement::Query(_)
        | Statement::Insert(_)
        | Statement::Update(_)
        | Statement::Delete(_) => {}
        other => {
            let kind = other.to_string();
            let word = kind
                .split_whitespace()
                .next()
                .unwrap_or("this")
                .to_uppercase();
            return Err(vec![manual(
                "statement",
                format!("{word} is not a statement a migrated task runs; recreate it by hand"),
            )]);
        }
    }
    if let Statement::Insert(i) = &statement
        && i.overwrite
    {
        return Err(vec![manual(
            "insert_overwrite",
            "INSERT OVERWRITE replaces StarRocks partitions; decide the LakeSpace statement by hand",
        )]);
    }
    let rw = rewrite(&mut statement, own_db, target, names);
    if !rw.manual.is_empty() {
        return Err(rw.manual);
    }
    let sql =
        requote(&statement.to_string()).map_err(|e| vec![manual("unreadable_statement", e)])?;
    check(&sql).map_err(|e| vec![manual("sql_refused", e)])?;
    Ok(sql)
}
