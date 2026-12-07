//! Literal-free statement text for the audit (W5 R11): what an administrator
//! may read of a statement without its author's session.
//!
//! [`literal_free`] keeps one statement's keywords, names and operators and
//! writes `?` for each value: numbers, strings of every quoting, `TRUE`,
//! `FALSE`, `NULL` and parameters. Comments and whitespace become one space
//! each. A `GRANT` or `REVOKE` keeps everything up to `TO` or `FROM` and hides
//! the grantee. It is the engine's replacement for the app's StarRocks-lexer
//! display (`monitoring/audit_projection.py`), with the same rules.
//!
//! It fails closed: `None` (the display's "Statement hidden") for text longer
//! than [`MAX_AUDIT_TEXT_BYTES`], text that does not parse as exactly one
//! statement, a statement other than a query, `INSERT`, `UPDATE`, `DELETE`,
//! `GRANT`, `REVOKE` or `EXPLAIN`, one that carries a credential, one that
//! names a stage (`@...`, whose path may name files), and any token this
//! module does not know whose text holds a quote or a digit.

use sqlparser::keywords::Keyword;
use sqlparser::tokenizer::{Token, Tokenizer};

use crate::analyze::analyze_parsed;
use crate::dialect::LakeSpaceDialect;
use crate::parser::LakeSpaceParser;

/// The longest text given a literal-free form, in bytes.
pub const MAX_AUDIT_TEXT_BYTES: usize = 8192;

/// The statement kinds ([`crate::ast::Statement::kind_name`]) shown.
const SHOWN: &[&str] = &[
    "query", "insert", "update", "delete", "grant", "revoke", "explain",
];

/// `sql` with every value replaced by `?`, or `None` when it is not shown.
pub fn literal_free(sql: &str) -> Option<String> {
    if sql.trim().is_empty() || sql.len() > MAX_AUDIT_TEXT_BYTES {
        return None;
    }
    let parsed = LakeSpaceParser::new().parse(sql).ok()?;
    let [statement] = parsed.as_slice() else {
        return None;
    };
    let analysis = analyze_parsed(statement, "", "");
    if analysis.carries_secret || !SHOWN.contains(&analysis.kind.as_str()) {
        return None;
    }
    let grant = matches!(analysis.kind.as_str(), "grant" | "revoke");
    let dialect = LakeSpaceDialect::new();
    let tokens = Tokenizer::new(&dialect, sql).tokenize().ok()?;
    let mut parts: Vec<String> = Vec::with_capacity(tokens.len());
    for (index, token) in tokens.iter().enumerate() {
        let part = match token {
            Token::Whitespace(_) => " ".to_owned(),
            Token::Word(w) if w.quote_style.is_none() => {
                if matches!(w.keyword, Keyword::TRUE | Keyword::FALSE | Keyword::NULL) {
                    "?".to_owned()
                } else {
                    w.value.clone()
                }
            }
            Token::Word(w) => token_text(token, w.quote_style)?,
            Token::Number(..)
            | Token::SingleQuotedString(_)
            | Token::DoubleQuotedString(_)
            | Token::TripleSingleQuotedString(_)
            | Token::TripleDoubleQuotedString(_)
            | Token::DollarQuotedString(_)
            | Token::SingleQuotedByteStringLiteral(_)
            | Token::DoubleQuotedByteStringLiteral(_)
            | Token::TripleSingleQuotedByteStringLiteral(_)
            | Token::TripleDoubleQuotedByteStringLiteral(_)
            | Token::SingleQuotedRawStringLiteral(_)
            | Token::DoubleQuotedRawStringLiteral(_)
            | Token::TripleSingleQuotedRawStringLiteral(_)
            | Token::TripleDoubleQuotedRawStringLiteral(_)
            | Token::NationalStringLiteral(_)
            | Token::QuoteDelimitedStringLiteral(_)
            | Token::NationalQuoteDelimitedStringLiteral(_)
            | Token::EscapedStringLiteral(_)
            | Token::UnicodeStringLiteral(_)
            | Token::HexStringLiteral(_)
            | Token::Placeholder(_) => "?".to_owned(),
            // A stage path may name files; a lone character is not SQL.
            Token::AtSign | Token::Char(_) => return None,
            other => {
                let text = other.to_string();
                if text.contains(['\'', '"', '`', '$'])
                    || text.contains(|c: char| c.is_ascii_digit())
                {
                    return None;
                }
                text
            }
        };
        if grant
            && let Token::Word(w) = token
            && w.quote_style.is_none()
            && matches!(w.keyword, Keyword::TO | Keyword::FROM)
        {
            parts.push(part);
            let prefix = parts.concat();
            // The token after TO/FROM: ROLE, or the grantee itself.
            let role = tokens[index + 1..]
                .iter()
                .find(|t| !matches!(t, Token::Whitespace(_)))
                .is_some_and(|t| matches!(t, Token::Word(n) if n.keyword == Keyword::ROLE));
            return Some(format!(
                "{} {}?;",
                prefix.trim(),
                if role { "ROLE " } else { "" }
            ));
        }
        parts.push(part);
    }
    if grant {
        return None;
    }
    let text = parts.concat();
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_owned())
}

