//! LakeSpace SQL frontend (ADR-002).
//!
//! The public SQL language of the LakeSpace engine: errors, the dialect, the
//! parser, the admission validator and, in later changes, canonical function
//! names and the DataFusion planner hooks. It is not in the product path;
//! `backend/app/sql_frontend/` stays the owner of today's SQL until an
//! approved cutover (ADR-001 Q13).

pub mod analyze;
pub mod ast;
pub mod audit_text;
pub mod autopilot;
pub mod dialect;
pub mod error;
pub mod expression;
pub mod features;
pub mod functions;
pub mod joins;
pub mod legacy;
pub mod parser;
pub mod plan;
pub mod types;
pub mod validate;

pub use ast::ParsedStatement;
pub use dialect::LakeSpaceDialect;
pub use error::{CommitOutcome, ErrorCode, LakeSpaceError, Position, Retry};
pub use parser::{LakeSpaceParser, parse};
pub use validate::{ValidationContext, validate};
