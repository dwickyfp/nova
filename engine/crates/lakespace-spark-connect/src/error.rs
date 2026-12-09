//! LakeSpace errors in the form a Spark Connect client reads.
//!
//! The status keeps the gateway's `lakespace-*` metadata (code, SQLSTATE, query
//! ID, hint), and adds the `google.rpc.ErrorInfo` detail the official
//! client turns into a Python exception: `errorClass` is the LakeSpace code,
//! `sqlState` its SQLSTATE, and `classes` the Spark exception the client
//! raises (`AnalysisException`, `UnsupportedOperationException`, ...).
//! No stack trace, plan or value is added.

use std::collections::HashMap;

use lakespace_sql::error::{ErrorCode, LakeSpaceError};
use tonic::Status;
use tonic_types::{ErrorDetails, StatusExt};

/// The domain of every LakeSpace error detail.
pub const DOMAIN: &str = "lakespace";

/// The Spark exception class a client raises for `code`.
pub fn exception_class(code: ErrorCode) -> &'static str {
    match code {
        ErrorCode::FeatureUnsupported | ErrorCode::UnsupportedIcebergVersion => {
            "java.lang.UnsupportedOperationException"
        }
        ErrorCode::SyntaxError => "org.apache.spark.sql.connect.common.InvalidPlanInput",
        ErrorCode::ColumnNotFound
        | ErrorCode::TypeMismatch
        | ErrorCode::PermissionDenied
        | ErrorCode::ObjectNotFound
        | ErrorCode::AmbiguousName
        | ErrorCode::SynonymNotAllowed => "org.apache.spark.sql.AnalysisException",
        ErrorCode::NumericOutOfRange | ErrorCode::DivisionByZero => "java.lang.ArithmeticException",
        _ => "org.apache.spark.SparkException",
    }
}

/// `status` (the gateway's status of `e`, with its `lakespace-*` metadata) with
/// the Spark error detail of `e`.
pub fn with_spark_detail(e: &LakeSpaceError, status: Status) -> Status {
    let class = exception_class(e.code);
    let metadata = HashMap::from([
        ("errorClass".to_owned(), e.code.as_str().to_owned()),
        ("sqlState".to_owned(), e.sqlstate().to_owned()),
        ("classes".to_owned(), serde_json::json!([class]).to_string()),
    ]);
    Status::with_error_details_and_metadata(
        status.code(),
        status.message(),
        ErrorDetails::with_error_info(class, DOMAIN, metadata),
        status.metadata().clone(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use tonic::Code;

    #[test]
    fn the_client_reads_the_lakespace_code_and_its_exception() {
        let e = LakeSpaceError::new(ErrorCode::FeatureUnsupported, "joins are not served");
        let mut base = Status::new(Code::Unimplemented, "joins are not served");
        base.metadata_mut().insert(
            "lakespace-code",
            "LAKESPACE_FEATURE_UNSUPPORTED".parse().unwrap(),
        );
        let s = with_spark_detail(&e, base);
        assert_eq!(s.code(), Code::Unimplemented);
        assert_eq!(s.message(), "joins are not served");
        assert_eq!(
            s.metadata().get("lakespace-code").unwrap(),
            "LAKESPACE_FEATURE_UNSUPPORTED"
        );
        let info = s.get_details_error_info().unwrap();
        assert_eq!(info.reason, "java.lang.UnsupportedOperationException");
        assert_eq!(info.domain, DOMAIN);
        assert_eq!(info.metadata["errorClass"], "LAKESPACE_FEATURE_UNSUPPORTED");
        assert_eq!(info.metadata["sqlState"], "0A000");
        assert_eq!(
            info.metadata["classes"],
            "[\"java.lang.UnsupportedOperationException\"]"
        );
    }

    #[test]
    fn analysis_errors_are_analysis_exceptions() {
        for c in [
            ErrorCode::ObjectNotFound,
            ErrorCode::ColumnNotFound,
            ErrorCode::PermissionDenied,
        ] {
            assert_eq!(exception_class(c), "org.apache.spark.sql.AnalysisException");
        }
    }
}
