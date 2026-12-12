//! `LakeSpaceParser` (ADR-002 §6.2).
//!
//! 1. Tokenize with [`LakeSpaceDialect`].
//! 2. Lexical checks the upstream AST cannot express: `!=` (the one spelling
//!    is `<>`) and the reserved `lakespace$type$` prefix.
//! 3. Complex types in casts (`AS ARRAY(T)`, `::STRUCT(...)`, `MAP(K, V)`)
//!    are parsed with the LakeSpace type grammar and replaced by an opaque
//!    reference `lakespace$type$<n>`, because the upstream parser cannot parse
//!    `ARRAY(T)` and flattens `STRUCT`/`MAP` into raw words.
//! 4. Dispatch on the leading words: queries and `INSERT`/`UPDATE`/`DELETE`/
//!    `MERGE` go to the upstream parser; every other statement is parsed here
//!    into the LakeSpace AST. Upstream cannot parse the LakeSpace DDL grammar (typed
//!    durations, `PARTITION BY (DAY(c))`, symmetric `SET`/`UNSET`), and the
//!    measured lossy cases (`CREATE OR ALTER`, `EXECUTE TASK`, `SHOW ...`)
//!    never reach it.

mod properties;
pub(crate) use properties::folded_duration;
mod statements;
pub(crate) mod util;

use sqlparser::ast::Expr;
use sqlparser::parser::Parser;
use sqlparser::tokenizer::{Location, Span, Token, TokenWithSpan, Tokenizer, Whitespace, Word};

use crate::ast::ParsedStatement;
use crate::dialect::LakeSpaceDialect;
use crate::error::{ErrorCode, LakeSpaceError, Position, Result};
use crate::features::feature;
use crate::types::{LakeSpaceType, parse_type};
use util::*;

/// The prefix of an opaque complex-type reference in the upstream AST.
pub const TYPE_REF_PREFIX: &str = "lakespace$type$";

/// An `OFFSET => -1 HOUR` reaches the upstream AST as the word
/// `lakespace$duration$-1$HOUR` (query.md §2.1); users cannot write it.
pub const DURATION_PREFIX: &str = "lakespace$duration$";

/// A stage read as a table (`FROM @stage/path`) reaches the upstream AST as
/// the table `lakespace$stage$<n>`, the statement's `stage_reads[n]`.
pub const STAGE_PREFIX: &str = "lakespace$stage$";

/// The prefix of names the planner reserves for internal functions and
/// types; user SQL cannot call or write them.
pub const INTERNAL_PREFIX: &str = "lakespace$";

/// Builds the error for a grammar form reserved for a later phase.
pub(crate) fn reserved(feature_id: &str, at: &TokenWithSpan) -> LakeSpaceError {
    let f = feature(feature_id);
    let mut e = LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!("{} is reserved for {}", f.form, f.phase),
    )
    .with_feature(f.id)
    .at(location(at));
    if let Some(h) = f.hint {
        e = e.with_hint(h);
    }
    e
}

/// The LakeSpace SQL parser.
#[derive(Debug, Default, Clone, Copy)]
pub struct LakeSpaceParser {
    dialect: LakeSpaceDialect,
}

impl LakeSpaceParser {
    pub fn new() -> Self {
        LakeSpaceParser {
            dialect: LakeSpaceDialect::new(),
        }
    }

    /// Parses a script of one or more statements separated by `;`.
    pub fn parse(&self, sql: &str) -> Result<Vec<ParsedStatement>> {
        Ok(self
            .parse_with_spans(sql)?
            .into_iter()
            .map(|s| s.statement)
            .collect())
    }

    /// Parses a script like [`Self::parse`], with each statement's byte
    /// range in `sql`: from its first token to the end of its last, without
    /// the `;` that ends it.
    pub fn parse_with_spans(&self, sql: &str) -> Result<Vec<SpannedStatement>> {
        self.parse_script(sql).map_err(|mut e| {
            // The end-of-input token has no location; report the end of the text.
            if e.position.is_some_and(|p| p.line == 0) {
                e.position = Some(end_position(sql));
            }
            e
        })
    }

