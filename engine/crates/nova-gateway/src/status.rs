//! Nova errors as gRPC statuses (ADR-002 §5, NSQL-ERR-004).
//!
//! The status message is the Nova message. The structured fields travel as
//! `nova-*` metadata: `nova-code`, `nova-sqlstate`, `nova-line`,
//! `nova-column`, `nova-statement-index`, `nova-query-id`, `nova-retryable`,
//! `nova-commit-outcome` and `nova-hint`, so a client reads the same code
//! and SQLSTATE as on every other protocol. A value that is not printable
//! ASCII (a hint that quotes a name such as `café`) goes as binary metadata
//! under the same key with `-bin` (`nova-hint-bin`), in UTF-8, as gRPC
//! requires; the code and SQLSTATE are always ASCII.

use nova_sql::error::{ErrorCode, NovaError, Retry};
use tonic::metadata::{MetadataKey, MetadataValue};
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
        if value.bytes().all(|b| (0x20..0x7f).contains(&b)) {
            if let (Ok(key), Ok(value)) = (
                key.parse::<MetadataKey<_>>(),
                MetadataValue::try_from(value.as_str()),
            ) {
                metadata.insert(key, value);
            }
        } else if let Ok(key) = MetadataKey::from_bytes(format!("{key}-bin").as_bytes()) {
            metadata.insert_bin(key, MetadataValue::from_bytes(value.as_bytes()));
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

#[cfg(test)]
mod tests {
    use nova_sql::error::{ErrorCode, NovaError, Retry};
    use tonic::Code;

    use super::status;

    /// NSQL-ERR-004 on Flight SQL: every code in ADR-002 §5 reaches the
    /// client with its own SQLSTATE and retry class, whatever gRPC code
    /// carries it. The MySQL protocol half is the proxy's (Lane C).
    #[test]
    fn every_code_keeps_its_sqlstate() {
        for &c in ErrorCode::ALL {
            let s = status(&NovaError::new(c, "the statement failed").with_hint("try this"));
            let get = |k: &str| {
                s.metadata()
                    .get(k)
                    .unwrap_or_else(|| panic!("{c:?}: no {k}"))
                    .to_str()
                    .unwrap()
                    .to_owned()
            };
            assert_eq!(get("nova-code"), c.as_str());
            assert_eq!(get("nova-sqlstate"), c.sqlstate());
            assert_eq!(get("nova-retryable"), c.retry().as_str());
            assert_eq!(get("nova-hint"), "try this");
            assert_eq!(s.message(), "the statement failed");
            let grpc = match c {
                ErrorCode::ObjectNotFound => Code::NotFound,
                ErrorCode::PermissionDenied => Code::PermissionDenied,
                ErrorCode::FeatureUnsupported => Code::Unimplemented,
                ErrorCode::Internal => Code::Internal,
                _ if c.retry() == Retry::Yes => Code::Unavailable,
                _ => Code::InvalidArgument,
            };
            assert_eq!(s.code(), grpc, "{c:?}");
        }
    }

    /// Text that is not printable ASCII goes as binary metadata, never as
    /// bytes a client cannot read as text; the code and SQLSTATE always go
    /// as text.
    #[test]
    fn non_ascii_fields_go_as_binary_metadata() {
        let s = status(
            &NovaError::new(ErrorCode::ObjectNotFound, "table café does not exist")
                .with_hint("did you mean café_2?"),
        );
        assert!(s.metadata().get("nova-hint").is_none());
        let hint = s.metadata().get_bin("nova-hint-bin").unwrap();
        assert_eq!(
            hint.to_bytes().unwrap().as_ref(),
            "did you mean café_2?".as_bytes()
        );
        assert_eq!(
            s.metadata().get("nova-sqlstate").unwrap().to_str().unwrap(),
            ErrorCode::ObjectNotFound.sqlstate()
        );
        assert_eq!(s.message(), "table café does not exist");
    }
}
