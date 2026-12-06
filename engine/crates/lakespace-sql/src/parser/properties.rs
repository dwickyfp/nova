//! `KEY = value` properties (README "Common value forms") and the property
//! table of each object kind. An unknown key is `LAKESPACE_INVALID_PROPERTY`, a
//! repeated key `LAKESPACE_PROPERTY_CONFLICT`, and a value of the wrong form
//! `LAKESPACE_INVALID_PROPERTY` or a syntax error with a hint.

use sqlparser::ast::{Ident, ObjectName, ObjectNamePart};
use sqlparser::parser::Parser;
use sqlparser::tokenizer::{Token, TokenWithSpan};

use super::util::*;
use crate::ast::{Duration, DurationUnit, ObjectKind, Property, PropertyValue};
use crate::error::{ErrorCode, LakeSpaceError, Result};

/// The form a property value must have.
#[derive(Debug, Clone, Copy)]
pub(crate) enum ValueKind {
    Str,
    Bool,
    Int,
    Duration,
    /// One of the listed bare keywords.
    Enum(&'static [&'static str]),
    /// A duration or one of the listed keywords (`TARGET_LAG = DOWNSTREAM`).
    DurationOr(&'static [&'static str]),
    Name,
    /// `( list(name) )`.
    NameList,
    /// `( list(string) )`.
    StrList,
    /// `EVERY duration` or `CRON 'expr' [TIMEZONE 'zone']`.
    Schedule,
    /// `(TYPE = ... property*)` (pipelines.md §1).
    Format,
    /// `( property+ )` with free keys (model `OPTIONS`).
    Nested,
}

pub(crate) type Table = &'static [(&'static str, ValueKind)];

const COMMENT: (&str, ValueKind) = ("COMMENT", ValueKind::Str);
const RETENTION: (&str, ValueKind) = ("RETENTION", ValueKind::Duration);

pub(crate) const SESSION_PARAMETERS: Table = &[
    ("TIMEZONE", ValueKind::Str),
    ("QUERY_TAG", ValueKind::Str),
    ("STATEMENT_TIMEOUT", ValueKind::Duration),
    ("DATE_OUTPUT_FORMAT", ValueKind::Str),
    ("TIMESTAMP_OUTPUT_FORMAT", ValueKind::Str),
    (
        "BINARY_OUTPUT_FORMAT",
        ValueKind::Enum(&["HEX", "BASE64", "UTF8"]),
    ),
];

pub(crate) const USER_PROPERTIES: Table = &[
    ("DEFAULT_ROLE", ValueKind::Name),
    ("MUST_CHANGE_PASSWORD", ValueKind::Bool),
    ("DISABLED", ValueKind::Bool),
    COMMENT,
    ("TIMEZONE", ValueKind::Str),
    ("QUERY_TAG", ValueKind::Str),
    ("STATEMENT_TIMEOUT", ValueKind::Duration),
    ("DATE_OUTPUT_FORMAT", ValueKind::Str),
    ("TIMESTAMP_OUTPUT_FORMAT", ValueKind::Str),
    (
        "BINARY_OUTPUT_FORMAT",
        ValueKind::Enum(&["HEX", "BASE64", "UTF8"]),
    ),
];

pub(crate) const FORMAT_PROPERTIES: Table = &[
    (
        "TYPE",
        ValueKind::Enum(&["PARQUET", "CSV", "JSON", "AVRO", "ORC"]),
    ),
    ("HEADER", ValueKind::Bool),
    ("DELIMITER", ValueKind::Str),
    ("QUOTE", ValueKind::Str),
    ("NULL_IF", ValueKind::StrList),
    ("SKIP_ROWS", ValueKind::Int),
    ("ENCODING", ValueKind::Str),
    ("STRIP_OUTER_ARRAY", ValueKind::Bool),
];

pub(crate) const COPY_PROPERTIES: Table = &[
    ("PATTERN", ValueKind::Str),
    ("FORMAT", ValueKind::Format),
    (
        "ON_ERROR",
        ValueKind::Enum(&["ABORT", "SKIP_FILE", "CONTINUE"]),
    ),
    ("MATCH_BY_NAME", ValueKind::Bool),
    ("FORCE", ValueKind::Bool),
    ("MAX_FILE_SIZE", ValueKind::Int),
];

