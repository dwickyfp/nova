//! Nova SQL types (ADR-002 §3): one spelling per type.
//!
//! [`NovaType`] is the canonical type model. [`parse_type`] reads the Nova
//! type grammar from a token stream (used for column definitions, policy
//! arguments and complex types inside casts), and [`classify_data_type`] maps
//! a type the upstream parser produced to a [`NovaType`] or rejects it with
//! `LAKESPACE_SYNONYM_NOT_ALLOWED` and the canonical spelling.

use std::fmt;

use sqlparser::ast::{
    ArrayElemTypeDef, CharacterLength, DataType, ExactNumberInfo, Ident, ObjectNamePart,
    TimezoneInfo,
};
use sqlparser::parser::Parser;
use sqlparser::tokenizer::{Token, TokenWithSpan};

use crate::error::{ErrorCode, NovaError, Result};
use crate::parser::util::{location, word_upper};

/// A Nova type.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum NovaType {
    Boolean,
    SmallInt,
    Int,
    BigInt,
    Decimal {
        precision: u8,
        scale: u8,
    },
    Real,
    Double,
    /// `VARCHAR` or `VARCHAR(n)`.
    Varchar(Option<u64>),
    Binary,
    Date,
    Time,
    /// `TIMESTAMP` (µs) or `TIMESTAMP(9)` (ns): wall-clock, no time zone.
    Timestamp {
        nanos: bool,
    },
    /// `TIMESTAMPTZ` (µs) or `TIMESTAMPTZ(9)` (ns): an instant in UTC.
    TimestampTz {
        nanos: bool,
    },
    Uuid,
    Variant,
    Array(Box<NovaType>),
    Map(Box<NovaType>, Box<NovaType>),
    Struct(Vec<StructField>),
    /// Phase 3; parsed so it can be rejected with a feature ID.
    Geometry,
    /// Phase 3; parsed so it can be rejected with a feature ID.
    Geography,
}

/// One named field of a `STRUCT`.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct StructField {
    pub name: Ident,
    pub data_type: NovaType,
}

impl NovaType {
    /// Feature ID of a type that belongs to a later phase.
    pub fn later_phase_feature(&self) -> Option<&'static str> {
        match self {
            NovaType::Geometry | NovaType::Geography => Some("type.geo"),
            NovaType::Array(t) => t.later_phase_feature(),
            NovaType::Map(k, v) => k.later_phase_feature().or_else(|| v.later_phase_feature()),
            NovaType::Struct(fields) => fields
                .iter()
                .find_map(|f| f.data_type.later_phase_feature()),
            _ => None,
        }
    }
}

impl fmt::Display for NovaType {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            NovaType::Boolean => f.write_str("BOOLEAN"),
            NovaType::SmallInt => f.write_str("SMALLINT"),
            NovaType::Int => f.write_str("INT"),
            NovaType::BigInt => f.write_str("BIGINT"),
            NovaType::Decimal { precision, scale } => write!(f, "DECIMAL({precision},{scale})"),
            NovaType::Real => f.write_str("REAL"),
            NovaType::Double => f.write_str("DOUBLE"),
            NovaType::Varchar(None) => f.write_str("VARCHAR"),
            NovaType::Varchar(Some(n)) => write!(f, "VARCHAR({n})"),
            NovaType::Binary => f.write_str("BINARY"),
            NovaType::Date => f.write_str("DATE"),
            NovaType::Time => f.write_str("TIME"),
            NovaType::Timestamp { nanos: false } => f.write_str("TIMESTAMP"),
            NovaType::Timestamp { nanos: true } => f.write_str("TIMESTAMP(9)"),
            NovaType::TimestampTz { nanos: false } => f.write_str("TIMESTAMPTZ"),
            NovaType::TimestampTz { nanos: true } => f.write_str("TIMESTAMPTZ(9)"),
            NovaType::Uuid => f.write_str("UUID"),
            NovaType::Variant => f.write_str("VARIANT"),
            NovaType::Array(t) => write!(f, "ARRAY({t})"),
            NovaType::Map(k, v) => write!(f, "MAP({k}, {v})"),
            NovaType::Struct(fields) => {
                f.write_str("STRUCT(")?;
                for (i, field) in fields.iter().enumerate() {
                    if i > 0 {
                        f.write_str(", ")?;
                    }
                    write!(f, "{} {}", field.name, field.data_type)?;
                }
                f.write_str(")")
            }
            NovaType::Geometry => f.write_str("GEOMETRY"),
            NovaType::Geography => f.write_str("GEOGRAPHY"),
        }
    }
}