    /// Diagnostic name for a rejected worksheet statement. Return grammar words only:
    /// a user identifier, password or literal must never become the command label.
    pub fn worksheet_command(&self, sql: &str, at: Option<&crate::Position>) -> String {
        let Ok(tokens) = Tokenizer::new(&self.dialect, sql).tokenize_with_location() else {
            return "SQL statement".to_owned();
        };
        let mut words = Vec::new();
        let mut prefix = true;
        for token in tokens {
            match token.token {
                Token::SemiColon => {
                    if at.is_none_or(|p| {
                        (token.span.start.line, token.span.start.column) >= (p.line, p.column)
                    }) {
                        break;
                    }
                    words.clear();
                    prefix = true;
                }
                Token::Whitespace(_) => {}
                Token::Word(w) if prefix && words.len() < 4 && w.quote_style.is_none() => {
                    let word = w.value.to_ascii_uppercase();
                    if matches!(
                        word.as_str(),
                        "CREATE"
                            | "OR"
                            | "REPLACE"
                            | "ALTER"
                            | "DROP"
                            | "UNDROP"
                            | "SHOW"
                            | "DESCRIBE"
                            | "DESC"
                            | "SET"
                            | "USE"
                            | "FORCE"
                            | "PASSWORD"
                            | "CHANGE"
                            | "USER"
                            | "ROLE"
                            | "DEFAULT"
                            | "GRANT"
                            | "REVOKE"
                            | "CONNECTION"
                            | "CONNECTIONS"
                            | "FOREIGN"
                            | "EXTERNAL"
                            | "CATALOG"
                            | "CATALOGS"
                            | "REFRESH"
                            | "ML"
                            | "MODEL"
                            | "FORECAST"
                            | "SELECT"
                            | "WITH"
                            | "ML_MODEL"
                            | "ML_PREDICT"
                            | "ML_PREDICT_TABLE"
                            | "ML_FORECAST"
                            | "SUBMIT"
                            | "EXECUTE"
                            | "TASK"
                            | "TASKS"
                            | "STREAM"
                            | "PIPE"
                            | "ROUTINE"
                            | "LOAD"
                            | "LABEL"
                            | "BACKUP"
                            | "RESTORE"
                            | "REPOSITORY"
                            | "EXPORT"
                            | "COPY"
                            | "INTO"
                            | "TABLE"
                            | "VIEW"
                            | "SCHEMA"
                            | "DATABASE"
                            | "INSERT"
                            | "DELETE"
                            | "TRUNCATE"
                            | "UPDATE"
                            | "MERGE"
                    ) {
                        words.push(word);
                    } else {
                        prefix = false;
                    }
                }
                _ => prefix = false,
            }
        }
        if words.is_empty() {
            "SQL statement".to_owned()
        } else {
            words.join(" ")
        }
    }

    fn parse_script(&self, sql: &str) -> Result<Vec<SpannedStatement>> {
        let tokens = Tokenizer::new(&self.dialect, sql)
            .tokenize_with_location()
            .map_err(|e| tokenizer_error(&self.dialect, sql, &e))?;
        lexical_checks(sql, &tokens)?;
        let tokens = normalize_names(tokens);
        let (tokens, type_refs) = rewrite_complex_types(&self.dialect, tokens)?;
        let tokens = rewrite_offset_durations(tokens);
        let (tokens, stage_reads) = rewrite_stage_reads(&self.dialect, tokens)?;
        let tokens = rewrite_merge_by_name(tokens)?;
        let mut parser = Parser::new(&self.dialect).with_tokens_with_locations(tokens);
        let mut out = Vec::new();
        loop {
            while parser.consume_token(&Token::SemiColon) {}
            if parser.peek_token_ref().token == Token::EOF {
                break;
            }
            let index = out.len();
            let start = location(parser.peek_token_ref());
            let mut ctx = statements::Ctx::default();
            let statement = statements::parse_statement(&mut parser, &mut ctx)
                .map_err(|e| e.at_if_unset(Some(start)).with_statement_index(index))?;
            let end = parser.get_current_token().span.end;
            let next = parser.peek_token();
            if !matches!(next.token, Token::SemiColon | Token::EOF) {
                return Err(syntax_at(
                    &next,
                    format!("expected ; or end of input, found {}", describe(&next)),
                )
                .with_statement_index(index));
            }
            let bytes = byte_offset(sql, start)..byte_offset(sql, position(end));
            out.push(SpannedStatement {
                statement: ParsedStatement {
                    statement,
                    index,
                    position: start,
                    features: ctx.features,
                    type_refs: type_refs.clone(),
                    stage_reads: stage_reads.clone(),
                },
                bytes,
            });
        }
        if out.is_empty() {
            return Err(LakeSpaceError::new(
                ErrorCode::SyntaxError,
                "the input contains no statement",
            )
            .at(Position::new(1, 1)));
        }
        Ok(out)
    }