pub(crate) const OPTIMIZE_OPTIONS: Table = &[
    ("STRATEGY", ValueKind::Enum(&["BINPACK", "SORT"])),
    ("TARGET_FILE_SIZE", ValueKind::Int),
];

/// The property table of an object kind.
pub(crate) fn table_for(kind: ObjectKind) -> Table {
    match kind {
        ObjectKind::Database | ObjectKind::Schema | ObjectKind::Table => &[COMMENT, RETENTION],
        ObjectKind::View | ObjectKind::SecureView | ObjectKind::Role | ObjectKind::SemanticView => {
            &[COMMENT]
        }
        ObjectKind::RowAccessPolicy | ObjectKind::MaskingPolicy | ObjectKind::Function => {
            &[COMMENT]
        }
        ObjectKind::DynamicTable => &[
            ("TARGET_LAG", ValueKind::DurationOr(&["DOWNSTREAM"])),
            (
                "REFRESH_MODE",
                ValueKind::Enum(&["AUTO", "FULL", "INCREMENTAL"]),
            ),
            ("INITIALIZE", ValueKind::Enum(&["ON_CREATE", "ON_SCHEDULE"])),
            RETENTION,
            COMMENT,
        ],
        ObjectKind::Stream => &[
            ("MODE", ValueKind::Enum(&["ALL", "APPEND_ONLY"])),
            ("INITIAL_ROWS", ValueKind::Bool),
            COMMENT,
        ],
        ObjectKind::Task => &[
            ("SCHEDULE", ValueKind::Schedule),
            ("OVERLAP", ValueKind::Enum(&["SKIP", "QUEUE", "ALLOW"])),
            ("FINALIZER_OF", ValueKind::Name),
            ("LANGUAGE", ValueKind::Enum(&["SQL", "PYTHON"])),
            ("RUNTIME_VERSION", ValueKind::Str),
            ("PACKAGES", ValueKind::StrList),
            ("RETRIES", ValueKind::Int),
            ("TIMEOUT", ValueKind::Duration),
            ("RUN_AS_USER", ValueKind::Name),
            COMMENT,
        ],
        ObjectKind::Stage => &[
            ("CONNECTION", ValueKind::Name),
            ("PATH", ValueKind::Str),
            ("FORMAT", ValueKind::Format),
            COMMENT,
        ],
        ObjectKind::Pipe => &[
            ("AUTO_INGEST", ValueKind::Bool),
            ("RUN_AS_USER", ValueKind::Name),
            COMMENT,
        ],
        ObjectKind::Connection => &[
            (
                "TYPE",
                ValueKind::Enum(&["POSTGRES", "STARROCKS", "SNOWFLAKE", "S3", "GCS", "AZURE"]),
            ),
            ("ENDPOINT", ValueKind::Str),
            ("SECRET", ValueKind::Str),
            COMMENT,
        ],
        ObjectKind::User => USER_PROPERTIES,
        ObjectKind::Model => &[
            (
                "TYPE",
                ValueKind::Enum(&[
                    "FORECAST",
                    "CLASSIFICATION",
                    "REGRESSION",
                    "ANOMALY",
                    "CLUSTERING",
                ]),
            ),
            ("TARGET", ValueKind::Name),
            ("TIMESTAMP_COLUMN", ValueKind::Name),
            ("SERIES", ValueKind::NameList),
            ("OPTIONS", ValueKind::Nested),
            COMMENT,
        ],
        ObjectKind::Tag => &[("ALLOWED_VALUES", ValueKind::StrList), COMMENT],
    }
}

/// Keys that are spelled differently in LakeSpace, with the canonical key.
fn key_synonym(key: &str) -> Option<&'static str> {
    Some(match key {
        "FILE_FORMAT" => "FORMAT",
        "DATA_RETENTION_TIME_IN_DAYS" | "RETENTION_TIME" => "RETENTION",
        "TIME_ZONE" => "TIMEZONE",
        "STATEMENT_TIMEOUT_IN_SECONDS" => "STATEMENT_TIMEOUT",
        _ => return None,
    })
}

/// Whether a string literal holds exactly `<n> <unit>`; only then is it
/// echoed back in a hint.
fn string_is_duration(s: &str) -> bool {
    let words: Vec<&str> = s.split_whitespace().collect();
    matches!(words.as_slice(), [n, unit] if n.parse::<u64>().is_ok() && duration_unit(&unit.to_ascii_uppercase()).is_some())
}

