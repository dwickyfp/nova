//! Gateway tests, linked into one binary. Select a module with a name
//! filter, e.g. `cargo test -p nova-gateway --test it -- --ignored iceberg_stack::`.

mod assertion_vectors;
mod binary;
mod consume;
mod create_ownership;
mod flight_sql;
mod objects;
mod policy_store;
mod query_records;