    /// Parses exactly one statement.
    pub fn parse_one(&self, sql: &str) -> Result<ParsedStatement> {
        let mut all = self.parse(sql)?;
        if all.len() != 1 {
            return Err(LakeSpaceError::new(
                ErrorCode::SyntaxError,
                "expected exactly one statement",
            )
            .with_statement_index(1)
            .at_if_unset(Some(all[1].position)));
        }
        Ok(all.remove(0))
    }
}

/// One expression parsed on its own (R11: a semantic model's metric or
/// field), with the facts the AST does not keep.
#[derive(Debug, Clone)]
pub struct ParsedExpression {
    pub expr: Expr,
    /// The text holds a comment or an optimizer hint.
    pub comment: bool,
    /// Complex types in casts, as in [`ParsedStatement::type_refs`].
    pub type_refs: Vec<LakeSpaceType>,
}

impl LakeSpaceParser {
    /// Parses `sql` as exactly one expression, with the statement grammar's
    /// tokenizer, lexical checks and complex-type casts. Anything after the
    /// expression is a syntax error.
    pub fn parse_expression(&self, sql: &str) -> Result<ParsedExpression> {
        self.parse_expression_inner(sql).map_err(|mut e| {
            if e.position.is_some_and(|p| p.line == 0) {
                e.position = Some(end_position(sql));
            }
            e
        })
    }

    fn parse_expression_inner(&self, sql: &str) -> Result<ParsedExpression> {
        let tokens = Tokenizer::new(&self.dialect, sql)
            .tokenize_with_location()
            .map_err(|e| tokenizer_error(&self.dialect, sql, &e))?;
        let comment = tokens.iter().any(|t| {
            matches!(
                t.token,
                Token::Whitespace(
                    Whitespace::SingleLineComment { .. } | Whitespace::MultiLineComment(_)
                )
            )
        });
        lexical_checks(sql, &tokens)?;
        let tokens = normalize_names(tokens);
        let (tokens, type_refs) = rewrite_complex_types(&self.dialect, tokens)?;
        let mut parser = Parser::new(&self.dialect).with_tokens_with_locations(tokens);
        let at = parser.peek_token();
        if at.token == Token::EOF {
            return Err(LakeSpaceError::new(
                ErrorCode::SyntaxError,
                "the input contains no expression",
            )
            .at(Position::new(1, 1)));
        }
        let expr = parser
            .parse_expr()
            .map_err(|e| from_parser_error(e, Some(location(&at))))?;
        let next = parser.peek_token();
        if next.token != Token::EOF {
            return Err(syntax_at(
                &next,
                format!("expected end of expression, found {}", describe(&next)),
            ));
        }
        Ok(ParsedExpression {
            expr,
            comment,
            type_refs,
        })
    }
}

/// A parsed statement and its byte range in the script.
#[derive(Debug, Clone)]
pub struct SpannedStatement {
    pub statement: ParsedStatement,
    /// Byte offsets into the text that was parsed, end exclusive.
    pub bytes: std::ops::Range<usize>,
}

/// The byte offset of a 1-based line and column (in characters) in `sql`;
/// the end of `sql` for a position past it.
pub fn byte_offset(sql: &str, at: Position) -> usize {
    let mut line = 1;
    let mut column = 1;
    for (i, c) in sql.char_indices() {
        if line == at.line && column == at.column {
            return i;
        }
        if c == '\n' {
            line += 1;
            column = 1;
        } else {
            column += 1;
        }
    }
    sql.len()
}