/// The duration of a folded `lakespace$duration$-1$HOUR` word.
pub(crate) fn folded_duration(word: &str) -> Option<Duration> {
    let rest = word.strip_prefix(super::DURATION_PREFIX)?;
    let (amount, unit) = rest.split_once('$')?;
    let (negative, amount) = match amount.strip_prefix('-') {
        Some(a) => (true, a),
        None => (false, amount),
    };
    Some(Duration {
        negative,
        amount: amount.parse().ok()?,
        unit: duration_unit(unit)?,
    })
}

/// Seconds in one `word` (`HOUR`, `DAYS`, ...).
pub(crate) fn duration_seconds(word: &str) -> Option<i64> {
    Some(match duration_unit(word)? {
        DurationUnit::Second => 1,
        DurationUnit::Minute => 60,
        DurationUnit::Hour => 3_600,
        DurationUnit::Day => 86_400,
    })
}

fn duration_unit(word: &str) -> Option<DurationUnit> {
    Some(match word {
        "SECOND" | "SECONDS" => DurationUnit::Second,
        "MINUTE" | "MINUTES" => DurationUnit::Minute,
        "HOUR" | "HOURS" => DurationUnit::Hour,
        "DAY" | "DAYS" => DurationUnit::Day,
        _ => return None,
    })
}

/// Whether the parser is at the start of a duration (`5 MINUTES`, `-1 HOUR`).
pub(crate) fn at_duration(parser: &Parser) -> bool {
    let (num, unit) = if parser.peek_token_ref().token == Token::Minus {
        (1, 2)
    } else {
        (0, 1)
    };
    matches!(parser.peek_nth_token_ref(num).token, Token::Number(..))
        && word_upper(parser.peek_nth_token_ref(unit)).is_some_and(|w| duration_unit(&w).is_some())
}

pub(crate) fn parse_duration(parser: &mut Parser) -> Result<Duration> {
    // `OFFSET => -1 HOUR` was folded into one word by the parser.
    if let Token::Word(w) = &parser.peek_token_ref().token
        && w.quote_style.is_none()
        && let Some(d) = folded_duration(&w.value)
    {
        parser.next_token();
        return Ok(d);
    }
    let negative = parser.consume_token(&Token::Minus);
    let num = parser.next_token();
    let amount = match &num.token {
        Token::Number(n, false) => n
            .parse::<u64>()
            .map_err(|_| syntax_at(&num, "a duration is a whole number and a unit"))?,
        Token::SingleQuotedString(_) => {
            return Err(syntax_at(&num, "a duration is not a string")
                .with_hint("write it without quotes, for example 5 MINUTES"));
        }
        _ => {
            return Err(syntax_at(
                &num,
                format!(
                    "expected a duration such as 5 MINUTES, found {}",
                    describe(&num)
                ),
            ));
        }
    };
    let unit_tok = parser.next_token();
    let unit = word_upper(&unit_tok)
        .and_then(|w| duration_unit(&w))
        .ok_or_else(|| {
            syntax_at(&unit_tok, "expected a duration unit")
                .with_hint("use SECOND(S), MINUTE(S), HOUR(S) or DAY(S)")
        })?;
    Ok(Duration {
        negative,
        amount,
        unit,
    })
}

fn is_property_start(parser: &Parser) -> bool {
    matches!(&parser.peek_token_ref().token, Token::Word(w) if w.quote_style.is_none())
        && parser.peek_nth_token_ref(1).token == Token::Eq
}

