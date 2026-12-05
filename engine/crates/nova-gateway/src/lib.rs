//! The Nova engine gateway (ADR-003 D2): client protocols over Nova SQL
//! sessions.
//!
//! Every protocol is an entry point to the same session model: a signed-in
//! user, exactly one active role, and a [`NovaSession`] that runs each
//! statement through the Nova pipeline (parser, validator, planner, policy).
//! No protocol is a side door.
//!
//! - [`auth`]: who may sign in. The PostgreSQL user store (ADR-003 D3) plugs
//!   in behind [`Authenticator`].
//! - [`sessions`]: signed-in sessions, keyed by an opaque bearer token that
//!   expires.
//! - [`flight`]: the Flight SQL endpoint.
//! - [`spark`]: the Spark Connect endpoint for internal notebooks (M7-S0).
//! - [`status`]: Nova errors as gRPC statuses, with the structured fields in
//!   metadata.
//! - [`metrics`] and [`audit`]: Prometheus counters on a loopback endpoint,
//!   and one structured audit record per sign-in, statement and session
//!   close.
//! - [`config`] and [`static_policy`]: the `nova-gateway` process's
//!   configuration file and the static policy it serves until the Nova
//!   policy store (W3).
//!
//! [`NovaSession`]: nova_sql::plan::NovaSession

pub mod assertion;
pub mod audit;
pub mod auth;
pub mod cancel;
pub mod config;
pub mod connection;
pub mod consume;
pub mod coordinator;
pub mod dynamic_refresh;
pub mod flight;
pub mod iceberg_source;
pub mod inspector;
mod merge_receipt;
pub mod metrics;
pub mod objects;
pub mod ownership;
pub mod pg_tls;
pub mod policy_store;
pub mod pools;
pub mod queries;
mod query_history;
pub mod schema_version;
pub mod sessions;
pub mod source_connections;
pub mod spark;
pub mod static_policy;
pub mod status;
pub mod tasks;

/// The engine database migrations of this crate, by the name
/// `catalog-stack/bootstrap.sh` records in `nova_engine.schema_migrations`
/// (`<crate>/<file>`). A drift test keeps it equal to `migrations/`.
pub const MIGRATIONS: &[&str] = &[
    "nova-gateway/0013_object_catalog.sql",
    "nova-gateway/0014_object_clock.sql",
    "nova-gateway/0015_object_schemas.sql",
    "nova-gateway/0016_streams.sql",
    "nova-gateway/0017_stream_batches.sql",
    "nova-gateway/0018_gateway_queries.sql",
    "nova-gateway/0019_tasks.sql",
    "nova-gateway/0020_task_graphs.sql",
    "nova-gateway/0021_dynamic_refresh.sql",
    "nova-gateway/0022_dynamic_refresh_mode.sql",
    "nova-gateway/0023_query_snapshots.sql",
    "nova-gateway/0024_merge_query_receipts.sql",
    "nova-gateway/0025_connections.sql",
    "nova-gateway/0026_query_statistics.sql",
];

pub use auth::{Authenticator, Principal};
pub use flight::FlightSqlGateway;
pub use sessions::{SessionFactory, Sessions};
