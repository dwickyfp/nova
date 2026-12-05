//! Token helpers shared by the LakeSpace parser, the type parser and the validator.

use sqlparser::ast::{Ident, ObjectName, ObjectNamePart};
use sqlparser::parser::{Parser, ParserError};
use sqlparser::tokenizer::{Location, Span, Token, TokenWithSpan};

use crate::error::{ErrorCode, LakeSpaceError, Position, Result};

pub(crate) fn position(loc: Location) -> Position {
    Position::new(loc.line, loc.column)
}

pub(crate) fn location(tok: &TokenWithSpan) -> Position {
    position(tok.span.start)
}

pub(crate) fn span_position(span: Span) -> Option<Position> {
    (span.start.line > 0).then(|| position(span.start))
}

/// The upper-case text of an unquoted word token.
pub(crate) fn word_upper(tok: &TokenWithSpan) -> Option<String> {
    match &tok.token {
        Token::Word(w) if w.quote_style.is_none() => Some(w.value.to_ascii_uppercase()),
        _ => None,
    }
}

pub(crate) fn is_word(tok: &TokenWithSpan, word: &str) -> bool {
    matches!(&tok.token, Token::Word(w) if w.quote_style.is_none() && w.value.eq_ignore_ascii_case(word))
}

pub(crate) fn peek_is(parser: &Parser, word: &str) -> bool {
    is_word(parser.peek_token_ref(), word)
}

pub(crate) fn peek_nth_is(parser: &Parser, n: usize, word: &str) -> bool {
    is_word(parser.peek_nth_token_ref(n), word)
}

/// Consumes `word` if it is next.
pub(crate) fn eat(parser: &mut Parser, word: &str) -> bool {
    if peek_is(parser, word) {
        parser.next_token();
        true
    } else {
        false
    }
}

/// Consumes the words if they are all next.
pub(crate) fn eat_all(parser: &mut Parser, words: &[&str]) -> bool {
    if words
        .iter()
        .enumerate()
        .all(|(i, w)| peek_nth_is(parser, i, w))
    {
        for _ in words {
            parser.next_token();
        }
        true
    } else {
        false
    }
}

pub(crate) fn syntax_at(tok: &TokenWithSpan, message: impl Into<String>) -> LakeSpaceError {
    LakeSpaceError::new(ErrorCode::SyntaxError, message).at(location(tok))
}

/// A description of a token for messages that never shows literal contents
/// (ADR-002 §5: no data values in messages).
pub(crate) fn describe(tok: &TokenWithSpan) -> String {
    match &tok.token {
        Token::EOF => "end of input".into(),
        Token::Word(w) if w.quote_style.is_some() => format!("\"{}\"", w.value),
        Token::Word(w) => w.value.to_lowercase(),
        Token::SingleQuotedString(_)
        | Token::DoubleQuotedString(_)
        | Token::DollarQuotedString(_)
        | Token::NationalStringLiteral(_)
        | Token::EscapedStringLiteral(_)
        | Token::UnicodeStringLiteral(_)
        | Token::HexStringLiteral(_)
        | Token::SingleQuotedByteStringLiteral(_)
        | Token::DoubleQuotedByteStringLiteral(_)
        | Token::TripleSingleQuotedString(_)
        | Token::TripleDoubleQuotedString(_) => "a string literal".into(),
        Token::Number(..) => "a number".into(),
        Token::Placeholder(_) => "a parameter".into(),
        other => other.to_string(),
    }
}

pub(crate) fn expect_word(parser: &mut Parser, word: &str) -> Result<()> {
    let tok = parser.next_token();
    if is_word(&tok, word) {
        Ok(())
    } else {
        Err(syntax_at(
            &tok,
            format!("expected {word}, found {}", describe(&tok)),
        ))
    }
}

pub(crate) fn expect_words(parser: &mut Parser, words: &[&str]) -> Result<()> {
    for w in words {
        expect_word(parser, w)?;
    }
    Ok(())
}

pub(crate) fn expect_token(parser: &mut Parser, token: Token) -> Result<()> {
    let tok = parser.next_token();
    if tok.token == token {
        Ok(())
    } else {
        Err(syntax_at(
            &tok,
            format!("expected {token}, found {}", describe(&tok)),
        ))
    }
}