/// The canonical spelling for a rejected type word, or `None` when the word
/// is not a known synonym. Matches ADR-002 §3 "Rejected type spellings".
pub fn type_synonym_hint(word: &str) -> Option<&'static str> {
    Some(match word {
        "INTEGER" | "INT4" | "INT32" | "MEDIUMINT" => "INT",
        "INT8" | "INT64" | "LONG" => "BIGINT",
        "INT2" | "TINYINT" | "BYTEINT" => "SMALLINT",
        "NUMBER" | "NUMERIC" | "DEC" => "DECIMAL(p,s)",
        "FLOAT" | "FLOAT4" | "FLOAT8" => "REAL or DOUBLE",
        "STRING" | "TEXT" | "CHAR" | "CHARACTER" | "NVARCHAR" => "VARCHAR",
        "VARBINARY" | "BYTES" | "BLOB" => "BINARY",
        "DATETIME" | "TIMESTAMP_NTZ" => "TIMESTAMP",
        "TIMESTAMP_LTZ" => "TIMESTAMPTZ",
        "TIMESTAMP_TZ" => "TIMESTAMPTZ (the per-row offset cannot be stored)",
        "JSON" | "OBJECT" => "VARIANT, or STRUCT(...) / ARRAY(T)",
        "BOOL" => "BOOLEAN",
        _ => return None,
    })
}

fn synonym(word: &str, canonical: &str, at: &TokenWithSpan) -> NovaError {
    NovaError::new(
        ErrorCode::SynonymNotAllowed,
        format!("{} is not a Nova type", word.to_lowercase()),
    )
    .with_hint(format!("use {canonical}"))
    .at(location(at))
}

fn syntax(message: impl Into<String>, at: &TokenWithSpan) -> NovaError {
    NovaError::new(ErrorCode::SyntaxError, message).at(location(at))
}

fn parse_u64(parser: &mut Parser) -> Result<u64> {
    let tok = parser.next_token();
    match &tok.token {
        Token::Number(n, false) => n
            .parse::<u64>()
            .map_err(|_| syntax("expected an integer", &tok)),
        _ => Err(syntax("expected an integer", &tok)),
    }
}

fn expect(parser: &mut Parser, token: Token, what: &str) -> Result<()> {
    let tok = parser.next_token();
    if tok.token == token {
        Ok(())
    } else {
        Err(syntax(format!("expected {what}"), &tok))
    }
}

fn optional_precision(parser: &mut Parser) -> Result<Option<u64>> {
    if parser.peek_token_ref().token == Token::LParen {
        parser.next_token();
        let n = parse_u64(parser)?;
        expect(parser, Token::RParen, ")")?;
        Ok(Some(n))
    } else {
        Ok(None)
    }
}

/// The deepest nesting of `ARRAY`, `MAP` and `STRUCT` the parser accepts.
pub const MAX_TYPE_DEPTH: usize = 32;

/// Parses one Nova type at the parser's position (ADR-002 §3 spellings).
pub fn parse_type(parser: &mut Parser) -> Result<NovaType> {
    parse_type_at(parser, 0)
}

