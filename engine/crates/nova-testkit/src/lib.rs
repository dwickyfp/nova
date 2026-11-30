//! Test support for the engine crates (dev-only): Iceberg Java fixture
//! manifests, the canonical row form shared with the Java reference reader,
//! in-process Ballista clusters, distribution and leak checks, and access to
//! the Polaris + MinIO test stack and the production-shaped catalog stack.

pub mod canonical;
pub mod catalog_stack;
pub mod cluster;
pub mod fixtures;
pub mod gate;
pub mod test_stack;
pub mod write_support;