/// A quoted identifier as written: its quotes kept, its name never a value.
fn token_text(token: &Token, quote: Option<char>) -> Option<String> {
    match quote {
        Some('"') | Some('`') => Some(token.to_string()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn values_become_placeholders() {
        assert_eq!(
            literal_free(
                "SELECT id, 'a''b', 1.5e3, TRUE, NULL FROM sales.orders WHERE region = 'eu' AND n > 10"
            )
            .as_deref(),
            Some("SELECT id, ?, ?, ?, ? FROM sales.orders WHERE region = ? AND n > ?")
        );
        assert_eq!(
            literal_free("INSERT INTO t (a, b) VALUES (1, $$x$$)").as_deref(),
            Some("INSERT INTO t (a, b) VALUES (?, ?)")
        );
        assert_eq!(
            literal_free("UPDATE t SET a = 2 WHERE b = 'x'").as_deref(),
            Some("UPDATE t SET a = ? WHERE b = ?")
        );
    }

    #[test]
    fn quoted_names_stay_and_comments_go() {
        assert_eq!(
            literal_free("SELECT \"Order Id\" /* 'secret' */ FROM t -- 42\n").as_deref(),
            Some("SELECT \"Order Id\"   FROM t")
        );
    }

    #[test]
    fn a_grantee_is_hidden() {
        assert_eq!(
            literal_free("GRANT SELECT ON TABLE sales.orders TO ROLE analyst").as_deref(),
            Some("GRANT SELECT ON TABLE sales.orders TO ROLE ?;")
        );
        assert_eq!(
            literal_free("REVOKE ROLE analyst FROM USER alice").as_deref(),
            Some("REVOKE ROLE analyst FROM ?;")
        );
    }

    #[test]
    fn anything_else_is_hidden() {
        for sql in [
            "",
            "   ",
            "SELECT 1; SELECT 2",
            "SELECT FROM WHERE",
            "CREATE USER u PASSWORD = 'p'",
            "ALTER USER u SET PASSWORD = 'p'",
            "CREATE TABLE t (a INT)",
            "SELECT $1 FROM @stage/files/2026.csv",
            "COPY INTO t FROM @s",
            "USE ROLE analyst",
        ] {
            assert_eq!(literal_free(sql), None, "{sql}");
        }
        let long = format!("SELECT {} FROM t", "a, ".repeat(3000) + "a");
        assert_eq!(literal_free(&long), None);
    }

    #[test]
    fn no_value_survives() {
        let sql = "SELECT a FROM t WHERE b IN ('x', 'y') AND c = 7 AND d <> 'z' OR e = -1.25";
        let text = literal_free(sql).unwrap();
        for value in ["'x'", "'y'", "7", "'z'", "1.25"] {
            assert!(!text.contains(value), "{value} in {text}");
        }
    }
}