/// Quoted identifiers in Unicode NFC, so two spellings of one name compare
/// equal and are duplicates where a name must be unique. Unquoted identifiers
/// are ASCII; string literals are values and stay as written.
fn normalize_names(mut tokens: Vec<TokenWithSpan>) -> Vec<TokenWithSpan> {
    let nfc = icu_normalizer::ComposingNormalizerBorrowed::new_nfc();
    for t in &mut tokens {
        if let Token::Word(Word {
            value,
            quote_style: Some(_),
            ..
        }) = &mut t.token
            && !value.is_ascii()
            && let std::borrow::Cow::Owned(n) = nfc.normalize(value)
        {
            *value = n;
        }
    }
    tokens
}

impl ParsedStatement {
    /// Canonical LakeSpace SQL for the statement: its display with complex-type
    /// references written back as LakeSpace types and `MERGE`'s wildcard
    /// actions as `ALL BY NAME`.
    pub fn to_sql(&self) -> String {
        let mut sql = self.statement.to_string();
        for (i, t) in self.type_refs.iter().enumerate().rev() {
            sql = sql.replace(&format!("{TYPE_REF_PREFIX}{i}"), &t.to_string());
        }
        for (i, r) in self.stage_reads.iter().enumerate().rev() {
            sql = sql.replace(&format!("{STAGE_PREFIX}{i}"), &r.to_string());
        }
        if let crate::ast::Statement::Dml(dml) = &self.statement
            && matches!(dml.as_ref(), sqlparser::ast::Statement::Merge(_))
        {
            // The upstream wildcard forms stand for `ALL BY NAME`.
            sql = sql
                .replace(" THEN UPDATE SET *", " THEN UPDATE ALL BY NAME")
                .replace(" THEN INSERT *", " THEN INSERT ALL BY NAME");
        }
        sql
    }
}

/// A tokenizer error, reported at the start of the unterminated construct
/// (NSQL-LEX-005). The upstream tokenizer reports an unterminated block
/// comment at the end of input; its start is the last `/*` whose prefix
/// tokenizes cleanly outside a line comment.
fn tokenizer_error(
    dialect: &LakeSpaceDialect,
    sql: &str,
    e: &sqlparser::tokenizer::TokenizerError,
) -> LakeSpaceError {
    let raw = e.message.to_lowercase();
    let mut at = Position::new(e.location.line, e.location.column);
    let message = if raw.contains("multi-line comment") {
        if let Some(start) = unterminated_comment_start(dialect, sql) {
            at = start;
        }
        "unterminated block comment".to_owned()
    } else if raw.contains("close delimiter") {
        "unterminated quoted identifier".to_owned()
    } else {
        raw.trim_end_matches('.').to_owned()
    };
    LakeSpaceError::new(ErrorCode::SyntaxError, message).at(at)
}

fn unterminated_comment_start(dialect: &LakeSpaceDialect, sql: &str) -> Option<Position> {
    let mut found = None;
    for (i, _) in sql.match_indices("/*") {
        let Ok(prefix) = Tokenizer::new(dialect, &sql[..i]).tokenize() else {
            continue;
        };
        let in_line_comment = matches!(
            prefix.last(),
            Some(Token::Whitespace(sqlparser::tokenizer::Whitespace::SingleLineComment { comment, .. }))
                if !comment.ends_with('\n')
        );
        if in_line_comment {
            continue;
        }
        let before = &sql[..i];
        let line = before.matches('\n').count() as u64 + 1;
        let column = before.rsplit('\n').next().map_or(0, |l| l.chars().count()) as u64 + 1;
        found = Some(Position::new(line, column));
    }
    found
}

/// The position just after the last character of `sql`.
fn end_position(sql: &str) -> Position {
    let line = sql.matches('\n').count() as u64 + 1;
    let column = sql.rsplit('\n').next().map_or(0, |l| l.chars().count()) as u64 + 1;
    Position::new(line, column)
}

fn char_at(sql: &str, loc: Location) -> Option<char> {
    let line = sql.lines().nth((loc.line as usize).checked_sub(1)?)?;
    line.chars().nth((loc.column as usize).checked_sub(1)?)
}

