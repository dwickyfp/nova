//! Gateway tests, linked into one binary. Select a module with a name
//! filter, e.g. `cargo test -p lakespace-gateway --test it -- --ignored iceberg_stack::`.

mod assertion_vectors;
mod binary;
mod consume;
mod create_ownership;
mod flight_sql;
mod migrations;
mod objects;
mod policy_store;
mod query_records;
mod schema_version;
