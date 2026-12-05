//! Reads the table definition a StarRocks export carries: the text of
//! `SHOW CREATE TABLE`. Only what the migration needs is read: the table's
//! engine and key model, and each column's name, type, nullability and the
//! attributes that change what a migrated column means (aggregation,
//! defaults, generated and auto-increment columns). Partitioning,
//! distribution, indexes and properties are physical and are skipped.
//!
//! Tokens come from `sqlparser`'s MySQL tokenizer (backquoted names, quoted
//! strings with escapes); there is no StarRocks grammar here. Errors name
//! columns and keywords, never default values or comments.

use sqlparser::dialect::MySqlDialect;
use sqlparser::tokenizer::{Token, Tokenizer, Word};

/// A StarRocks column type, as the definition spells it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SourceType {
    Boolean,
    TinyInt,
    SmallInt,
    Int,
    BigInt,
    LargeInt,
    Float,
    Double,
    Decimal {
        precision: u32,
        scale: u32,
    },
    Char(Option<u64>),
    Varchar(Option<u64>),
    String,
    Binary,
    Varbinary(Option<u64>),
    Date,
    Datetime,
    Json,
    Array(Box<SourceType>),
    Map(Box<SourceType>, Box<SourceType>),
    Struct(Vec<(String, SourceType)>),
    Hll,
    Bitmap,
    Percentile,
    /// A type word this reader does not know, lower case.
    Other(String),
}

/// The key model of a StarRocks OLAP table.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyModel {
    Duplicate,
    Aggregate,
    Unique,
    Primary,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceColumn {
    pub name: String,
    pub data_type: SourceType,
    pub nullable: bool,
    /// The aggregation of a value column of an aggregate table (`SUM`, ...).
    pub aggregate: Option<String>,
    pub has_default: bool,
    pub generated: bool,
    pub auto_increment: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceTable {
    pub name: String,
    /// `OLAP` for a native table; anything else is an external table.
    pub engine: String,
    pub model: KeyModel,
    pub columns: Vec<SourceColumn>,
}

/// What a `SHOW CREATE` text defines.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SourceObject {
    Table(SourceTable),
    /// A view or materialized view: SQL, not data (ADR-001 consequence 7).
    View {
        name: String,
    },
}

const AGGREGATIONS: [&str; 8] = [
    "SUM",
    "MIN",
    "MAX",
    "REPLACE",
    "REPLACE_IF_NOT_NULL",
    "HLL_UNION",
    "BITMAP_UNION",
    "PERCENTILE_UNION",
];

/// Reads one `SHOW CREATE TABLE` (or `SHOW CREATE VIEW`) text.
pub fn parse(text: &str) -> Result<SourceObject, String> {
    let tokens = Tokenizer::new(&MySqlDialect {}, text)
        .tokenize()
        .map_err(|e| format!("the definition cannot be read: {}", e.message))?;
    let mut tokens: Vec<Token> = tokens
        .into_iter()
        .filter(|t| !matches!(t, Token::Whitespace(_)))
        .flat_map(|t| match t {
            // `ARRAY<ARRAY<INT>>` ends in a shift token.
            Token::ShiftRight => vec![Token::Gt, Token::Gt],
            t => vec![t],
        })
        .collect();
    while matches!(tokens.last(), Some(Token::SemiColon)) {
        tokens.pop();
    }
    Reader { tokens, at: 0 }.object()
}

struct Reader {
    tokens: Vec<Token>,
    at: usize,
}

fn word_upper(t: &Token) -> Option<String> {
    match t {
        Token::Word(Word {
            value,
            quote_style: None,
            ..
        }) => Some(value.to_ascii_uppercase()),
        _ => None,
    }
}

impl Reader {
    fn peek(&self) -> Option<&Token> {
        self.tokens.get(self.at)
    }

    fn next(&mut self) -> Option<Token> {
        let t = self.tokens.get(self.at).cloned();
        self.at += 1;
        t
    }

    fn peek_keyword(&self) -> Option<String> {
        self.peek().and_then(word_upper)
    }

    fn eat_keyword(&mut self, k: &str) -> bool {
        if self.peek_keyword().as_deref() == Some(k) {
            self.at += 1;
            true
        } else {
            false
        }
    }

    fn expect_keyword(&mut self, k: &str) -> Result<(), String> {
        if self.eat_keyword(k) {
            Ok(())
        } else {
            Err(format!("expected {k}"))
        }
    }

    fn eat(&mut self, t: &Token) -> bool {
        if self.peek() == Some(t) {
            self.at += 1;
            true
        } else {
            false
        }
    }

    fn expect(&mut self, t: &Token, what: &str) -> Result<(), String> {
        if self.eat(t) {
            Ok(())
        } else {
            Err(format!("expected {what}"))
        }
    }

