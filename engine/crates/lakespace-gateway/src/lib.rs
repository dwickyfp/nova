//! The LakeSpace engine gateway (ADR-003 D2): client protocols over LakeSpace SQL
//! sessions.
//!
//! Every protocol is an entry point to the same session model: a signed-in
//! user, exactly one active role, and a [`LakeSpaceSession`] that runs each
//! statement through the LakeSpace pipeline (parser, validator, planner, policy).
//! No protocol is a side door.
//!
//! - [`auth`]: who may sign in. The PostgreSQL user store (ADR-003 D3) plugs
//!   in behind [`Authenticator`].
//! - [`sessions`]: signed-in sessions, keyed by an opaque bearer token that
//!   expires.
//! - [`flight`]: the Flight SQL endpoint.
//! - [`spark`]: the Spark Connect endpoint for internal notebooks (M7-S0).
//! - [`status`]: LakeSpace errors as gRPC statuses, with the structured fields in
//!   metadata.
//! - [`metrics`] and [`audit`]: Prometheus counters on a loopback endpoint,
//!   and one structured audit record per sign-in, statement and session
//!   close.
//! - [`config`] and [`static_policy`]: the `lakespace-gateway` process's
//!   configuration file and the static policy it serves until the LakeSpace
//!   policy store (W3).
//!
//! [`LakeSpaceSession`]: lakespace_sql::plan::LakeSpaceSession

pub mod ai_functions;
pub mod analyze;
pub mod assertion;
pub mod audit;
pub mod auth;
pub mod cancel;
pub mod config;
pub mod connection;
pub mod consume;
pub mod coordinator;
mod dataset_query;
pub mod dynamic_refresh;
pub mod flight;
pub mod iceberg_source;
pub mod impersonation;
pub mod inspector;
pub mod internal_databases;
mod lineage;
mod merge_receipt;
pub mod metrics;
pub mod ml_functions;
pub mod objects;
pub mod ownership;
pub mod pg_tls;
pub mod policy_store;
pub mod pools;
mod postgres_broker;
pub mod postgres_reader;
pub mod queries;
mod query_history;
pub mod schema_version;
pub mod sessions;
pub mod source_connections;
pub mod spark;
pub mod stage_vending;
pub mod static_policy;
pub mod status;
pub mod store_grants;
pub mod tasks;

/// The engine database migrations of this crate, by the name
/// `catalog-stack/bootstrap.sh` records in `lakespace_engine.schema_migrations`
/// (`<crate>/<file>`). A drift test keeps it equal to `migrations/`.
pub const MIGRATIONS: &[&str] = &[
    "lakespace-gateway/0013_object_catalog.sql",
    "lakespace-gateway/0014_object_clock.sql",
    "lakespace-gateway/0015_object_schemas.sql",
    "lakespace-gateway/0016_streams.sql",
    "lakespace-gateway/0017_stream_batches.sql",
    "lakespace-gateway/0018_gateway_queries.sql",
    "lakespace-gateway/0019_tasks.sql",
    "lakespace-gateway/0020_task_graphs.sql",
    "lakespace-gateway/0021_dynamic_refresh.sql",
    "lakespace-gateway/0022_dynamic_refresh_mode.sql",
    "lakespace-gateway/0023_query_snapshots.sql",
    "lakespace-gateway/0024_merge_query_receipts.sql",
    "lakespace-gateway/0025_connections.sql",
    "lakespace-gateway/0026_query_statistics.sql",
    "lakespace-gateway/0027_stages.sql",
    "lakespace-gateway/0028_query_function_calls.sql",
    "lakespace-gateway/0029_pipes.sql",
    "lakespace-gateway/0030_functions.sql",
    "lakespace-gateway/0031_manual_task_runs.sql",
    "lakespace-gateway/0032_linked_databases.sql",
    "lakespace-gateway/0033_query_lineage.sql",
    "lakespace-gateway/0034_query_cpu_time.sql",
    "lakespace-gateway/0035_load_history.sql",
    "lakespace-gateway/0036_query_rows_produced.sql",
    "lakespace-gateway/0037_internal_databases.sql",
    "lakespace-gateway/0038_connection_scheme.sql",
    "lakespace-gateway/0039_internal_database_drop.sql",
];

pub use auth::{Authenticator, Principal};
pub use flight::FlightSqlGateway;
pub use sessions::{SessionFactory, Sessions};
