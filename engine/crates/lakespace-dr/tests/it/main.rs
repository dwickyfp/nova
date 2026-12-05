//! lakespace-dr integration tests.

mod drill;
#[cfg(target_os = "linux")]
mod independent_copy;
mod ingestion_replay;
mod postgres_service_loss;
mod service_loss;
mod warehouse_service_loss;
