//! The Nova policy engine (ADR-003 D1): roles, role grants, privileges, and
//! row access and masking policies, served to the planner as a
//! [`PolicyProvider`](nova_sql::plan::policy::PolicyProvider).
//!
//! [`Governance::load`] reads Nova governance statements, such as the plan
//! the Ranger migration tool writes (ADR-003 D1.6); [`NovaPolicy::compile`]
//! compiles its policies through the Nova planner. The PostgreSQL policy
//! store (ADR-003 D1.2) will feed the same state once its schema is approved.
//! Nothing in the product uses this before the W5 cutover.

pub mod ownership;
pub mod provider;
pub mod store;

pub use provider::NovaPolicy;
pub use store::{Governance, Object, TableName};
