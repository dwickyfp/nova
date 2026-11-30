//! Nova-internal Iceberg writes on iceberg-rust core types.
//!
//! - [`producer`] builds snapshots (new and rewritten manifests, manifest list,
//!   v3 row ids) because iceberg-rust keeps its producer crate-private.
//! - [`rest`] sends REST commits and classifies their outcome.
//! - [`dv`] writes and reads v3 deletion vectors (Puffin `deletion-vector-v1`).
//!
//! - [`files`] writes data files into the table's default partition spec.
//!
//! Not wired into the Nova product path yet (see `engine/AGENTS.md`). Limits:
//! writes use the default spec only (rewrites move rows into it), and a
//! JSON-file intent store (PostgreSQL in M2).

pub mod actions;
pub mod dv;
pub mod exec;
pub mod files;
pub mod intent;
pub mod merge;
pub mod pins;
pub mod producer;
pub mod rest;
pub mod txn;
