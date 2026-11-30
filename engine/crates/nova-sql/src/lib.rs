//! Nova SQL frontend (ADR-002).
//!
//! The public SQL language of the Nova engine: errors, and in later changes
//! the dialect, parser, admission validator, canonical type and function
//! names and the DataFusion planner hooks. It is not in the product path;
//! `backend/app/sql_frontend/` stays the owner of today's SQL until an
//! approved cutover (ADR-001 Q13).

pub mod error;

pub use error::{CommitOutcome, ErrorCode, NovaError, Position, Retry};
