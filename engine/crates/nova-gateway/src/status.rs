//! Nova errors as gRPC statuses (ADR-002 §5, NSQL-ERR-004).
//!
//! The status message is the Nova message. The structured fields travel as
//! `nova-*` metadata: `nova-code`, `nova-sqlstate`, `nova-line`,
//! `nova-column`, `nova-statement-index`, `nova-query-id`, `nova-retryable`,
//! `nova-commit-outcome` and `nova-hint`, so a client reads the same code
//! and SQLSTATE as on every other protocol.

use nova_sql::error::{ErrorCode, NovaError, Retry};
use tonic::metadata::MetadataValue;
use tonic::{Code, Status};

/// The gRPC code a Nova error is reported with.
pub fn code(e: &NovaError) -> Code {
    match e.code {
        ErrorCode::ObjectNotFound => Code::NotFound,
        ErrorCode::PermissionDenied => Code::PermissionDenied,
        ErrorCode::FeatureUnsupported => Code::Unimplemented,
        ErrorCode::Internal => Code::Internal,
        _ if e.retry() == Retry::Yes => Code::Unavailable,
        _ => Code::InvalidArgument,
    }
}

/// A Nova error as a status with its fields in metadata.
pub fn status(e: &NovaError) -> Status {
    let mut s = Status::new(code(e), e.message.clone());
    let metadata = s.metadata_mut();
    let mut fields = e.fields();
    if let Some(h) = &e.hint {
        fields.push(("hint", h.clone()));
    }
    for (name, value) in fields {
        if name == "message" {
            continue;
        }
        let key = format!("nova-{}", name.replace('_', "-"));
        // A value that is not valid metadata (non-ASCII text) is left out
        // rather than sent mangled; the code and SQLSTATE are always ASCII.
        if let (Ok(key), Ok(value)) = (
            key.parse::<tonic::metadata::MetadataKey<_>>(),
            MetadataValue::try_from(value.as_str()),
        ) {
            metadata.insert(key, value);
        }
    }
    s
}

/// A sign-in that failed, without saying why. Sign-in has no Nova error code
/// yet (the user store is ADR-003 D3), so no `nova-*` fields are sent.
pub fn unauthenticated() -> Status {
    Status::unauthenticated("invalid user name or password")
}

/// A request without a live session.
pub fn no_session() -> Status {
    Status::unauthenticated("sign in first: the request has no live session token")
}
