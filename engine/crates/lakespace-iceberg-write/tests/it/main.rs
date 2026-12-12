//! lakespace-iceberg-write integration tests, in one binary (each test binary
//! links the whole engine). Every test needs a stack and is `#[ignore]`d;
//! select one file's tests by module name:
//!
//! ```sh
//! cargo test -p lakespace-iceberg-write --test it -- --ignored --test-threads=1 compaction::
//! ```

mod alter;
mod ballista_scaling;
mod changes;
mod chaos;
mod clustering;
mod commit_gate;
mod commit_gate_contention;
mod compaction;
mod compaction_distributed;
mod compaction_schema;
mod conflicts;
mod deletes;
mod expire;
mod health;
mod intent_pg;
mod maintenance;
mod manifest_planning;
mod manifests;
mod merge;
mod merge_peak_rss;
mod migrations;
mod orphans;
mod overwrite_stream;
mod policy;
mod reader_pins;
mod recovery_sweep;
mod row_level;
mod scheduler;
mod snapshot_pin;
mod stats;
mod tokens;
mod ttl;
mod vended;
mod vended_contention;
mod write_amplification;
mod write_append;
mod write_columns;
mod write_distributed;
mod write_gate;
mod write_partitioned;
mod write_variant;