/// Parses one value in its generic form.
fn parse_value(parser: &mut Parser) -> Result<PropertyValue> {
    if at_duration(parser) {
        return Ok(PropertyValue::Duration(parse_duration(parser)?));
    }
    let tok = parser.peek_token();
    match &tok.token {
        Token::SingleQuotedString(s) => {
            parser.next_token();
            Ok(PropertyValue::String(s.clone()))
        }
        Token::Number(n, _) => {
            parser.next_token();
            Ok(PropertyValue::Number(n.clone()))
        }
        Token::Minus => {
            parser.next_token();
            let n = parser.next_token();
            match &n.token {
                Token::Number(v, _) => Ok(PropertyValue::Number(format!("-{v}"))),
                _ => Err(syntax_at(&n, "expected a number")),
            }
        }
        Token::LParen => {
            parser.next_token();
            if is_property_start(parser) {
                let mut nested = Vec::new();
                while is_property_start(parser) {
                    nested.push(parse_generic_property(parser)?);
                }
                expect_token(parser, Token::RParen)?;
                Ok(PropertyValue::Nested(nested))
            } else {
                let mut items = vec![parse_value(parser)?];
                while parser.consume_token(&Token::Comma) {
                    items.push(parse_value(parser)?);
                }
                expect_token(parser, Token::RParen)?;
                Ok(PropertyValue::List(items))
            }
        }
        Token::Word(_) => match word_upper(&tok).as_deref() {
            Some("TRUE") => {
                parser.next_token();
                Ok(PropertyValue::Boolean(true))
            }
            Some("FALSE") => {
                parser.next_token();
                Ok(PropertyValue::Boolean(false))
            }
            Some("NULL") => {
                parser.next_token();
                Ok(PropertyValue::Null)
            }
            Some("EVERY") => {
                parser.next_token();
                Ok(PropertyValue::Every(parse_duration(parser)?))
            }
            Some("CRON") => {
                parser.next_token();
                let expression = parse_string(parser)?;
                let timezone = if eat(parser, "TIMEZONE") {
                    Some(parse_string(parser)?)
                } else {
                    None
                };
                Ok(PropertyValue::Cron {
                    expression,
                    timezone,
                })
            }
            _ => {
                // Enum keywords keep their upper-case spelling; object names fold.
                Ok(PropertyValue::Name(parse_value_name(parser)?))
            }
        },
        _ => Err(syntax_at(
            &tok,
            format!("expected a property value, found {}", describe(&tok)),
        )),
    }
}

/// An object name or enum keyword as a property value. Unlike a plain
/// object name it may be a reserved word (`MODE = ALL`).
fn parse_value_name(parser: &mut Parser) -> Result<ObjectName> {
    let mut parts = Vec::new();
    loop {
        let tok = parser.next_token();
        match &tok.token {
            Token::Word(w) => parts.push(ObjectNamePart::Identifier(fold(Ident {
                value: w.value.clone(),
                quote_style: w.quote_style,
                span: tok.span,
            }))),
            _ => {
                return Err(syntax_at(
                    &tok,
                    format!("expected a name, found {}", describe(&tok)),
                ));
            }
        }
        if parser.peek_token_ref().token == Token::Period {
            parser.next_token();
        } else {
            break;
        }
    }
    Ok(ObjectName(parts))
}

fn parse_generic_property(parser: &mut Parser) -> Result<Property> {
    let key_tok = parser.next_token();
    let key =
        word_upper(&key_tok).ok_or_else(|| syntax_at(&key_tok, "expected a property name"))?;
    expect_token(parser, Token::Eq)?;
    Ok(Property {
        key,
        value: parse_value(parser)?,
    })
}

fn enum_word(value: &PropertyValue) -> Option<String> {
    match value {
        PropertyValue::Name(n) if n.0.len() == 1 => match &n.0[0] {
            ObjectNamePart::Identifier(i) if i.quote_style.is_none() => {
                Some(i.value.to_ascii_uppercase())
            }
            _ => None,
        },
        _ => None,
    }
}

fn kind_text(kind: ValueKind) -> String {
    match kind {
        ValueKind::Str => "a string".into(),
        ValueKind::Bool => "TRUE or FALSE".into(),
        ValueKind::Int => "a whole number".into(),
        ValueKind::Duration => "a duration such as 7 DAYS".into(),
        ValueKind::Enum(words) => format!("one of {}", words.join(", ")),
        ValueKind::DurationOr(words) => format!("a duration or {}", words.join(", ")),
        ValueKind::Name => "a name".into(),
        ValueKind::NameList => "a list of names in parentheses".into(),
        ValueKind::StrList => "a list of strings in parentheses".into(),
        ValueKind::Schedule => "EVERY <duration> or CRON '<expression>'".into(),
        ValueKind::Format => "(TYPE = ... )".into(),
        ValueKind::Nested => "properties in parentheses".into(),
    }
}

