//! Engine SQL errors (ADR-002 §5).
//!
//! Every error carries a stable code, its SQLSTATE, a retry class and a
//! one-sentence message, plus optional position, statement index, query ID,
//! commit outcome, feature ID and hint. [`ErrorCode::ALL`] is the catalog;
//! a test keeps it identical to the table in ADR-002 §5.

use std::fmt;

/// Whether a client or a service may retry after this error.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Retry {
    /// Retrying the same statement cannot succeed.
    No,
    /// The statement may be retried.
    Yes,
    /// Only the whole transaction may be retried, from `BEGIN`.
    WholeTransaction,
    /// The outcome must be verified first; an automatic retry could apply a
    /// mutation twice.
    NeverAutomatically,
}

impl Retry {
    /// The value of the structured `retryable` field.
    pub fn as_str(self) -> &'static str {
        match self {
            Retry::No => "no",
            Retry::Yes => "yes",
            Retry::WholeTransaction => "whole_transaction",
            Retry::NeverAutomatically => "never_automatically",
        }
    }
}

/// What is known about a commit when the error was raised.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub enum CommitOutcome {
    /// Nothing was committed.
    #[default]
    None,
    /// The commit is durable even though an error followed it.
    Committed,
    /// The commit result cannot be confirmed.
    Unknown,
}

impl CommitOutcome {
    pub fn as_str(self) -> &'static str {
        match self {
            CommitOutcome::None => "none",
            CommitOutcome::Committed => "committed",
            CommitOutcome::Unknown => "unknown",
        }
    }
}

macro_rules! error_codes {
    ($($variant:ident => $code:literal, $sqlstate:literal, $retry:ident;)+) => {
        /// A stable engine error code.
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        pub enum ErrorCode {
            $($variant,)+
        }

        impl ErrorCode {
            /// Every code, in the order of ADR-002 §5.
            pub const ALL: &'static [ErrorCode] = &[$(ErrorCode::$variant,)+];

            /// The code as clients see it, for example `LAKESPACE_SYNTAX_ERROR`.
            pub fn as_str(self) -> &'static str {
                match self {
                    $(ErrorCode::$variant => $code,)+
                }
            }

            /// The five-character SQLSTATE sent on every protocol.
            pub fn sqlstate(self) -> &'static str {
                match self {
                    $(ErrorCode::$variant => $sqlstate,)+
                }
            }

            /// The retry class of the code.
            pub fn retry(self) -> Retry {
                match self {
                    $(ErrorCode::$variant => Retry::$retry,)+
                }
            }

            /// Looks a code up by its client-visible name.
            pub fn from_name(name: &str) -> Option<ErrorCode> {
                match name {
                    $($code => Some(ErrorCode::$variant),)+
                    _ => None,
                }
            }
        }
    };
}

