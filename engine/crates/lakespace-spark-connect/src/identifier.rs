//! Spark multipart identifiers as LakeSpace names.
//!
//! Spark writes a name as parts separated by `.`; a part in backticks may
//! hold any character, with a doubled backtick for one. LakeSpace's rules then
//! apply to each part (ADR-002 Q1): an unquoted part folds to lower case
//! and must be a LakeSpace identifier (a letter or `_`, then letters, digits or
//! `_`); a backticked part is a quoted LakeSpace identifier, case-sensitive, in
//! Unicode NFC like every quoted name. A part LakeSpace cannot take unquoted is
//! refused with a hint to backtick it, never rewritten.
//!
//! Spark's `catalog.database.table` is LakeSpace's `database.schema.table`: one
//! part names a table in the session's schema, two a table in a schema of
//! the session's database.

use lakespace_sql::error::{ErrorCode, LakeSpaceError};
use sqlparser::ast::Ident;

/// The most parts a LakeSpace object name has.
pub const MAX_PARTS: usize = 3;

/// The longest identifier text LakeSpace reads, in bytes.
pub const MAX_LEN: usize = 1024;

fn invalid(name: &str, why: impl std::fmt::Display) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::SyntaxError,
        format!("{} is not a valid name: {why}", shown(name)),
    )
}

/// A name as an error shows it: at most 64 characters.
pub(crate) fn shown(name: &str) -> String {
    let mut chars = name.chars();
    let head: String = chars.by_ref().take(64).collect();
    if chars.next().is_some() {
        format!("`{head}...`")
    } else {
        format!("`{head}`")
    }
}

/// The parts of a Spark multipart identifier, as LakeSpace identifiers.
pub fn parts(name: &str) -> Result<Vec<Ident>, LakeSpaceError> {
    if name.len() > MAX_LEN {
        return Err(invalid(name, format!("it is longer than {MAX_LEN} bytes")));
    }
    let mut out = Vec::new();
    let mut chars = name.chars().peekable();
    loop {
        let part = match chars.peek() {
            Some('`') => {
                chars.next();
                let mut text = String::new();
                loop {
                    match chars.next() {
                        Some('`') if chars.peek() == Some(&'`') => {
                            chars.next();
                            text.push('`');
                        }
                        Some('`') => break,
                        Some(c) => text.push(c),
                        None => return Err(invalid(name, "a backtick is not closed")),
                    }
                }
                if text.is_empty() {
                    return Err(invalid(name, "a part is empty"));
                }
                quoted(&text)
            }
            _ => {
                let mut text = String::new();
                while let Some(&c) = chars.peek() {
                    if c == '.' {
                        break;
                    }
                    text.push(c);
                    chars.next();
                }
                unquoted(name, &text)?
            }
        };
        out.push(part);
        match chars.next() {
            None => break,
            Some('.') => {}
            Some(_) => {
                return Err(invalid(
                    name,
                    "a backticked part must be followed by `.` or the end",
                ));
            }
        }
    }
    Ok(out)
}

/// An object name: one to [`MAX_PARTS`] parts.
pub fn object_name(name: &str) -> Result<Vec<Ident>, LakeSpaceError> {
    let parts = parts(name)?;
    if parts.len() > MAX_PARTS {
        return Err(invalid(
            name,
            "a LakeSpace object name has at most three parts: database.schema.table",
        ));
    }
    Ok(parts)
}

/// One column name: exactly one part.
pub fn column_name(name: &str) -> Result<Ident, LakeSpaceError> {
    let mut parts = parts(name)?;
    match parts.len() {
        1 => Ok(parts.remove(0)),
        _ => Err(LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            format!(
                "column {} has {} parts; Spark Connect on LakeSpace reads a column by its name alone",
                shown(name),
                parts.len()
            ),
        )
        .with_hint("refer to the column without a qualifier, or backtick a name that holds a dot")),
    }
}

fn unquoted(name: &str, text: &str) -> Result<Ident, LakeSpaceError> {
    let mut chars = text.chars();
    let valid = match chars.next() {
        None => return Err(invalid(name, "a part is empty")),
        Some(c) => {
            (c.is_ascii_alphabetic() || c == '_')
                && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
        }
    };
    if !valid {
        return Err(invalid(
            name,
            format!("{} is not a LakeSpace identifier", shown(text)),
        )
        .with_hint("write a part that holds other characters in backticks"));
    }
    Ok(Ident::new(text.to_ascii_lowercase()))
}

fn quoted(text: &str) -> Ident {
    let nfc = icu_normalizer::ComposingNormalizerBorrowed::new_nfc();
    Ident::with_quote('"', nfc.normalize(text).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(name: &str) -> Vec<(String, bool)> {
        parts(name)
            .unwrap()
            .into_iter()
            .map(|i| (i.value, i.quote_style.is_some()))
            .collect()
    }

    fn refused(name: &str) -> LakeSpaceError {
        parts(name).unwrap_err()
    }

    /// SP-003: one, two and three parts; unquoted parts fold, backticked
    /// ones keep their case and may hold dots and backticks.
    #[test]
    fn spark_parts_become_lakespace_identifiers() {
        assert_eq!(names("Orders"), [("orders".into(), false)]);
        assert_eq!(
            names("gold.Orders"),
            [("gold".into(), false), ("orders".into(), false)]
        );
        assert_eq!(
            names("prod.`Gold`.`a.b`"),
            [
                ("prod".into(), false),
                ("Gold".into(), true),
                ("a.b".into(), true)
            ]
        );
        assert_eq!(names("`x``y`"), [("x`y".into(), true)]);
        assert_eq!(names("_t1"), [("_t1".into(), false)]);
    }

    /// Quoted names are compared in NFC, like LakeSpace's quoted identifiers.
    #[test]
    fn backticked_names_are_nfc() {
        let decomposed = "`cafe\u{301}`";
        assert_eq!(names(decomposed), [("caf\u{e9}".into(), true)]);
    }

    #[test]
    fn invalid_names_are_refused_never_guessed() {
        for name in [
            "", ".", "a.", ".a", "a..b", "``", "`a", "`a`b", "a b", "a-b", "1a", "a$b", "naïve",
            "a.`b`c",
        ] {
            let e = refused(name);
            assert_eq!(e.code, ErrorCode::SyntaxError, "{name}: {e:?}");
        }
        assert!(refused("a-b").hint.unwrap().contains("backticks"));
        let long = "a".repeat(MAX_LEN + 1);
        assert!(refused(&long).message.contains("longer than"));
        // The message never repeats more than 64 characters of the input.
        assert!(refused(&format!("{long}$")).message.len() < 200);
    }

    #[test]
    fn object_names_have_at_most_three_parts() {
        assert_eq!(object_name("a.b.c").unwrap().len(), 3);
        let e = object_name("a.b.c.d").unwrap_err();
        assert_eq!(e.code, ErrorCode::SyntaxError);
        assert!(e.message.contains("at most three parts"), "{}", e.message);
    }

    #[test]
    fn a_column_is_one_part() {
        assert_eq!(column_name("V").unwrap().value, "v");
        assert_eq!(column_name("`a.b`").unwrap().value, "a.b");
        let e = column_name("t.v").unwrap_err();
        assert_eq!(e.code, ErrorCode::FeatureUnsupported);
    }
}
