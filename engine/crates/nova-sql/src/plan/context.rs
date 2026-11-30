//! Context and generation functions (ADR-002 §4): `CURRENT_ROLE`,
//! `CURRENT_USER`, `CURRENT_DATABASE`, `CURRENT_SCHEMA` and `UUID_RANDOM`.
//!
//! A context function returns a session value fixed for the statement. One
//! the session does not have (no active role, no signed-in user) fails the
//! query rather than returning `NULL`, so a policy that reads it fails
//! closed.

use std::sync::Arc;

use arrow::array::FixedSizeBinaryArray;
use arrow::datatypes::{DataType, FieldRef};
use datafusion::common::{Result as DfResult, ScalarValue};
use datafusion::logical_expr::{
    ColumnarValue, ReturnFieldArgs, ScalarFunctionArgs, ScalarUDF, ScalarUDFImpl, Signature,
    Volatility,
};

use crate::error::{ErrorCode, NovaError};
use crate::types::NovaType;

use super::semantics::nova;
use super::types::arrow_field;

#[derive(Debug, PartialEq, Eq, Hash)]
struct SessionValue {
    name: &'static str,
    value: Option<String>,
    missing: &'static str,
    signature: Signature,
}

fn session_value(name: &'static str, value: Option<String>, missing: &'static str) -> ScalarUDF {
    ScalarUDF::new_from_impl(SessionValue {
        name,
        value,
        missing,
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
            None => Err(nova(NovaError::new(
                ErrorCode::PermissionDenied,
                self.missing,
            ))),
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
        let mut field = arrow_field(self.name(), &NovaType::Uuid);
        field.set_nullable(false);
        Ok(Arc::new(field))
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        let ids = (0..args.number_rows.max(1)).map(|_| uuid::Uuid::new_v4().into_bytes());
        let array = FixedSizeBinaryArray::try_from_iter(ids)?;
        Ok(ColumnarValue::Array(Arc::new(array)))
    }
}