error_codes! {
    SyntaxError => "LAKESPACE_SYNTAX_ERROR", "42601", No;
    FeatureUnsupported => "LAKESPACE_FEATURE_UNSUPPORTED", "0A000", No;
    ColumnNotFound => "LAKESPACE_COLUMN_NOT_FOUND", "42703", No;
    TypeMismatch => "LAKESPACE_TYPE_MISMATCH", "42804", No;
    PermissionDenied => "LAKESPACE_PERMISSION_DENIED", "42501", No;
    ResourceExhausted => "LAKESPACE_RESOURCE_EXHAUSTED", "53000", Yes;
    QueryCancelled => "LAKESPACE_QUERY_CANCELLED", "57014", No;
    StorageUnavailable => "LAKESPACE_STORAGE_UNAVAILABLE", "58030", Yes;
    CatalogConflict => "LAKESPACE_CATALOG_CONFLICT", "40001", Yes;
    CommitOutcomeUnknown => "LAKESPACE_COMMIT_OUTCOME_UNKNOWN", "08007", NeverAutomatically;
    StreamStale => "LAKESPACE_STREAM_STALE", "55000", No;
    SnapshotExpired => "LAKESPACE_SNAPSHOT_EXPIRED", "22023", No;
    UnsupportedIcebergVersion => "LAKESPACE_UNSUPPORTED_ICEBERG_VERSION", "0A000", No;
    ObjectNotFound => "LAKESPACE_OBJECT_NOT_FOUND", "42P01", No;
    ObjectExists => "LAKESPACE_OBJECT_EXISTS", "42P07", No;
    AmbiguousName => "LAKESPACE_AMBIGUOUS_NAME", "42702", No;
    DependentObjects => "LAKESPACE_DEPENDENT_OBJECTS", "2BP01", No;
    SynonymNotAllowed => "LAKESPACE_SYNONYM_NOT_ALLOWED", "42601", No;
    InvalidProperty => "LAKESPACE_INVALID_PROPERTY", "22023", No;
    PropertyConflict => "LAKESPACE_PROPERTY_CONFLICT", "42601", No;
    DmlNondeterministic => "LAKESPACE_DML_NONDETERMINISTIC", "21000", No;
    DdlInTransaction => "LAKESPACE_DDL_IN_TRANSACTION", "25001", No;
    TransactionAborted => "LAKESPACE_TRANSACTION_ABORTED", "25P02", No;
    SerializationConflict => "LAKESPACE_SERIALIZATION_CONFLICT", "40001", WholeTransaction;
    NumericOutOfRange => "LAKESPACE_NUMERIC_OUT_OF_RANGE", "22003", No;
    DivisionByZero => "LAKESPACE_DIVISION_BY_ZERO", "22012", No;
    InvalidCast => "LAKESPACE_INVALID_CAST", "22018", No;
    ConstraintViolation => "LAKESPACE_CONSTRAINT_VIOLATION", "23502", No;
    ValueTooLong => "LAKESPACE_VALUE_TOO_LONG", "22001", No;
    Internal => "LAKESPACE_INTERNAL_ERROR", "XX000", No;
}

impl fmt::Display for ErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// A one-based line and column in the SQL text.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Position {
    pub line: u64,
    pub column: u64,
}

impl Position {
    pub fn new(line: u64, column: u64) -> Self {
        Position { line, column }
    }
}

/// An engine SQL error with the structured fields of ADR-002 §5.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LakeSpaceError {
    pub code: ErrorCode,
    /// One plain-English sentence, lowercase start, no trailing period. Never
    /// contains data values, secrets, connection details or policy bodies.
    pub message: String,
    pub position: Option<Position>,
    /// Zero-based index of the statement in a multi-statement script.
    pub statement_index: Option<usize>,
    pub query_id: Option<String>,
    pub commit_outcome: CommitOutcome,
    /// The feature registry ID of an unsupported or later-phase form.
    pub feature_id: Option<String>,
    /// The exact fix: the canonical spelling, the missing keyword, the
    /// supported alternative or the closest existing name.
    pub hint: Option<String>,
}

