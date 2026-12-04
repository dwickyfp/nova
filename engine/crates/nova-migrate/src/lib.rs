//! StarRocks to Nova Iceberg v3 table migration (ADR-003 D4), without
//! running StarRocks.
//!
//! - [`ddl`] reads a table's `SHOW CREATE TABLE` text from the export.
//! - [`mapping`] maps it to Nova columns exactly, or reports why not.
//! - [`export`] reads the export directory and its Parquet files.
//! - [`target`] reads the migrated Iceberg tables with Nova's scan.
//! - [`digest`] compares both by row count and an order-independent content
//!   digest.
//! - [`verify`] runs a plan or a verification into one report.
//! - [`load`] writes the export into its empty targets, once and repeatably.
//!
//! Cutover tooling for wave W5: nothing here is in the product path. Only
//! `load` writes, and only into empty target tables; nothing deletes a
//! source.

pub mod ddl;
pub mod digest;
pub mod export;
pub mod load;
pub mod mapping;
pub mod target;
pub mod verify;
