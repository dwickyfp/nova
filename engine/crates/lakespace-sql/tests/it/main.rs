//! Conformance, planner and session tests of lakespace-sql, linked into one
//! binary so the workspace links the stack once per crate. Each module was a
//! separate `tests/*.rs` file; select one with a name filter, e.g.
//! `cargo test -p lakespace-sql --test it ddl::`.

mod ai_functions;
mod analyze;
mod asof;
mod conformance_registry;
mod connections;
mod copy;
mod corpus;
mod ddl;
mod discovery;
mod distributed;
mod dml;
mod errors;
mod frontend;
mod grammar_reference;
mod linked;
mod listing;
mod ml_functions;
mod parameters;
mod pipes;
mod plan_shape;
mod planner;
mod policy;
mod procedures;
mod progress;
mod queries;
mod row_change;
mod schedule;
mod schemas;
mod session;
mod sql_functions;
mod stage_reads;
mod stages;
mod streams;
mod support;
mod travel;
mod try_cast_errors;
mod unload;
mod views;