impl LakeSpaceError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        LakeSpaceError {
            code,
            message: message.into(),
            position: None,
            statement_index: None,
            query_id: None,
            commit_outcome: if code == ErrorCode::CommitOutcomeUnknown {
                CommitOutcome::Unknown
            } else {
                CommitOutcome::None
            },
            feature_id: None,
            hint: None,
        }
    }

    pub fn at(mut self, position: Position) -> Self {
        self.position = Some(position);
        self
    }

    /// Sets the position only when none is known yet.
    pub fn at_if_unset(mut self, position: Option<Position>) -> Self {
        if self.position.is_none() {
            self.position = position;
        }
        self
    }

    pub fn with_hint(mut self, hint: impl Into<String>) -> Self {
        self.hint = Some(hint.into());
        self
    }

    pub fn with_feature(mut self, feature_id: impl Into<String>) -> Self {
        self.feature_id = Some(feature_id.into());
        self
    }

    pub fn with_statement_index(mut self, index: usize) -> Self {
        self.statement_index = Some(index);
        self
    }

    pub fn with_query_id(mut self, query_id: impl Into<String>) -> Self {
        self.query_id = Some(query_id.into());
        self
    }

    pub fn with_commit_outcome(mut self, outcome: CommitOutcome) -> Self {
        self.commit_outcome = outcome;
        self
    }

    pub fn sqlstate(&self) -> &'static str {
        self.code.sqlstate()
    }

    pub fn retry(&self) -> Retry {
        self.code.retry()
    }

    /// The structured fields every protocol carries, as ordered key/value
    /// pairs. Absent optional fields are omitted.
    pub fn fields(&self) -> Vec<(&'static str, String)> {
        let mut fields = vec![
            ("code", self.code.as_str().to_owned()),
            ("sqlstate", self.sqlstate().to_owned()),
            ("message", self.message.clone()),
        ];
        if let Some(p) = self.position {
            fields.push(("line", p.line.to_string()));
            fields.push(("column", p.column.to_string()));
        }
        if let Some(i) = self.statement_index {
            fields.push(("statement_index", i.to_string()));
        }
        if let Some(q) = &self.query_id {
            fields.push(("query_id", q.clone()));
        }
        fields.push(("retryable", self.retry().as_str().to_owned()));
        fields.push(("commit_outcome", self.commit_outcome.as_str().to_owned()));
        if let Some(f) = &self.feature_id {
            fields.push(("feature_id", f.clone()));
        }
        if let Some(h) = &self.hint {
            fields.push(("hint", h.clone()));
        }
        fields
    }
}

impl fmt::Display for LakeSpaceError {
    /// `CODE (SQLSTATE) [in statement N] [at line L, column C]: message`, then
    /// indented `hint:` and `query_id:` lines when present.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} ({})", self.code, self.sqlstate())?;
        if let Some(i) = self.statement_index {
            write!(f, " in statement {}", i + 1)?;
        }
        if let Some(p) = self.position {
            write!(f, " at line {}, column {}", p.line, p.column)?;
        }
        write!(f, ": {}", self.message)?;
        if let Some(h) = &self.hint {
            write!(f, "\n  hint: {h}")?;
        }
        if let Some(q) = &self.query_id {
            write!(f, "\n  query_id: {q}")?;
        }
        Ok(())
    }
}

impl std::error::Error for LakeSpaceError {}

/// Result type of the SQL frontend.
pub type Result<T, E = LakeSpaceError> = std::result::Result<T, E>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn display_follows_the_adr_example() {
        let e = LakeSpaceError::new(
            ErrorCode::ColumnNotFound,
            "column amout does not exist in sales.public.orders",
        )
        .at(Position::new(3, 8))
        .with_hint("did you mean amount?")
        .with_query_id("01b2c3d4");
        assert_eq!(
            e.to_string(),
            "LAKESPACE_COLUMN_NOT_FOUND (42703) at line 3, column 8: column amout does not exist in sales.public.orders\n  hint: did you mean amount?\n  query_id: 01b2c3d4"
        );
    }

    #[test]
    fn names_round_trip() {
        for code in ErrorCode::ALL {
            assert_eq!(ErrorCode::from_name(code.as_str()), Some(*code));
            assert_eq!(code.sqlstate().len(), 5);
        }
        assert_eq!(ErrorCode::from_name("LAKESPACE_NOPE"), None);
    }

    /// Every code carries the `LAKESPACE_` prefix and the old `NOVA_` names
    /// are gone without an alias (rebrand R1: the codes were not live yet).
    #[test]
    fn codes_use_the_lakespace_prefix_only() {
        for code in ErrorCode::ALL {
            let name = code.as_str();
            assert!(name.starts_with("LAKESPACE_"), "{name}");
            let old = format!("NOVA_{}", &name["LAKESPACE_".len()..]);
            assert_eq!(ErrorCode::from_name(&old), None, "{old}");
        }
        assert_eq!(ErrorCode::ALL.len(), 30);
    }

    #[test]
    fn at_if_unset_keeps_the_first_position() {
        let e = LakeSpaceError::new(ErrorCode::SyntaxError, "x")
            .at(Position::new(1, 2))
            .at_if_unset(Some(Position::new(9, 9)));
        assert_eq!(e.position, Some(Position::new(1, 2)));
    }
}