/// Checks a value against its kind and normalizes enum keywords to upper case.
fn check_value(
    key: &str,
    kind: ValueKind,
    value: PropertyValue,
    at: &TokenWithSpan,
) -> Result<PropertyValue> {
    let wrong = || {
        LakeSpaceError::new(
            ErrorCode::InvalidProperty,
            format!("{} takes {}", key.to_lowercase(), kind_text(kind)),
        )
        .at(location(at))
    };
    let string_duration = |v: &PropertyValue| {
        if let PropertyValue::String(s) = v
            && string_is_duration(s)
        {
            return Some(
                LakeSpaceError::new(
                    ErrorCode::SyntaxError,
                    format!("{} is a duration, not a string", key.to_lowercase()),
                )
                .with_hint(format!("write it without quotes: {}", s.to_uppercase()))
                .at(location(at)),
            );
        }
        None
    };
    Ok(match kind {
        ValueKind::Str => match value {
            PropertyValue::String(_) => value,
            _ => return Err(wrong()),
        },
        ValueKind::Bool => match value {
            PropertyValue::Boolean(_) => value,
            _ => return Err(wrong()),
        },
        ValueKind::Int => match &value {
            PropertyValue::Number(n) if n.parse::<u64>().is_ok() => value,
            _ => return Err(wrong()),
        },
        ValueKind::Duration => match value {
            PropertyValue::Duration(d) if !d.negative => value,
            ref v => return Err(string_duration(v).unwrap_or_else(wrong)),
        },
        ValueKind::DurationOr(words) => match &value {
            PropertyValue::Duration(d) if !d.negative => value,
            v => match enum_word(v) {
                Some(w) if words.contains(&w.as_str()) => {
                    PropertyValue::Name(ObjectName::from(vec![Ident::new(w)]))
                }
                _ => return Err(string_duration(v).unwrap_or_else(wrong)),
            },
        },
        ValueKind::Enum(words) => match enum_word(&value) {
            Some(w) if words.contains(&w.as_str()) => {
                PropertyValue::Name(ObjectName::from(vec![Ident::new(w)]))
            }
            _ => return Err(wrong()),
        },
        ValueKind::Name => match value {
            PropertyValue::Name(_) => value,
            PropertyValue::String(_) => {
                return Err(LakeSpaceError::new(
                    ErrorCode::SyntaxError,
                    "an object name is an identifier, not a string",
                )
                .with_hint("write the name without quotes")
                .at(location(at)));
            }
            _ => return Err(wrong()),
        },
        ValueKind::NameList => match &value {
            PropertyValue::List(items)
                if items.iter().all(|i| matches!(i, PropertyValue::Name(_))) =>
            {
                value
            }
            _ => return Err(wrong()),
        },
        ValueKind::StrList => match &value {
            PropertyValue::List(items)
                if items.iter().all(|i| matches!(i, PropertyValue::String(_))) =>
            {
                value
            }
            _ => return Err(wrong()),
        },
        ValueKind::Schedule => match value {
            PropertyValue::Every(_) | PropertyValue::Cron { .. } => value,
            PropertyValue::String(ref s) => {
                return Err(LakeSpaceError::new(
                    ErrorCode::SyntaxError,
                    "a schedule is not a string",
                )
                .with_hint(if string_is_duration(s) {
                    format!("write SCHEDULE = EVERY {}", s.to_uppercase())
                } else {
                    "write SCHEDULE = EVERY <n> <unit> or CRON '<expression>' TIMEZONE '<zone>'"
                        .to_owned()
                })
                .at(location(at)));
            }
            _ => return Err(wrong()),
        },
        ValueKind::Format => match value {
            PropertyValue::Nested(props) => {
                let props = check_list(props, FORMAT_PROPERTIES, at)?;
                if !props.iter().any(|p| p.key == "TYPE") {
                    return Err(LakeSpaceError::new(
                        ErrorCode::InvalidProperty,
                        "a format needs TYPE",
                    )
                    .with_hint("write FORMAT = (TYPE = CSV ...)")
                    .at(location(at)));
                }
                PropertyValue::Nested(props)
            }
            _ => return Err(wrong()),
        },
        ValueKind::Nested => match value {
            PropertyValue::Nested(_) => value,
            _ => return Err(wrong()),
        },
    })
}