fn lexical_checks(sql: &str, tokens: &[TokenWithSpan]) -> Result<()> {
    for tok in tokens {
        match &tok.token {
            Token::Neq if char_at(sql, tok.span.start) == Some('!') => {
                return Err(LakeSpaceError::new(
                    ErrorCode::SynonymNotAllowed,
                    "!= is not a LakeSpace operator",
                )
                .with_hint("use <>")
                .at(location(tok)));
            }
            Token::Word(w)
                if w.quote_style.is_none()
                    && (w.value.to_ascii_lowercase().starts_with(TYPE_REF_PREFIX)
                        || w.value.to_ascii_lowercase().starts_with(DURATION_PREFIX)) =>
            {
                return Err(syntax_at(
                    tok,
                    "names that start with lakespace$ are reserved for system columns",
                ));
            }
            _ => {}
        }
    }
    Ok(())
}

fn is_ws(tok: &TokenWithSpan) -> bool {
    matches!(tok.token, Token::Whitespace(_))
}

fn next_non_ws(tokens: &[TokenWithSpan], from: usize) -> Option<usize> {
    (from..tokens.len()).find(|&i| !is_ws(&tokens[i]))
}

fn matching_paren(tokens: &[TokenWithSpan], open: usize) -> Option<usize> {
    let mut depth = 0usize;
    for (i, t) in tokens.iter().enumerate().skip(open) {
        match t.token {
            Token::LParen => depth += 1,
            Token::RParen => {
                depth -= 1;
                if depth == 0 {
                    return Some(i);
                }
            }
            Token::EOF | Token::SemiColon => return None,
            _ => {}
        }
    }
    None
}

/// Replaces `AS|:: ARRAY(...)|STRUCT(...)|MAP(...)` with type references.
/// `OFFSET => [-]n UNIT` becomes `OFFSET => lakespace$duration$<seconds>`, one
/// word spanning the duration, which time-travel lowering reads.
fn rewrite_offset_durations(mut tokens: Vec<TokenWithSpan>) -> Vec<TokenWithSpan> {
    let mut i = 0;
    while i < tokens.len() {
        if is_word(&tokens[i], "OFFSET")
            && let Some(arrow) = next_non_ws(&tokens, i + 1)
            && tokens[arrow].token == Token::RArrow
            && let Some(mut n) = next_non_ws(&tokens, arrow + 1)
        {
            let start = n;
            let negative = tokens[n].token == Token::Minus;
            if negative && let Some(next) = next_non_ws(&tokens, n + 1) {
                n = next;
            }
            let amount = match &tokens[n].token {
                Token::Number(v, false) => v.parse::<i64>().ok(),
                _ => None,
            };
            let unit = next_non_ws(&tokens, n + 1).and_then(|u| match &tokens[u].token {
                Token::Word(w)
                    if w.quote_style.is_none()
                        && properties::duration_seconds(&w.value.to_ascii_uppercase())
                            .is_some() =>
                {
                    Some((u, w.value.to_ascii_uppercase()))
                }
                _ => None,
            });
            if let (Some(amount), Some((u, unit))) = (amount, unit) {
                let sign = if negative { "-" } else { "" };
                let word = TokenWithSpan {
                    token: Token::Word(Word {
                        value: format!("{DURATION_PREFIX}{sign}{amount}${unit}"),
                        quote_style: None,
                        keyword: sqlparser::keywords::Keyword::NoKeyword,
                    }),
                    span: Span::new(tokens[start].span.start, tokens[u].span.end),
                };
                tokens.splice(start..=u, [word]);
                i = start + 1;
                continue;
            }
        }
        i += 1;
    }
    tokens
}