fn parse_type_at(parser: &mut Parser, depth: usize) -> Result<NovaType> {
    let tok = parser.next_token();
    if depth > MAX_TYPE_DEPTH {
        return Err(syntax(
            format!("a type is nested more than {MAX_TYPE_DEPTH} levels deep"),
            &tok,
        ));
    }
    let Some(word) = word_upper(&tok) else {
        return Err(syntax("expected a type", &tok));
    };
    let ty = match word.as_str() {
        "BOOLEAN" => NovaType::Boolean,
        "SMALLINT" => NovaType::SmallInt,
        "INT" => NovaType::Int,
        "BIGINT" => NovaType::BigInt,
        "REAL" => NovaType::Real,
        "DOUBLE" => {
            if word_upper(parser.peek_token_ref()).as_deref() == Some("PRECISION") {
                return Err(synonym("DOUBLE PRECISION", "DOUBLE", &tok));
            }
            NovaType::Double
        }
        "DECIMAL" => {
            if parser.peek_token_ref().token != Token::LParen {
                return Err(NovaError::new(
                    ErrorCode::SyntaxError,
                    "decimal needs a precision and a scale",
                )
                .with_hint("write DECIMAL(p,s), for example DECIMAL(18,2)")
                .at(location(&tok)));
            }
            parser.next_token();
            let p = parse_u64(parser)?;
            if parser.peek_token_ref().token != Token::Comma {
                return Err(NovaError::new(
                    ErrorCode::SyntaxError,
                    "decimal needs a precision and a scale",
                )
                .with_hint(format!("write DECIMAL({p},s)"))
                .at(location(&tok)));
            }
            parser.next_token();
            let s = parse_u64(parser)?;
            expect(parser, Token::RParen, ")")?;
            if !(1..=38).contains(&p) || s > p {
                return Err(NovaError::new(
                    ErrorCode::TypeMismatch,
                    "decimal precision must be 1 to 38 and the scale at most the precision",
                )
                .at(location(&tok)));
            }
            NovaType::Decimal {
                precision: p as u8,
                scale: s as u8,
            }
        }
        "VARCHAR" => NovaType::Varchar(optional_precision(parser)?),
        "BINARY" => {
            if parser.peek_token_ref().token == Token::LParen {
                return Err(
                    syntax("binary has no length", parser.peek_token_ref()).with_hint("use BINARY")
                );
            }
            NovaType::Binary
        }
        "DATE" => NovaType::Date,
        "TIME" => {
            if parser.peek_token_ref().token == Token::LParen {
                return Err(syntax(
                    "time has microsecond precision only",
                    parser.peek_token_ref(),
                )
                .with_hint("use TIME"));
            }
            NovaType::Time
        }
        "TIMESTAMP" | "TIMESTAMPTZ" => {
            let tz = word == "TIMESTAMPTZ";
            let nanos = match optional_precision(parser)? {
                None => false,
                Some(9) => true,
                Some(_) => {
                    return Err(syntax(
                        format!("{} precision is 6 (default) or 9", word.to_lowercase()),
                        &tok,
                    )
                    .with_hint(format!("use {word} or {word}(9)")));
                }
            };
            if !tz && word_upper(parser.peek_token_ref()).as_deref() == Some("WITH") {
                return Err(synonym("TIMESTAMP WITH TIME ZONE", "TIMESTAMPTZ", &tok));
            }
            if tz {
                NovaType::TimestampTz { nanos }
            } else {
                NovaType::Timestamp { nanos }
            }
        }
        "UUID" => NovaType::Uuid,
        "VARIANT" => NovaType::Variant,
        "GEOMETRY" => NovaType::Geometry,
        "GEOGRAPHY" => NovaType::Geography,
        "ARRAY" => {
            if parser.peek_token_ref().token != Token::LParen {
                return Err(NovaError::new(
                    ErrorCode::SynonymNotAllowed,
                    "an array type needs its element type",
                )
                .with_hint("use ARRAY(T), or VARIANT")
                .at(location(&tok)));
            }
            parser.next_token();
            let elem = parse_type_at(parser, depth + 1)?;
            expect(parser, Token::RParen, ")")?;
            NovaType::Array(Box::new(elem))
        }
        "MAP" => {
            expect(parser, Token::LParen, "( after MAP")?;
            let k = parse_type_at(parser, depth + 1)?;
            expect(parser, Token::Comma, ", between the key and value types")?;
            let v = parse_type_at(parser, depth + 1)?;
            expect(parser, Token::RParen, ")")?;
            NovaType::Map(Box::new(k), Box::new(v))
        }
        "STRUCT" => {
            expect(parser, Token::LParen, "( after STRUCT")?;
            let mut fields = Vec::new();
            loop {
                let name = crate::parser::util::parse_ident(parser)?;
                let data_type = parse_type_at(parser, depth + 1)?;
                fields.push(StructField { name, data_type });
                if parser.consume_token(&Token::Comma) {
                    continue;
                }
                expect(parser, Token::RParen, ") or ,")?;
                break;
            }
            NovaType::Struct(fields)
        }
        "CHARACTER" | "CHAR"
            if word_upper(parser.peek_token_ref()).as_deref() == Some("VARYING") =>
        {
            return Err(synonym("CHAR VARYING", "VARCHAR", &tok));
        }
        "INTERVAL" => {
            return Err(
                NovaError::new(ErrorCode::SyntaxError, "interval is not a column type")
                    .with_hint("use a duration in an expression, for example INTERVAL 5 MINUTES")
                    .at(location(&tok)),
            );
        }
        other => {
            if let Some(canonical) = type_synonym_hint(other) {
                return Err(synonym(other, canonical, &tok));
            }
            return Err(syntax(
                format!("unknown type {}", other.to_lowercase()),
                &tok,
            ));
        }
    };
    Ok(ty)
}

