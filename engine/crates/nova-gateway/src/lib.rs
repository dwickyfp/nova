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
pub mod consume;
pub mod coordinator;
pub mod flight;
pub mod iceberg_source;
pub mod inspector;
pub mod metrics;
pub mod objects;
pub mod ownership;
pub mod pg_tls;
pub mod policy_store;
pub mod pools;
pub mod queries;
pub mod sessions;
pub mod static_policy;
pub mod status;
pub mod tasks;

pub use auth::{Authenticator, Principal};
pub use flight::FlightSqlGateway;
pub use sessions::{SessionFactory, Sessions};
