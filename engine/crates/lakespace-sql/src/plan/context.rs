//! Context and generation functions (ADR-002 §4): `CURRENT_ROLE`,
//! `CURRENT_USER`, `CURRENT_DATABASE`, `CURRENT_SCHEMA` and `UUID_RANDOM`.
//!
//! A context function returns a session value fixed for the statement. One
//! the session does not have (no active role, no signed-in user) fails the
//! query rather than returning `NULL`, so a policy that reads it fails
//! closed.

use std::sync::Arc;

use arrow::array::{AsArray, FixedSizeBinaryArray, StringArray};
use arrow::datatypes::{DataType, FieldRef};
use datafusion::common::{Result as DfResult, ScalarValue};
use datafusion::logical_expr::{
    ColumnarValue, ReturnFieldArgs, ScalarFunctionArgs, ScalarUDF, ScalarUDFImpl, Signature,
    Volatility,
};

use crate::error::{ErrorCode, LakeSpaceError};
use crate::types::LakeSpaceType;

use super::semantics::lakespace;
use super::types::arrow_field;

#[derive(Debug, PartialEq, Eq, Hash)]
struct SessionValue {
    name: &'static str,
    value: Option<String>,
    missing: &'static str,
    /// The error when there is no value.
    code: ErrorCode,
    signature: Signature,
}

fn session_value(name: &'static str, value: Option<String>, missing: &'static str) -> ScalarUDF {
    ScalarUDF::new_from_impl(SessionValue {
        name,
        value,
        missing,
        code: ErrorCode::PermissionDenied,
        signature: Signature::nullary(Volatility::Stable),
    })
}

/// `CURRENT_QUERY_ID()`: the ID of the running statement.
pub(crate) fn current_query_id(id: Option<String>) -> ScalarUDF {
    ScalarUDF::new_from_impl(SessionValue {
        name: "current_query_id",
        value: id,
        missing: "no statement is running",
        code: ErrorCode::FeatureUnsupported,
        signature: Signature::nullary(Volatility::Stable),
    })
}

/// `CURRENT_ROLE()`: the session's active role.
pub(crate) fn current_role(role: Option<String>) -> ScalarUDF {
    session_value("current_role", role, "the session has no active role")
}

/// `CURRENT_USER()`: the signed-in user.
pub(crate) fn current_user(user: Option<String>) -> ScalarUDF {
    session_value("current_user", user, "the session has no signed-in user")
}

/// `CURRENT_DATABASE()`: the database unqualified names resolve in.
pub(crate) fn current_database(database: &str) -> ScalarUDF {
    session_value("current_database", Some(database.to_owned()), "")
}

/// `CURRENT_SCHEMA()`: the schema unqualified names resolve in.
pub(crate) fn current_schema(schema: &str) -> ScalarUDF {
    session_value("current_schema", Some(schema.to_owned()), "")
}

impl ScalarUDFImpl for SessionValue {
    fn name(&self) -> &str {
        self.name
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _arg_types: &[DataType]) -> DfResult<DataType> {
        Ok(DataType::Utf8)
    }

    fn invoke_with_args(&self, _args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        match &self.value {
            Some(v) => Ok(ColumnarValue::Scalar(ScalarValue::Utf8(Some(v.clone())))),
            None => Err(lakespace(LakeSpaceError::new(self.code, self.missing))),
        }
    }
}

/// `UUID_RANDOM() -> UUID`: a random (version 4) UUID per row.
#[derive(Debug, PartialEq, Eq, Hash)]
struct UuidRandom {
    signature: Signature,
}

pub(crate) fn uuid_random() -> ScalarUDF {
    ScalarUDF::new_from_impl(UuidRandom {
        signature: Signature::nullary(Volatility::Volatile),
    })
}

impl ScalarUDFImpl for UuidRandom {
    fn name(&self) -> &str {
        "uuid_random"
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _arg_types: &[DataType]) -> DfResult<DataType> {
        Ok(DataType::FixedSizeBinary(16))
    }

    fn return_field_from_args(&self, _args: ReturnFieldArgs) -> DfResult<FieldRef> {
        let mut field = arrow_field(self.name(), &LakeSpaceType::Uuid);
        field.set_nullable(false);
        Ok(Arc::new(field))
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        let ids = (0..args.number_rows.max(1)).map(|_| uuid::Uuid::new_v4().into_bytes());
        let array = FixedSizeBinaryArray::try_from_iter(ids)?;
        Ok(ColumnarValue::Array(Arc::new(array)))
    }
}

/// A cast from text to `UUID`: the hyphenated, simple, braced or URN form.
/// `TRY_CAST` gives `NULL` for text that is not a UUID.
#[derive(Debug, PartialEq, Eq, Hash)]
struct UuidFromText {
    safe: bool,
    signature: Signature,
}

pub(crate) fn uuid_from_text(safe: bool) -> ScalarUDF {
    ScalarUDF::new_from_impl(UuidFromText {
        safe,
        signature: Signature::string(1, Volatility::Immutable),
    })
}

impl ScalarUDFImpl for UuidFromText {
    fn name(&self) -> &str {
        if self.safe {
            "lakespace$try_uuid_from_text"
        } else {
            "lakespace$uuid_from_text"
        }
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _arg_types: &[DataType]) -> DfResult<DataType> {
        Ok(DataType::FixedSizeBinary(16))
    }

    fn return_field_from_args(&self, _args: ReturnFieldArgs) -> DfResult<FieldRef> {
        Ok(Arc::new(arrow_field("uuid", &LakeSpaceType::Uuid)))
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        let input = args.args[0].to_array(args.number_rows)?;
        let text = arrow::compute::cast(&input, &DataType::Utf8)?;
        let ids = text
            .as_string::<i32>()
            .iter()
            .map(|s| match s.map(uuid::Uuid::try_parse) {
                None => Ok(None),
                Some(Ok(id)) => Ok(Some(id.into_bytes())),
                Some(Err(_)) if self.safe => Ok(None),
                Some(Err(_)) => Err(lakespace(LakeSpaceError::new(
                    ErrorCode::InvalidCast,
                    "a value is not a valid uuid",
                ))),
            })
            .collect::<DfResult<Vec<_>>>()?;
        let array = FixedSizeBinaryArray::try_from_sparse_iter_with_size(ids.into_iter(), 16)?;
        Ok(ColumnarValue::Array(Arc::new(array)))
    }
}

/// A cast from `UUID` to text: the lower-case hyphenated form.
#[derive(Debug, PartialEq, Eq, Hash)]
struct UuidToText {
    signature: Signature,
}

pub(crate) fn uuid_to_text() -> ScalarUDF {
    ScalarUDF::new_from_impl(UuidToText {
        signature: Signature::any(1, Volatility::Immutable),
    })
}

impl ScalarUDFImpl for UuidToText {
    fn name(&self) -> &str {
        "lakespace$uuid_to_text"
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _arg_types: &[DataType]) -> DfResult<DataType> {
        Ok(DataType::Utf8)
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        let input = args.args[0].to_array(args.number_rows)?;
        let ids = input.as_fixed_size_binary();
        let text: StringArray = ids
            .iter()
            .map(|b| {
                b.and_then(|b| uuid::Uuid::from_slice(b).ok())
                    .map(|id| id.hyphenated().to_string())
            })
            .collect();
        Ok(ColumnarValue::Array(Arc::new(text)))
    }
}