/// `MERGE ... THEN UPDATE ALL BY NAME` and `THEN INSERT ALL BY NAME`
/// (dml.md §4) reach the upstream AST as its wildcard forms, `UPDATE SET *`
/// and `INSERT *`, which no LakeSpace statement can spell: a written `*`
/// there is refused with the LakeSpace form as its hint. [`ParsedStatement::to_sql`]
/// writes the LakeSpace form back.
fn rewrite_merge_by_name(mut tokens: Vec<TokenWithSpan>) -> Result<Vec<TokenWithSpan>> {
    let mut i = 0;
    while i < tokens.len() {
        let action = if is_word(&tokens[i], "UPDATE") {
            Some(true)
        } else if is_word(&tokens[i], "INSERT") {
            Some(false)
        } else {
            None
        };
        let after_then = (0..i)
            .rev()
            .find(|&p| !is_ws(&tokens[p]))
            .is_some_and(|p| is_word(&tokens[p], "THEN"));
        if let (Some(update), true) = (action, after_then) {
            let next = |from: usize| next_non_ws(&tokens, from);
            let mut star = next(i + 1);
            if update && star.is_some_and(|s| is_word(&tokens[s], "SET")) {
                star = star.and_then(|s| next(s + 1));
            }
            if let Some(s) = star.filter(|&s| tokens[s].token == Token::Mul) {
                let (written, canonical) = if update {
                    ("update set *", "UPDATE ALL BY NAME")
                } else {
                    ("insert *", "INSERT ALL BY NAME")
                };
                return Err(LakeSpaceError::new(
                    ErrorCode::SynonymNotAllowed,
                    format!("{written} is not LakeSpace SQL"),
                )
                .with_hint(format!("use {canonical}"))
                .at(location(&tokens[s])));
            }
            let all = next(i + 1).filter(|&a| is_word(&tokens[a], "ALL"));
            let by = all
                .and_then(|a| next(a + 1))
                .filter(|&b| is_word(&tokens[b], "BY"));
            let name = by
                .and_then(|b| next(b + 1))
                .filter(|&n| is_word(&tokens[n], "NAME"));
            if let (Some(all), Some(name)) = (all, name) {
                let span = Span::new(tokens[all].span.start, tokens[name].span.end);
                let mut with = vec![];
                if update {
                    with.push(TokenWithSpan {
                        token: Token::Word(Word {
                            value: "SET".into(),
                            quote_style: None,
                            keyword: sqlparser::keywords::Keyword::SET,
                        }),
                        span,
                    });
                }
                with.push(TokenWithSpan {
                    token: Token::Mul,
                    span,
                });
                tokens.splice(all..=name, with);
            }
        }
        i += 1;
    }
    Ok(tokens)
}

/// Replaces each stage read as a table, `@stage[/path] [(FORMAT => (...))]`
/// after `FROM` or `JOIN`, by the table `lakespace$stage$<n>`, and returns
/// the reads. The stage a `COPY INTO` loads from or unloads to, outside
/// parentheses, stays the statement's own.
fn rewrite_stage_reads(
    dialect: &LakeSpaceDialect,
    mut tokens: Vec<TokenWithSpan>,
) -> Result<(Vec<TokenWithSpan>, Vec<crate::ast::StageRead>)> {
    let mut reads = Vec::new();
    let mut depth = 0usize;
    let mut copy = false;
    let mut i = 0;
    while i < tokens.len() {
        match &tokens[i].token {
            Token::LParen => depth += 1,
            Token::RParen => depth = depth.saturating_sub(1),
            Token::SemiColon if depth == 0 => copy = false,
            Token::Word(w) if depth == 0 && w.quote_style.is_none() => {
                copy |= w.value.eq_ignore_ascii_case("COPY");
            }
            Token::AtSign if !(copy && depth == 0) => {
                let after_from = (0..i)
                    .rev()
                    .find(|&p| !is_ws(&tokens[p]))
                    .is_some_and(|p| is_word(&tokens[p], "FROM") || is_word(&tokens[p], "JOIN"));
                if after_from {
                    let (read, end) = stage_read(dialect, &tokens, i)?;
                    let word = TokenWithSpan {
                        token: Token::Word(Word {
                            value: format!("{STAGE_PREFIX}{}", reads.len()),
                            quote_style: None,
                            keyword: sqlparser::keywords::Keyword::NoKeyword,
                        }),
                        span: Span::new(tokens[i].span.start, tokens[end - 1].span.end),
                    };
                    tokens.splice(i..end, [word]);
                    reads.push(read);
                }
            }
            _ => {}
        }
        i += 1;
    }
    Ok((tokens, reads))
}

