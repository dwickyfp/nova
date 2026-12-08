//! LakeSpace-internal Iceberg writes on iceberg-rust core types.
//!
//! - [`producer`] builds snapshots (new and rewritten manifests, manifest list,
//!   v3 row ids) because iceberg-rust keeps its producer crate-private.
//! - [`rest`] sends REST commits and classifies their outcome.
//! - [`dv`] writes and reads v3 deletion vectors (Puffin `deletion-vector-v1`).
//! - [`files`] writes data files into the table's default partition spec;
//!   [`parquet_files`] is their Parquet writer, `variant` columns included.
//! - [`txn`] and [`intent`] run transactions with durable intents, the
//!   per-table commit gate and recovery on the PostgreSQL engine store;
//!   [`pins`] holds reader snapshot pins.
//! - [`changes`] publishes the logical changes of every commit to a
//!   change-tracked table (event files and a digest-checked change record in
//!   the snapshot summary) and reads them back for streams (M5).
//! - [`actions`] and [`merge`] run DELETE, UPDATE and MERGE (copy-on-write
//!   and merge-on-read); [`alter`] runs ALTER TABLE schema and partition
//!   evolution. [`row_level`] fixes which row-level changes a table
//!   supports.
//! - [`expire`] expires snapshots on the reader pin protocol and
//!   [`orphan`] removes unreferenced files; [`compaction`] rewrites small
//!   files and files with many deletes (M4). All three are audited.
//!   [`health`] measures a table and recommends the maintenance that would
//!   do work.
//!   [`policy`] resolves the maintenance a table's Polaris policies allow,
//!   within LakeSpace's safety floors.
//!   [`scheduler`] queues maintenance jobs durably and leases them to
//!   workers (fenced leases, deduplication, pool quotas).
//!   [`maintenance`] is the service behind the maintenance statements:
//!   actions as jobs, dry runs, the policy-bound job runner, health rows and
//!   history.
//!
//! Not wired into the LakeSpace product path yet (see `engine/AGENTS.md`). Writes
//! use the default spec only (rewrites move rows into it).

pub mod actions;
pub mod alter;
pub mod changes;
pub mod compaction;
pub mod deletes;
pub mod dv;
pub mod exec;
pub mod expire;
pub mod files;
pub mod health;
pub mod intent;
pub mod loads;
pub mod maintenance;
pub mod manifests;
pub mod merge;
pub mod orphan;
pub mod parquet_files;
pub mod pg_connection;
pub mod pins;
pub mod policy;
pub mod producer;
pub mod rest;
pub mod row_level;
pub mod scheduler;
pub mod stats;
pub mod ttl;
pub mod txn;
pub mod values;

/// The engine database migrations of this crate, by the name
/// `catalog-stack/bootstrap.sh` records in `lakespace_engine.schema_migrations`
/// (`<crate>/<file>`). A drift test keeps it equal to `migrations/`.
pub const MIGRATIONS: &[&str] = &[
    "lakespace-iceberg-write/0001_write_intents.sql",
    "lakespace-iceberg-write/0002_mutation_gates.sql",
    "lakespace-iceberg-write/0003_snapshot_pins.sql",
    "lakespace-iceberg-write/0004_request_idempotency.sql",
    "lakespace-iceberg-write/0005_maintenance_runs.sql",
    "lakespace-iceberg-write/0006_maintenance_rewrite.sql",
    "lakespace-iceberg-write/0007_maintenance_manifests.sql",
    "lakespace-iceberg-write/0008_maintenance_deletes.sql",
    "lakespace-iceberg-write/0009_maintenance_ttl.sql",
    "lakespace-iceberg-write/0010_maintenance_statistics.sql",
    "lakespace-iceberg-write/0011_table_health.sql",
    "lakespace-iceberg-write/0012_maintenance_jobs.sql",
];