/// Folds an identifier: unquoted names are stored in lowercase (ADR-002 Q1).
pub(crate) fn fold(mut ident: Ident) -> Ident {
    if ident.quote_style.is_none() {
        ident.value = ident.value.to_lowercase();
    }
    ident
}

fn string_in_name_position(tok: &TokenWithSpan) -> LakeSpaceError {
    let mut e = syntax_at(tok, "an object name is an identifier, not a string");
    if let Token::SingleQuotedString(s) = &tok.token {
        if !s.is_empty()
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.')
        {
            e = e.with_hint(format!("write {s} without quotes"));
        } else {
            e = e.with_hint("write the name without quotes, or in double quotes");
        }
    }
    e
}

/// One identifier, folded. A string literal here is a syntax error with a
/// hint (NSQL-NAME-006).
pub(crate) fn parse_ident(parser: &mut Parser) -> Result<Ident> {
    let tok = parser.next_token();
    match &tok.token {
        Token::Word(w) => {
            if w.quote_style.is_none() && w.value.to_ascii_lowercase().starts_with("lakespace$") {
                return Err(syntax_at(
                    &tok,
                    "names that start with lakespace$ are reserved for system columns",
                ));
            }
            Ok(fold(Ident {
                value: w.value.clone(),
                quote_style: w.quote_style,
                span: tok.span,
            }))
        }
        Token::SingleQuotedString(_) => Err(string_in_name_position(&tok)),
        _ => Err(syntax_at(
            &tok,
            format!("expected a name, found {}", describe(&tok)),
        )),
    }
}

/// `name`, `schema.name` or `database.schema.name`, folded. `IDENTIFIER(:p)`
/// binds a name from a parameter (NSQL-NAME-005).
pub(crate) fn parse_object_name(parser: &mut Parser) -> Result<ObjectName> {
    if peek_is(parser, "IDENTIFIER") && parser.peek_nth_token_ref(1).token == Token::LParen {
        let at = parser.next_token();
        parser.next_token();
        let arg = parser.next_token();
        let name = match &arg.token {
            Token::Placeholder(p) if p.starts_with(':') => p.clone(),
            Token::Colon => match parser.next_token().token {
                Token::Word(w) => format!(":{}", w.value),
                _ => {
                    return Err(syntax_at(
                        &arg,
                        "IDENTIFIER takes a named parameter such as :name",
                    ));
                }
            },
            Token::SingleQuotedString(_) => {
                return Err(
                    syntax_at(&arg, "IDENTIFIER takes a parameter, not a string")
                        .with_hint("write the name directly, or bind it with IDENTIFIER(:name)"),
                );
            }
            _ => {
                return Err(syntax_at(
                    &arg,
                    "IDENTIFIER takes a named parameter such as :name",
                ));
            }
        };
        expect_token(parser, Token::RParen)?;
        let ident = Ident {
            value: name,
            quote_style: None,
            span: at.span,
        };
        return Ok(ObjectName(vec![ObjectNamePart::Function(
            sqlparser::ast::ObjectNamePartFunction {
                name: Ident::new("IDENTIFIER"),
                args: vec![sqlparser::ast::FunctionArg::Unnamed(
                    sqlparser::ast::FunctionArgExpr::Expr(sqlparser::ast::Expr::Identifier(ident)),
                )],
            },
        )]));
    }
    let mut parts = vec![parse_ident(parser)?];
    while parser.peek_token_ref().token == Token::Period {
        parser.next_token();
        parts.push(parse_ident(parser)?);
    }
    if parts.len() > 3 {
        return Err(LakeSpaceError::new(
            ErrorCode::SyntaxError,
            "a name has at most three parts: database.schema.name",
        )
        .at_if_unset(span_position(parts[0].span)));
    }
    Ok(ObjectName(
        parts.into_iter().map(ObjectNamePart::Identifier).collect(),
    ))
}

pub(crate) fn parse_ident_list(parser: &mut Parser) -> Result<Vec<Ident>> {
    let mut out = vec![parse_ident(parser)?];
    while parser.consume_token(&Token::Comma) {
        out.push(parse_ident(parser)?);
    }
    Ok(out)
}

