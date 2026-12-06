//! Integration tests of `lakespace-migrate`. Everything runs on local files: an
//! export written as Parquet and Iceberg v3 tables in a local warehouse. No
//! StarRocks and no stack.

mod cli;
mod ddl;
mod digest;
mod load;
mod mapping;
mod rehearsal;
mod support;
mod tasks;
mod verify;
mod views;