    /// A name, quoted or not, as written.
    fn name(&mut self) -> Result<String, String> {
        match self.next() {
            Some(Token::Word(w)) => Ok(w.value),
            _ => Err("expected a name".into()),
        }
    }

    /// `name` or `db.name`; the last part.
    fn object_name(&mut self) -> Result<String, String> {
        let mut name = self.name()?;
        while self.eat(&Token::Period) {
            name = self.name()?;
        }
        Ok(name)
    }

    fn number(&mut self) -> Result<u64, String> {
        match self.next() {
            Some(Token::Number(n, _)) => n.parse().map_err(|_| "expected a whole number".into()),
            _ => Err("expected a number".into()),
        }
    }

    /// Skips one value or balanced group (`(...)`, `<...>` is not grouped).
    fn skip_one(&mut self) -> Result<(), String> {
        match self.next() {
            Some(Token::LParen) => self.skip_to_close(),
            Some(_) => Ok(()),
            None => Err("unexpected end of the definition".into()),
        }
    }

    /// Skips to the parenthesis that closes one already read.
    fn skip_to_close(&mut self) -> Result<(), String> {
        let mut depth = 1usize;
        while depth > 0 {
            match self.next() {
                Some(Token::LParen) => depth += 1,
                Some(Token::RParen) => depth -= 1,
                Some(_) => {}
                None => return Err("unbalanced parentheses".into()),
            }
        }
        Ok(())
    }

    fn object(mut self) -> Result<SourceObject, String> {
        self.expect_keyword("CREATE")?;
        for k in ["OR", "REPLACE", "EXTERNAL", "TEMPORARY"] {
            self.eat_keyword(k);
        }
        if self.eat_keyword("MATERIALIZED") || self.peek_keyword().as_deref() == Some("VIEW") {
            self.expect_keyword("VIEW")?;
            if self.eat_keyword("IF") {
                self.expect_keyword("NOT")?;
                self.expect_keyword("EXISTS")?;
            }
            return Ok(SourceObject::View {
                name: self.object_name()?,
            });
        }
        self.expect_keyword("TABLE")?;
        if self.eat_keyword("IF") {
            self.expect_keyword("NOT")?;
            self.expect_keyword("EXISTS")?;
        }
        let name = self.object_name()?;
        self.expect(&Token::LParen, "the column list")?;
        let mut columns = vec![];
        loop {
            if matches!(
                self.peek_keyword().as_deref(),
                Some("INDEX") | Some("KEY") | Some("PRIMARY") | Some("UNIQUE")
            ) {
                self.skip_item()?;
            } else {
                columns.push(self.column()?);
            }
            if self.eat(&Token::Comma) {
                continue;
            }
            self.expect(&Token::RParen, "',' or ')' after a column")?;
            break;
        }
        let (mut engine, mut model) = ("OLAP".to_owned(), KeyModel::Duplicate);
        while let Some(t) = self.next() {
            match word_upper(&t).as_deref() {
                Some("ENGINE") => {
                    self.eat(&Token::Eq);
                    engine = self.name()?.to_ascii_uppercase();
                }
                Some(k @ ("DUPLICATE" | "AGGREGATE" | "UNIQUE" | "PRIMARY"))
                    if self.peek_keyword().as_deref() == Some("KEY") =>
                {
                    model = match k {
                        "DUPLICATE" => KeyModel::Duplicate,
                        "AGGREGATE" => KeyModel::Aggregate,
                        "UNIQUE" => KeyModel::Unique,
                        _ => KeyModel::Primary,
                    };
                }
                // Partitioning, distribution, ordering, comments and
                // properties are physical; balanced groups are skipped.
                _ => {
                    if t == Token::LParen {
                        self.skip_to_close()?;
                    }
                }
            }
        }
        Ok(SourceObject::Table(SourceTable {
            name,
            engine,
            model,
            columns,
        }))
    }

    /// Skips an index or key item of the column list.
    fn skip_item(&mut self) -> Result<(), String> {
        loop {
            match self.peek() {
                Some(Token::Comma) | Some(Token::RParen) => return Ok(()),
                Some(_) => self.skip_one()?,
                None => return Err("unexpected end of the column list".into()),
            }
        }
    }