pub(crate) fn parse_paren_ident_list(parser: &mut Parser) -> Result<Vec<Ident>> {
    expect_token(parser, Token::LParen)?;
    let list = parse_ident_list(parser)?;
    expect_token(parser, Token::RParen)?;
    Ok(list)
}

pub(crate) fn parse_name_list(parser: &mut Parser) -> Result<Vec<ObjectName>> {
    let mut out = vec![parse_object_name(parser)?];
    while parser.consume_token(&Token::Comma) {
        out.push(parse_object_name(parser)?);
    }
    Ok(out)
}

pub(crate) fn parse_string(parser: &mut Parser) -> Result<String> {
    let tok = parser.next_token();
    match tok.token {
        Token::SingleQuotedString(s) => Ok(s),
        _ => Err(syntax_at(
            &tok,
            format!("expected a string, found {}", describe(&tok)),
        )),
    }
}

pub(crate) fn parse_uint(parser: &mut Parser) -> Result<u64> {
    let tok = parser.next_token();
    match &tok.token {
        Token::Number(n, false) => n
            .parse()
            .map_err(|_| syntax_at(&tok, "expected a whole number")),
        _ => Err(syntax_at(
            &tok,
            format!("expected a whole number, found {}", describe(&tok)),
        )),
    }
}

/// Converts an upstream parser error to a LakeSpace syntax error. The upstream
/// message names the token found, which can be a literal; literal contents
/// are replaced so no data value reaches the message (NSQL-ERR-002).
pub(crate) fn from_parser_error(err: ParserError, fallback: Option<Position>) -> LakeSpaceError {
    let text = match &err {
        ParserError::TokenizerError(s) | ParserError::ParserError(s) => s.clone(),
        ParserError::RecursionLimitExceeded => {
            return LakeSpaceError::new(
                ErrorCode::SyntaxError,
                "the statement is nested too deeply",
            )
            .at_if_unset(fallback);
        }
    };
    let (body, pos) = match text.rfind(" at Line: ") {
        Some(i) => {
            let rest = &text[i + " at Line: ".len()..];
            let mut it = rest.split(", Column: ");
            let line = it.next().and_then(|l| l.trim().parse().ok());
            let col = it.next().and_then(|c| c.trim().parse().ok());
            let pos = match (line, col) {
                (Some(l), Some(c)) => Some(Position::new(l, c)),
                _ => fallback,
            };
            (&text[..i], pos)
        }
        None => (text.as_str(), fallback),
    };
    let message = redact_found(body.trim());
    LakeSpaceError::new(ErrorCode::SyntaxError, message).at_if_unset(pos)
}

/// Rewrites "Expected: X, found: 'abc'" into lowercase LakeSpace style and hides
/// quoted literal contents.
fn redact_found(msg: &str) -> String {
    let msg = msg.strip_prefix("sql parser error: ").unwrap_or(msg);
    let (expected, found) = match msg.split_once(", found: ") {
        Some((e, f)) => (e, Some(f)),
        None => (msg, None),
    };
    let expected = expected.strip_prefix("Expected: ").unwrap_or(expected);
    match found {
        Some(found) => {
            let found = found.trim();
            let shown =
                if found.starts_with('\'') || found.starts_with("$$") || found.starts_with("E'") {
                    "a string literal".to_owned()
                } else if found.chars().next().is_some_and(|c| c.is_ascii_digit()) {
                    "a number".to_owned()
                } else if found == "EOF" {
                    "end of input".to_owned()
                } else {
                    found.to_lowercase()
                };
            format!("expected {}, found {shown}", expected.to_lowercase())
        }
        None => {
            let mut m = expected.to_owned();
            if let Some(first) = m.get(..1) {
                m.replace_range(..1, &first.to_lowercase());
            }
            m.trim_end_matches('.').to_owned()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_literals() {
        assert_eq!(
            redact_found("Expected: end of statement, found: 'secret'"),
            "expected end of statement, found a string literal"
        );
        assert_eq!(
            redact_found("Expected: ), found: 42"),
            "expected ), found a number"
        );
        assert_eq!(
            redact_found("Expected: ), found: FOO"),
            "expected ), found foo"
        );
    }
}
