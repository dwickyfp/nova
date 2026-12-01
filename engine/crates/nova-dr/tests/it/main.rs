//! nova-dr integration tests.

mod drill;
#[cfg(target_os = "linux")]
mod independent_copy;
mod ingestion_replay;
