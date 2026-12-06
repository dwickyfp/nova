//! Spark Connect for LakeSpace (M7-S0): the pinned Spark protocol and its
//! translation into LakeSpace statements.
//!
//! Spark Connect is another client protocol of the gateway, not a second
//! engine: `lakespace-gateway` serves it over the same sessions, identity
//! assertions, LakeSpace SQL pipeline, policies, query records and audit as
//! Flight SQL. This crate holds what does not need a session:
//!
//! - [`proto`]: the messages and service of Spark [`SPARK_VERSION`],
//!   generated at build time from `proto/` (pinned in `proto/PINNED.tsv`).
//! - [`translate`]: a plan as a typed LakeSpace statement with bound values.
//! - [`identifier`]: Spark multipart names as LakeSpace names.
//! - [`types`] and [`results`]: LakeSpace results as Spark types and Arrow
//!   batches.
//! - [`config`]: the session settings the client reads.
//! - [`error`]: LakeSpace errors as the client's exceptions.
//!
//! What is not served is `LAKESPACE_FEATURE_UNSUPPORTED`, never an empty or
//! approximate result.

pub mod config;
pub mod error;
pub mod identifier;
pub mod results;
pub mod translate;
pub mod types;

use lakespace_sql::error::{ErrorCode, LakeSpaceError};

/// The Spark Connect protocol of [`SPARK_VERSION`], generated from
/// `proto/`.
#[allow(clippy::all, clippy::pedantic, unreachable_pub, missing_docs)]
pub mod proto {
    tonic::include_proto!("spark.connect");
}

/// The Spark release whose protocol LakeSpace serves (tag `v4.3.0`).
pub const SPARK_VERSION: &str = "4.3.0";

/// The `major.minor` of clients LakeSpace serves.
const CLIENT_LINE: &str = "4.3";

/// Refuses a client that says it is of another Spark line: its plans may
/// use fields this protocol does not have (SP-025). The official clients
/// send `spark/<version>` in `client_type`; a client that sends none is
/// served, and refused later for anything it sends that LakeSpace does not
/// read.
pub fn check_client(client_type: Option<&str>) -> Result<(), LakeSpaceError> {
    let Some(version) = client_type
        .into_iter()
        .flat_map(str::split_whitespace)
        .find_map(|t| t.strip_prefix("spark/"))
    else {
        return Ok(());
    };
    let line: Vec<&str> = version.splitn(3, '.').take(2).collect();
    if line.join(".") == CLIENT_LINE {
        return Ok(());
    }
    Err(LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!(
            "this Spark Connect client is Spark {}; LakeSpace serves Spark {CLIENT_LINE} clients",
            identifier::shown(version)
        ),
    )
    .with_hint(format!("install pyspark-client=={SPARK_VERSION}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    /// The protocol files are the pinned ones, byte for byte (SP-025): a
    /// changed file is an upgrade, which updates `PINNED.tsv` with it.
    #[test]
    fn the_protocol_is_the_pinned_one() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("proto");
        let table = std::fs::read_to_string(root.join("PINNED.tsv")).unwrap();
        let pinned: Vec<(&str, &str)> = table
            .lines()
            .filter(|l| !l.starts_with('#'))
            .map(|l| l.split_once('\t').unwrap())
            .collect();
        let mut present: Vec<String> = std::fs::read_dir(root.join("spark/connect"))
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        present.sort();
        let mut listed: Vec<String> = pinned.iter().map(|(_, f)| (*f).to_owned()).collect();
        listed.sort();
        assert_eq!(present, listed);
        for (sha, file) in pinned {
            let bytes = std::fs::read(root.join("spark/connect").join(file)).unwrap();
            assert_eq!(format!("{:x}", Sha256::digest(&bytes)), sha, "{file}");
        }
        assert!(table.contains(&format!("tag v{SPARK_VERSION}")));
    }

    #[test]
    fn clients_of_another_spark_line_are_refused() {
        let ok = "_SPARK_CONNECT_PYTHON spark/4.3.0 os/linux python/3.12.8";
        check_client(Some(ok)).unwrap();
        check_client(Some("spark/4.3.1")).unwrap();
        check_client(None).unwrap();
        check_client(Some("a custom client")).unwrap();
        for other in ["spark/4.2.1", "spark/3.5.3 os/linux", "spark/43.0"] {
            let e = check_client(Some(other)).unwrap_err();
            assert_eq!(e.code, ErrorCode::FeatureUnsupported, "{other}");
        }
    }
}