fn check_list(props: Vec<Property>, table: Table, at: &TokenWithSpan) -> Result<Vec<Property>> {
    let mut out: Vec<Property> = Vec::new();
    for p in props {
        let kind = table
            .iter()
            .find(|(k, _)| *k == p.key)
            .map(|(_, v)| *v)
            .ok_or_else(|| {
                LakeSpaceError::new(
                    ErrorCode::InvalidProperty,
                    format!("unknown property {}", p.key.to_lowercase()),
                )
                .at(location(at))
            })?;
        if out.iter().any(|o| o.key == p.key) {
            return Err(LakeSpaceError::new(
                ErrorCode::PropertyConflict,
                format!("property {} is given twice", p.key.to_lowercase()),
            )
            .at(location(at)));
        }
        let value = check_value(&p.key, kind, p.value, at)?;
        out.push(Property { key: p.key, value });
    }
    Ok(out)
}

/// Parses `KEY = value` properties while they continue, checking each
/// against `table`.
pub(crate) fn parse_properties(parser: &mut Parser, table: Table) -> Result<Vec<Property>> {
    let mut out: Vec<Property> = Vec::new();
    while is_property_start(parser) {
        let key_tok = parser.peek_token();
        let key = word_upper(&key_tok).unwrap_or_default();
        if key == "TAGS" {
            return Err(crate::parser::reserved("gov.tag", &key_tok));
        }
        if key == "PASSWORD" {
            return Err(syntax_at(&key_tok, "a password is never written in SQL")
                .with_hint("use ALTER USER name RESET PASSWORD"));
        }
        if key == "OWNER" {
            return Err(LakeSpaceError::new(
                ErrorCode::InvalidProperty,
                "there is no owner property",
            )
            .with_hint("use GRANT OWNERSHIP ON ... TO ROLE ...")
            .at(location(&key_tok)));
        }
        if let Some(canonical) = key_synonym(&key) {
            return Err(LakeSpaceError::new(
                ErrorCode::SynonymNotAllowed,
                format!("{} is not a LakeSpace property", key.to_lowercase()),
            )
            .with_hint(format!("use {canonical} ="))
            .at(location(&key_tok)));
        }
        let Some(kind) = table.iter().find(|(k, _)| *k == key).map(|(_, v)| *v) else {
            return Err(LakeSpaceError::new(
                ErrorCode::InvalidProperty,
                format!("unknown property {}", key.to_lowercase()),
            )
            .at(location(&key_tok)));
        };
        if out.iter().any(|p| p.key == key) {
            return Err(LakeSpaceError::new(
                ErrorCode::PropertyConflict,
                format!("property {} is given twice", key.to_lowercase()),
            )
            .at(location(&key_tok)));
        }
        parser.next_token();
        parser.next_token();
        let value_tok = parser.peek_token();
        let value = if matches!(kind, ValueKind::Nested) {
            parse_value(parser)?
        } else {
            check_value(&key, kind, parse_value(parser)?, &value_tok)?
        };
        out.push(Property { key, value });
    }
    Ok(out)
}

/// Parses `UNSET key [, key ...]`'s key list against `table`.
pub(crate) fn parse_unset_keys(parser: &mut Parser, table: Table) -> Result<Vec<String>> {
    let mut keys: Vec<String> = Vec::new();
    loop {
        let tok = parser.next_token();
        let key = word_upper(&tok).ok_or_else(|| syntax_at(&tok, "expected a property name"))?;
        if key == "TAGS" {
            return Err(crate::parser::reserved("gov.tag", &tok));
        }
        if !table.iter().any(|(k, _)| *k == key) {
            return Err(LakeSpaceError::new(
                ErrorCode::InvalidProperty,
                format!("unknown property {}", key.to_lowercase()),
            )
            .at(location(&tok)));
        }
        if keys.contains(&key) {
            return Err(LakeSpaceError::new(
                ErrorCode::PropertyConflict,
                format!("property {} is given twice", key.to_lowercase()),
            )
            .at(location(&tok)));
        }
        keys.push(key);
        if !parser.consume_token(&Token::Comma) {
            break;
        }
    }
    Ok(keys)
}

/// Rejects a required property that is missing.
pub(crate) fn require(props: &[Property], keys: &[&str], at: &TokenWithSpan) -> Result<()> {
    for key in keys {
        if !props.iter().any(|p| p.key == *key) {
            return Err(LakeSpaceError::new(
                ErrorCode::InvalidProperty,
                format!("property {} is required", key.to_lowercase()),
            )
            .at(location(at)));
        }
    }
    Ok(())
}