/// Maps a type parsed by the upstream parser (casts and typed literals in
/// queries) to a Nova type, or rejects it. Complex types never arrive here:
/// `NovaParser` parses them itself and passes an opaque reference.
pub fn classify_data_type(dt: &DataType, at: Option<crate::Position>) -> Result<NovaType> {
    let syn = |written: &str, canonical: &str| {
        NovaError::new(
            ErrorCode::SynonymNotAllowed,
            format!("{} is not a Nova type", written.to_lowercase()),
        )
        .with_hint(format!("use {canonical}"))
        .at_if_unset(at)
    };
    let unsupported = |written: &str| {
        NovaError::new(
            ErrorCode::SyntaxError,
            format!("{written} is not a Nova type"),
        )
        .at_if_unset(at)
    };
    use DataType as D;
    Ok(match dt {
        D::Boolean => NovaType::Boolean,
        D::Bool => return Err(syn("BOOL", "BOOLEAN")),
        D::SmallInt(None) => NovaType::SmallInt,
        D::Int(None) => NovaType::Int,
        D::BigInt(None) => NovaType::BigInt,
        D::SmallInt(Some(_)) | D::Int(Some(_)) | D::BigInt(Some(_)) => {
            return Err(NovaError::new(
                ErrorCode::SyntaxError,
                "integer types take no display width",
            )
            .with_hint("remove the (n)")
            .at_if_unset(at));
        }
        D::Integer(_) | D::Int4(_) | D::Int32 | D::MediumInt(_) => {
            return Err(syn("INTEGER", "INT"));
        }
        D::Int8(_) | D::Int64 => return Err(syn("INT8", "BIGINT")),
        D::Int2(_) | D::TinyInt(_) => return Err(syn("TINYINT", "SMALLINT")),
        D::Decimal(ExactNumberInfo::PrecisionAndScale(p, s)) => {
            if !(1..=38).contains(p) || *s < 0 || (*s as u64) > *p {
                return Err(NovaError::new(
                    ErrorCode::TypeMismatch,
                    "decimal precision must be 1 to 38 and the scale at most the precision",
                )
                .at_if_unset(at));
            }
            NovaType::Decimal {
                precision: *p as u8,
                scale: *s as u8,
            }
        }
        D::Decimal(_) => {
            return Err(NovaError::new(
                ErrorCode::SyntaxError,
                "decimal needs a precision and a scale",
            )
            .with_hint("write DECIMAL(p,s), for example DECIMAL(18,2)")
            .at_if_unset(at));
        }
        D::Numeric(_) | D::Dec(_) | D::BigNumeric(_) | D::BigDecimal(_) => {
            return Err(syn("NUMERIC", "DECIMAL(p,s)"));
        }
        D::Real => NovaType::Real,
        D::Double(ExactNumberInfo::None) => NovaType::Double,
        D::Double(_) => return Err(unsupported("DOUBLE(n)")),
        D::DoublePrecision => return Err(syn("DOUBLE PRECISION", "DOUBLE")),
        D::Float(_) | D::Float4 | D::Float8 | D::Float32 | D::Float64 => {
            return Err(syn("FLOAT", "REAL or DOUBLE"));
        }
        D::Varchar(None) => NovaType::Varchar(None),
        D::Varchar(Some(CharacterLength::IntegerLength { length, unit: None })) => {
            NovaType::Varchar(Some(*length))
        }
        D::Varchar(Some(_)) => return Err(unsupported("VARCHAR(MAX)")),
        D::String(_) | D::Text | D::Char(_) | D::Character(_) | D::Nvarchar(_) => {
            return Err(syn("STRING", "VARCHAR"));
        }
        D::CharacterVarying(_) | D::CharVarying(_) => return Err(syn("CHAR VARYING", "VARCHAR")),
        D::Binary(None) => NovaType::Binary,
        D::Binary(Some(_)) => return Err(syn("BINARY(n)", "BINARY")),
        D::Varbinary(_) | D::Bytes(_) | D::Blob(_) => return Err(syn("VARBINARY", "BINARY")),
        D::Date => NovaType::Date,
        D::Time(None, TimezoneInfo::None) => NovaType::Time,
        D::Time(..) => return Err(unsupported("TIME(n) or TIME WITH TIME ZONE")),
        D::Timestamp(p, tz) => {
            let nanos = match p {
                None => false,
                Some(9) => true,
                Some(_) => {
                    return Err(NovaError::new(
                        ErrorCode::SyntaxError,
                        "timestamp precision is 6 (default) or 9",
                    )
                    .with_hint("use TIMESTAMP(9) or TIMESTAMPTZ(9)")
                    .at_if_unset(at));
                }
            };
            match tz {
                TimezoneInfo::None => NovaType::Timestamp { nanos },
                TimezoneInfo::Tz => NovaType::TimestampTz { nanos },
                TimezoneInfo::WithTimeZone => {
                    return Err(syn("TIMESTAMP WITH TIME ZONE", "TIMESTAMPTZ"));
                }
                TimezoneInfo::WithoutTimeZone => {
                    return Err(syn("TIMESTAMP WITHOUT TIME ZONE", "TIMESTAMP"));
                }
            }
        }
        D::TimestampNtz(_) | D::Datetime(_) => return Err(syn("TIMESTAMP_NTZ", "TIMESTAMP")),
        D::Uuid => NovaType::Uuid,
        D::JSON | D::JSONB => return Err(syn("JSON", "VARIANT, or STRUCT(...) / ARRAY(T)")),
        D::Array(ArrayElemTypeDef::None) => {
            return Err(NovaError::new(
                ErrorCode::SynonymNotAllowed,
                "an array type needs its element type",
            )
            .with_hint("use ARRAY(T), or VARIANT")
            .at_if_unset(at));
        }
        D::Array(_) | D::Map(..) | D::Struct(..) | D::Tuple(_) => {
            return Err(NovaError::new(
                ErrorCode::SyntaxError,
                "write complex types as ARRAY(T), MAP(K, V) or STRUCT(name T, ...)",
            )
            .at_if_unset(at));
        }
        D::Custom(name, modifiers) => {
            let word = match name.0.as_slice() {
                [ObjectNamePart::Identifier(id)] if id.quote_style.is_none() => {
                    id.value.to_uppercase()
                }
                _ => return Err(unsupported(&name.to_string())),
            };
            if !modifiers.is_empty() {
                if let Some(canonical) = type_synonym_hint(&word) {
                    return Err(syn(&word, canonical));
                }
                return Err(unsupported(&word.to_lowercase()));
            }
            match word.as_str() {
                "VARIANT" => NovaType::Variant,
                "GEOMETRY" => NovaType::Geometry,
                "GEOGRAPHY" => NovaType::Geography,
                other => match type_synonym_hint(other) {
                    Some(canonical) => return Err(syn(other, canonical)),
                    None => return Err(unsupported(&other.to_lowercase())),
                },
            }
        }
        D::Interval { .. } => {
            return Err(
                NovaError::new(ErrorCode::SyntaxError, "interval is not a cast target")
                    .with_hint("use a duration in an expression, for example INTERVAL 5 MINUTES")
                    .at_if_unset(at),
            );
        }
        // Every other upstream type is not part of Nova SQL. Listed one by one
        // so an sqlparser upgrade that adds a type fails to compile here.
        D::Table(_)
        | D::NamedTable { .. }
        | D::CharacterLargeObject(_)
        | D::CharLargeObject(_)
        | D::Clob(_)
        | D::TinyBlob
        | D::MediumBlob
        | D::LongBlob
        | D::DecimalUnsigned(_)
        | D::DecUnsigned(_)
        | D::FloatUnsigned(_)
        | D::TinyIntUnsigned(_)
        | D::UTinyInt
        | D::Int2Unsigned(_)
        | D::SmallIntUnsigned(_)
        | D::USmallInt
        | D::MediumIntUnsigned(_)
        | D::Int16
        | D::Int128
        | D::Int256
        | D::IntUnsigned(_)
        | D::Int4Unsigned(_)
        | D::IntegerUnsigned(_)
        | D::HugeInt
        | D::UHugeInt
        | D::UInt8
        | D::UInt16
        | D::UInt32
        | D::UInt64
        | D::UInt128
        | D::UInt256
        | D::BigIntUnsigned(_)
        | D::UBigInt
        | D::Int8Unsigned(_)
        | D::Signed
        | D::SignedInteger
        | D::Unsigned
        | D::UnsignedInteger
        | D::RealUnsigned
        | D::DoubleUnsigned(_)
        | D::DoublePrecisionUnsigned
        | D::Date32
        | D::Datetime64(..)
        | D::Regclass
        | D::TinyText
        | D::MediumText
        | D::LongText
        | D::FixedString(_)
        | D::Bytea
        | D::Bit(_)
        | D::BitVarying(_)
        | D::VarBit(_)
        | D::Nested(_)
        | D::Enum(..)
        | D::Set(_)
        | D::Union(_)
        | D::Nullable(_)
        | D::LowCardinality(_)
        | D::Unspecified
        | D::Trigger
        | D::AnyType
        | D::GeometricType(_)
        | D::TsVector
        | D::TsQuery => return Err(unsupported(&dt.to_string())),
    })
}
