//! A LakeSpace cluster of separate worker processes, against the catalog
//! stack (`engine/catalog-stack/`). Every test needs the stack and is ignored:
//!
//! ```sh
//! cargo test --release -p lakespace-worker --test it -- --ignored --nocapture
//! ```

mod cluster;
