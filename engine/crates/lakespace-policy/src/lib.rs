//! The LakeSpace policy engine (ADR-003 D1): roles, role grants, privileges, and
//! row access and masking policies, served to the planner as a
//! [`PolicyProvider`](lakespace_sql::plan::policy::PolicyProvider).
//!
//! [`Governance::load`] reads LakeSpace governance statements, such as the plan
//! the Ranger migration tool writes (ADR-003 D1.6); [`LakeSpacePolicy::compile`]
//! compiles its policies through the LakeSpace planner. The PostgreSQL policy
//! store (ADR-003 D1.2) will feed the same state once its schema is approved.
//! Nothing in the product uses this before the W5 cutover.

pub mod ownership;
pub mod provider;
pub mod store;

pub use provider::LakeSpacePolicy;
pub use store::{Governance, Object, ScopedKind, TableName};
