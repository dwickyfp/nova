//! Engine errors as gRPC statuses (ADR-002 §5, NSQL-ERR-004).
//!
//! The status message is the error message. The structured fields travel as
//! `lakespace-*` metadata: `lakespace-code`, `lakespace-sqlstate`,
//! `lakespace-line`, `lakespace-column`, `lakespace-statement-index`,
//! `lakespace-query-id`, `lakespace-retryable`, `lakespace-commit-outcome`,
//! `lakespace-feature-id` and `lakespace-hint`, so a client reads the same
//! code and SQLSTATE as on every other protocol. A value that is not printable
//! ASCII (a hint that quotes a name such as `café`) goes as binary metadata
//! under the same key with `-bin` (`lakespace-hint-bin`), in UTF-8, as gRPC
//! requires; the code and SQLSTATE are always ASCII.

use lakespace_sql::error::{ErrorCode, LakeSpaceError, Retry};
use tonic::metadata::{MetadataKey, MetadataValue};
use tonic::{Code, Status};

/// The gRPC code an engine error is reported with.
pub fn code(e: &LakeSpaceError) -> Code {
    match e.code {
        ErrorCode::ObjectNotFound => Code::NotFound,
        ErrorCode::PermissionDenied => Code::PermissionDenied,
        ErrorCode::FeatureUnsupported => Code::Unimplemented,
        ErrorCode::Internal => Code::Internal,
        _ if e.retry() == Retry::Yes => Code::Unavailable,
        _ => Code::InvalidArgument,
    }
}

/// An engine error as a status with its fields in metadata.
pub fn status(e: &LakeSpaceError) -> Status {
    let mut s = Status::new(code(e), e.message.clone());
    let metadata = s.metadata_mut();
    for (name, value) in e.fields() {
        if name == "message" {
            continue;
        }
        let key = format!("lakespace-{}", name.replace('_', "-"));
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

/// A sign-in that failed, without saying why. Sign-in has no engine error code
/// yet (the user store is ADR-003 D3), so no `lakespace-*` fields are sent.
pub fn unauthenticated() -> Status {
    Status::unauthenticated("invalid user name or password")
}

/// A request without a live session.
pub fn no_session() -> Status {
    Status::unauthenticated("sign in first: the request has no live session token")
}

#[cfg(test)]
mod tests {
    use lakespace_sql::error::{ErrorCode, LakeSpaceError, Retry};
    use tonic::Code;

    use super::status;

    /// NSQL-ERR-004 on Flight SQL: every code in ADR-002 §5 reaches the
    /// client with its own SQLSTATE and retry class, whatever gRPC code
    /// carries it. The MySQL protocol half is the proxy's (Lane C).
    #[test]
    fn every_code_keeps_its_sqlstate() {
        for &c in ErrorCode::ALL {
            let s = status(&LakeSpaceError::new(c, "the statement failed").with_hint("try this"));
            let get = |k: &str| {
                s.metadata()
                    .get(k)
                    .unwrap_or_else(|| panic!("{c:?}: no {k}"))
                    .to_str()
                    .unwrap()
                    .to_owned()
            };
            assert_eq!(get("lakespace-code"), c.as_str());
            assert_eq!(get("lakespace-sqlstate"), c.sqlstate());
            assert_eq!(get("lakespace-retryable"), c.retry().as_str());
            assert_eq!(get("lakespace-hint"), "try this");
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

    /// Every structured field travels under the `lakespace-` prefix, once,
    /// with no `nova-` alias (rebrand R1: the contract was not live yet).
    #[test]
    fn fields_use_only_the_lakespace_prefix() {
        let e = LakeSpaceError::new(
            ErrorCode::CommitOutcomeUnknown,
            "the commit outcome is unknown",
        )
        .at(lakespace_sql::error::Position::new(2, 5))
        .with_statement_index(1)
        .with_query_id("q-1")
        .with_feature("NSQL-TXN-001")
        .with_hint("verify the commit");
        let s = status(&e);
        let mut keys: Vec<String> = s
            .metadata()
            .keys()
            .map(|k| match k {
                tonic::metadata::KeyRef::Ascii(k) => k.as_str().to_owned(),
                tonic::metadata::KeyRef::Binary(k) => k.as_str().to_owned(),
            })
            .collect();
        keys.sort();
        assert_eq!(
            keys,
            [
                "lakespace-code",
                "lakespace-column",
                "lakespace-commit-outcome",
                "lakespace-feature-id",
                "lakespace-hint",
                "lakespace-line",
                "lakespace-query-id",
                "lakespace-retryable",
                "lakespace-sqlstate",
                "lakespace-statement-index",
            ]
        );
        assert_eq!(
            s.metadata().get("lakespace-code").unwrap(),
            "LAKESPACE_COMMIT_OUTCOME_UNKNOWN"
        );
    }

    /// Text that is not printable ASCII goes as binary metadata, never as
    /// bytes a client cannot read as text; the code and SQLSTATE always go
    /// as text.
    #[test]
    fn non_ascii_fields_go_as_binary_metadata() {
        let s = status(
            &LakeSpaceError::new(ErrorCode::ObjectNotFound, "table café does not exist")
                .with_hint("did you mean café_2?"),
        );
        assert!(s.metadata().get("lakespace-hint").is_none());
        let hint = s.metadata().get_bin("lakespace-hint-bin").unwrap();
        assert_eq!(
            hint.to_bytes().unwrap().as_ref(),
            "did you mean café_2?".as_bytes()
        );
        assert_eq!(
            s.metadata()
                .get("lakespace-sqlstate")
                .unwrap()
                .to_str()
                .unwrap(),
            ErrorCode::ObjectNotFound.sqlstate()
        );
        assert_eq!(s.message(), "table café does not exist");
    }
}
