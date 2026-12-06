//! Recovery drills for the LakeSpace engine on the single-host catalog stack
//! (M6-005; NOVA_RECOVERY_PROTOCOL §3–§5, DR-002 through DR-005, DR-007,
//! INTEG-003).
//!
//! - [`checkpoint`] takes a quiesced checkpoint: it refuses while a gateway
//!   instance is live or a maintenance job holds a lease in its scope, dumps
//!   the engine database and the catalog's database under exported
//!   PostgreSQL snapshots (so the gates, row counts and table locations it
//!   records are exactly what the dumps hold), walks every scoped table's
//!   files as of that snapshot and checks each is in storage with its
//!   recorded size and hashes the contents. Open writes, unproved stream
//!   cursors and mismatched sink commits hold the checkpoint.
//! - [`restore`] loads the dumps into new scratch databases
//!   (`lakespace_dr_<name>_engine`, `lakespace_dr_<name>_polaris`), never over a live
//!   one, and verifies them against the manifest and storage. Anything it
//!   cannot prove puts the result in `SAFE_HOLD` with the reasons.
//! - [`discard`] drops a drill's scratch databases, and only those.
//! - [`offsite::copy`] sends a `VERIFIED` checkpoint and the warehouse
//!   objects it names to an S3-compatible store on another host and reads
//!   each back; [`offsite::fetch`] brings a complete copy back with every
//!   digest checked, for a restore after the host is lost.
//!
//! Database access to the stack's PostgreSQL goes through `docker exec` on
//! its running `catalog-db` container (`pg_dump`, `pg_restore`, `psql`,
//! `createdb`, `dropdb`) or through the stack's own logins over TCP for
//! reads. No container is started, stopped or recreated. Credentials come
//! from the stack's env files and never reach the manifest, a report or a
//! message.

mod inventory;
mod stack;
mod streams;

pub mod checkpoint;
pub mod offsite;
pub mod restore;

pub use checkpoint::{Scope, checkpoint};
pub use restore::{discard, restore};
pub use stack::Stack;

/// What went wrong, without credentials.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Error(pub String);

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Error {}

pub type Result<T> = std::result::Result<T, Error>;

pub(crate) fn fail(message: impl Into<String>) -> Error {
    Error(message.into())
}

/// SHA-256 of `bytes`, lowercase hex.
pub(crate) fn sha256(bytes: &[u8]) -> String {
    use sha2::Digest;
    sha2::Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// SHA-256 of a file, lowercase hex.
pub(crate) async fn sha256_file(path: &std::path::Path) -> Result<String> {
    use sha2::Digest;
    use tokio::io::AsyncReadExt;
    let mut f = tokio::fs::File::open(path)
        .await
        .map_err(|e| fail(format!("{}: {e}", path.display())))?;
    let mut h = sha2::Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f
            .read(&mut buf)
            .await
            .map_err(|e| fail(format!("{}: {e}", path.display())))?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}
