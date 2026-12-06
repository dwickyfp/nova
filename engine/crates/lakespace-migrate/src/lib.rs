//! StarRocks to LakeSpace Iceberg v3 table migration (ADR-003 D4), without
//! running StarRocks.
//!
//! - [`ddl`] reads a table's `SHOW CREATE TABLE` text from the export.
//! - [`mapping`] maps it to LakeSpace columns exactly, or reports why not.
//! - [`export`] reads the export directory and its Parquet files.
//! - [`target`] reads the migrated Iceberg tables with LakeSpace's scan.
//! - [`digest`] compares both by row count and an order-independent content
//!   digest.
//! - [`verify`] runs a plan or a verification into one report.
//! - [`load`] writes the export into its empty targets, once and repeatably.
//! - [`views`] translates views and materialized views to LakeSpace views and
//!   dynamic tables, reports what needs an owner, and creates the rest
//!   through the gateway as their owner.
//!
//! Cutover tooling for wave W5: nothing here is in the product path. Only
//! `load` writes, only into empty target tables, and `views` creates
//! objects only through the gateway; nothing deletes or replaces anything.

pub mod ddl;
pub mod digest;
pub mod export;
pub mod load;
pub mod mapping;
pub mod target;
pub mod tasks;
pub mod verify;
pub mod views;