/// The stage read starting at the `@` at `at`, and the index after it.
fn stage_read(
    dialect: &LakeSpaceDialect,
    tokens: &[TokenWithSpan],
    at: usize,
) -> Result<(crate::ast::StageRead, usize)> {
    let mut p = Parser::new(dialect).with_tokens_with_locations(tokens[at..].to_vec());
    let stage = statements::parse_stage_ref(&mut p)?;
    let mut end = at + p.index();
    // `(FORMAT => (...))`
    let format = match next_non_ws(tokens, end) {
        Some(open)
            if tokens[open].token == Token::LParen
                && let Some(key) = next_non_ws(tokens, open + 1)
                && is_word(&tokens[key], "FORMAT")
                && let Some(arrow) = next_non_ws(tokens, key + 1)
                && tokens[arrow].token == Token::RArrow =>
        {
            let close = matching_paren(tokens, open).ok_or_else(|| {
                syntax_at(&tokens[open], "the FORMAT of a stage read has no closing )")
            })?;
            // `FORMAT = (...)` as a COPY INTO property.
            let mut written = tokens[key..close].to_vec();
            written[arrow - key].token = Token::Eq;
            let mut f = Parser::new(dialect).with_tokens_with_locations(written);
            let mut props = properties::parse_properties(&mut f, properties::COPY_PROPERTIES)?;
            let rest = f.peek_token();
            if rest.token != Token::EOF || props.len() != 1 {
                return Err(syntax_at(
                    &rest,
                    "a stage read takes (FORMAT => (TYPE = ...)) only",
                ));
            }
            end = close + 1;
            match props.remove(0).value {
                crate::ast::PropertyValue::Nested(f) => Some(f),
                _ => {
                    return Err(syntax_at(
                        &tokens[key],
                        "FORMAT is properties in parentheses",
                    ));
                }
            }
        }
        _ => None,
    };
    Ok((crate::ast::StageRead { stage, format }, end))
}

fn rewrite_complex_types(
    dialect: &LakeSpaceDialect,
    tokens: Vec<TokenWithSpan>,
) -> Result<(Vec<TokenWithSpan>, Vec<LakeSpaceType>)> {
    let mut tokens = tokens;
    let mut refs = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        let cast_context = is_word(&tokens[i], "AS") || tokens[i].token == Token::DoubleColon;
        if cast_context && let Some(t) = next_non_ws(&tokens, i + 1) {
            let complex = ["ARRAY", "STRUCT", "MAP"]
                .iter()
                .any(|w| is_word(&tokens[t], w));
            if let Some(p) =
                next_non_ws(&tokens, t + 1).filter(|&p| complex && tokens[p].token == Token::LParen)
            {
                let end = matching_paren(&tokens, p)
                    .ok_or_else(|| syntax_at(&tokens[p], "unbalanced parentheses in a type"))?;
                let slice: Vec<TokenWithSpan> = tokens[t..=end].to_vec();
                let first = slice[0].clone();
                let mut sub = Parser::new(dialect).with_tokens_with_locations(slice);
                let ty = parse_type(&mut sub)?;
                if sub.peek_token_ref().token != Token::EOF {
                    let extra = sub.peek_token();
                    return Err(syntax_at(
                        &extra,
                        format!("unexpected {} in a type", describe(&extra)),
                    ));
                }
                let name = format!("{TYPE_REF_PREFIX}{}", refs.len());
                refs.push(ty);
                let replacement = TokenWithSpan {
                    token: Token::Word(Word {
                        value: name,
                        quote_style: None,
                        keyword: sqlparser::keywords::Keyword::NoKeyword,
                    }),
                    span: Span::new(first.span.start, tokens[end].span.end),
                };
                tokens.splice(t..=end, [replacement]);
                i = t + 1;
                continue;
            }
        }
        i += 1;
    }
    Ok((tokens, refs))
}

/// Parses `sql` and returns the statements (convenience for callers and tests).
pub fn parse(sql: &str) -> Result<Vec<ParsedStatement>> {
    LakeSpaceParser::new().parse(sql)
}