    fn column(&mut self) -> Result<SourceColumn, String> {
        let name = self.name()?;
        let data_type = self
            .data_type()
            .map_err(|e| format!("column {name}: {e}"))?;
        let mut c = SourceColumn {
            name,
            data_type,
            nullable: true,
            aggregate: None,
            has_default: false,
            generated: false,
            auto_increment: false,
        };
        loop {
            match self.peek() {
                Some(Token::Comma) | Some(Token::RParen) => return Ok(c),
                None => return Err(format!("column {}: unexpected end", c.name)),
                Some(_) => {}
            }
            let t = self.next();
            let k = t.as_ref().and_then(word_upper);
            match k.as_deref() {
                Some("NOT") => {
                    self.expect_keyword("NULL")
                        .map_err(|e| format!("column {}: {e}", c.name))?;
                    c.nullable = false;
                }
                Some("NULL") => c.nullable = true,
                Some("AUTO_INCREMENT") => c.auto_increment = true,
                Some("DEFAULT") => {
                    c.has_default = true;
                    if matches!(self.peek(), Some(Token::Minus) | Some(Token::Plus)) {
                        self.at += 1;
                    }
                    self.skip_one()?;
                    // `CURRENT_TIMESTAMP` may be followed by `()`.
                    if self.peek() == Some(&Token::LParen) {
                        self.skip_one()?;
                    }
                }
                Some("AS") => {
                    c.generated = true;
                    // The generating expression, up to its comment.
                    while !matches!(self.peek(), Some(Token::Comma) | Some(Token::RParen) | None)
                        && self.peek_keyword().as_deref() != Some("COMMENT")
                    {
                        self.skip_one()?;
                    }
                }
                Some("COMMENT") => self.skip_one()?,
                Some(a) if AGGREGATIONS.contains(&a) => c.aggregate = Some(a.to_owned()),
                _ => {
                    return Err(format!(
                        "column {}: unexpected word in its definition",
                        c.name
                    ));
                }
            }
        }
    }

    fn data_type(&mut self) -> Result<SourceType, String> {
        let word = match self.next() {
            Some(Token::Word(w)) if w.quote_style.is_none() => w,
            _ => return Err("expected a type".into()),
        };
        let name = word.value.to_ascii_lowercase();
        let width = |r: &mut Reader| -> Result<Option<u64>, String> {
            if r.eat(&Token::LParen) {
                let n = r.number()?;
                r.expect(&Token::RParen, "')'")?;
                Ok(Some(n))
            } else {
                Ok(None)
            }
        };
        Ok(match name.as_str() {
            "boolean" | "bool" => SourceType::Boolean,
            // A display width (`int(11)`) does not change the type.
            "tinyint" | "smallint" | "int" | "integer" | "bigint" | "largeint" => {
                width(self)?;
                match name.as_str() {
                    "tinyint" => SourceType::TinyInt,
                    "smallint" => SourceType::SmallInt,
                    "int" | "integer" => SourceType::Int,
                    "bigint" => SourceType::BigInt,
                    _ => SourceType::LargeInt,
                }
            }
            "float" => SourceType::Float,
            "double" => SourceType::Double,
            "decimal" | "decimalv2" | "decimal32" | "decimal64" | "decimal128" | "decimal256"
            | "numeric" => {
                let (mut precision, mut scale) = (10, 0);
                if self.eat(&Token::LParen) {
                    precision = self.number()?;
                    if self.eat(&Token::Comma) {
                        scale = self.number()?;
                    }
                    self.expect(&Token::RParen, "')'")?;
                }
                SourceType::Decimal {
                    precision: u32::try_from(precision).map_err(|_| "precision out of range")?,
                    scale: u32::try_from(scale).map_err(|_| "scale out of range")?,
                }
            }
            "char" => SourceType::Char(width(self)?),
            "varchar" => SourceType::Varchar(width(self)?),
            "string" => SourceType::String,
            "binary" => {
                width(self)?;
                SourceType::Binary
            }
            "varbinary" => SourceType::Varbinary(width(self)?),
            "date" => SourceType::Date,
            "datetime" => SourceType::Datetime,
            "json" => SourceType::Json,
            "hll" => SourceType::Hll,
            "bitmap" => SourceType::Bitmap,
            "percentile" => SourceType::Percentile,
            "array" => {
                self.expect(&Token::Lt, "'<'")?;
                let item = self.data_type()?;
                self.expect(&Token::Gt, "'>'")?;
                SourceType::Array(Box::new(item))
            }
            "map" => {
                self.expect(&Token::Lt, "'<'")?;
                let key = self.data_type()?;
                self.expect(&Token::Comma, "','")?;
                let value = self.data_type()?;
                self.expect(&Token::Gt, "'>'")?;
                SourceType::Map(Box::new(key), Box::new(value))
            }
            "struct" => {
                self.expect(&Token::Lt, "'<'")?;
                let mut fields = vec![];
                loop {
                    let field = self.name()?;
                    let t = self.data_type()?;
                    if self.eat_keyword("COMMENT") {
                        self.skip_one()?;
                    }
                    fields.push((field, t));
                    if !self.eat(&Token::Comma) {
                        break;
                    }
                }
                self.expect(&Token::Gt, "'>'")?;
                SourceType::Struct(fields)
            }
            _ => {
                // Keep the reader in step: an unknown type may have a width.
                if self.peek() == Some(&Token::LParen) {
                    self.skip_one()?;
                }
                SourceType::Other(name)
            }
        })
    }
}
