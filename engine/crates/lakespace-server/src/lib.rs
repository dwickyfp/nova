//! LakeSpace's public HTTP front door (backend roadmap BR0).
//!
//! `lakespace-server` is the one public HTTP origin behind the TLS edge. It
//! forwards every public application route to the FastAPI role that serves
//! it, the rest of the origin to the frontend image, and answers the
//! application's internal and management paths with 404 without forwarding
//! them. It holds no credential and makes no authorization decision yet: the
//! application keeps its own checks until BR1 moves identity
//! ([backend roadmap](../../../../docs/roadmap/BACKEND_RUST.md)).

pub mod config;
pub mod logger;
pub mod proxy;
pub mod routes;
pub mod server;
pub mod upstream;
