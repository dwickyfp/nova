//! The files `COPY INTO` loaded into a table (grammar/pipelines.md §2).
//!
//! Each `COPY INTO` snapshot names the files it loaded in its summary
//! ([`LOADED_FILES`]), written in the same commit as their rows, so the
//! record and the data land together or not at all. The table's load
//! history is the union of those names along the main branch's ancestry.
//!
//! The keys are opaque here: the session names each file by its stage,
//! path, size and ETag (`lakespace_sql::plan::copy::file_key`), so a file written
//! again under the same path is a new file. Keys hold no `,`. After
//! snapshots expire the history is incomplete;
//! [`LoadHistory::complete`] is then `false` and [`LoadHistory::since`]
//! gives the oldest snapshot still known, so a caller can refuse files whose
//! load status it cannot tell.

use std::collections::BTreeSet;

use iceberg::spec::{MAIN_BRANCH, TableMetadata};

/// Snapshot summary property: the keys of the files a `COPY INTO` loaded,
/// separated by `,`.
pub const LOADED_FILES: &str = "lakespace.copy.loaded-files";

/// What a table's snapshots say about the files loaded into it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LoadHistory {
    /// The keys of every file a retained snapshot loaded.
    pub loaded: BTreeSet<String>,
    /// Whether the main branch's ancestry is whole back to its first
    /// snapshot: no earlier snapshot has expired.
    pub complete: bool,
    /// The timestamp (ms) of the oldest retained snapshot of the ancestry,
    /// when there is one.
    pub since: Option<i64>,
}

/// The summary property that records `keys` as loaded.
pub fn marker<'a>(keys: impl IntoIterator<Item = &'a String>) -> (String, String) {
    let joined: Vec<&str> = keys.into_iter().map(String::as_str).collect();
    (LOADED_FILES.to_owned(), joined.join(","))
}

/// The load history of the main branch of `metadata`.
pub fn history(metadata: &TableMetadata) -> LoadHistory {
    history_at(
        metadata,
        metadata
            .snapshot_for_ref(MAIN_BRANCH)
            .map(|s| s.snapshot_id()),
    )
}

/// The load history of `snapshot` and its ancestors; empty and complete
/// for `None` (a table without snapshots).
pub fn history_at(metadata: &TableMetadata, snapshot: Option<i64>) -> LoadHistory {
    let mut h = LoadHistory {
        complete: true,
        ..Default::default()
    };
    let mut next = snapshot;
    while let Some(id) = next {
        let Some(snapshot) = metadata.snapshot_by_id(id) else {
            // The ancestry goes on past a snapshot that has expired.
            h.complete = false;
            break;
        };
        if let Some(keys) = snapshot.summary().additional_properties.get(LOADED_FILES) {
            h.loaded
                .extend(keys.split(',').filter(|k| !k.is_empty()).map(str::to_owned));
        }
        h.since = Some(snapshot.timestamp_ms());
        next = snapshot.parent_snapshot_id();
    }
    h
}

#[cfg(test)]
mod tests {
    use super::*;
    use iceberg::spec::{
        FormatVersion, NestedField, Operation, PrimitiveType, Schema, Snapshot, SnapshotReference,
        SnapshotRetention, Summary, TableMetadataBuilder, Type,
    };
    use std::collections::HashMap;

    fn metadata() -> TableMetadataBuilder {
        let schema = Schema::builder()
            .with_fields(vec![
                NestedField::optional(1, "n", Type::Primitive(PrimitiveType::Int)).into(),
            ])
            .build()
            .unwrap();
        TableMetadataBuilder::new(
            schema,
            iceberg::spec::PartitionSpec::unpartition_spec(),
            iceberg::spec::SortOrder::unsorted_order(),
            "memory://t".into(),
            FormatVersion::V2,
            HashMap::new(),
        )
        .unwrap()
    }

    fn snapshot(id: i64, parent: Option<i64>, keys: Option<&str>) -> Snapshot {
        let mut props = HashMap::new();
        if let Some(k) = keys {
            props.insert(LOADED_FILES.to_owned(), k.to_owned());
        }
        Snapshot::builder()
            .with_snapshot_id(id)
            .with_parent_snapshot_id(parent)
            .with_sequence_number(id)
            .with_timestamp_ms(1_000 * id)
            .with_manifest_list(format!("memory://t/m{id}.avro"))
            .with_schema_id(0)
            .with_summary(Summary {
                operation: Operation::Append,
                additional_properties: props,
            })
            .build()
    }

    fn main(id: i64) -> SnapshotReference {
        SnapshotReference::new(
            id,
            SnapshotRetention::Branch {
                min_snapshots_to_keep: None,
                max_snapshot_age_ms: None,
                max_ref_age_ms: None,
            },
        )
    }

    #[test]
    fn the_history_is_every_load_along_main() {
        let empty = metadata().build().unwrap().metadata;
        assert_eq!(
            history(&empty),
            LoadHistory {
                loaded: BTreeSet::new(),
                complete: true,
                since: None
            }
        );
        let md = metadata()
            .add_snapshot(snapshot(1, None, Some("a,b")))
            .unwrap()
            .add_snapshot(snapshot(2, Some(1), None))
            .unwrap()
            .add_snapshot(snapshot(3, Some(2), Some("c")))
            .unwrap()
            .set_ref(MAIN_BRANCH, main(3))
            .unwrap()
            .build()
            .unwrap()
            .metadata;
        let h = history(&md);
        assert_eq!(
            h.loaded,
            ["a", "b", "c"].map(String::from).into_iter().collect()
        );
        // An earlier snapshot's history holds only what was loaded up to it.
        let at = history_at(&md, Some(2));
        assert_eq!(
            at.loaded,
            ["a", "b"].map(String::from).into_iter().collect()
        );
        assert!(at.complete);
        assert!(h.complete);
        assert_eq!(h.since, Some(1_000));
        let (key, value) = marker(&h.loaded);
        assert_eq!((key.as_str(), value.as_str()), (LOADED_FILES, "a,b,c"));
    }

    #[test]
    fn an_expired_parent_makes_the_history_incomplete() {
        let md = metadata()
            .add_snapshot(snapshot(5, Some(4), Some("e")))
            .unwrap()
            .set_ref(MAIN_BRANCH, main(5))
            .unwrap()
            .build()
            .unwrap()
            .metadata;
        let h = history(&md);
        assert!(!h.complete);
        assert_eq!(h.since, Some(5_000));
        assert!(h.loaded.contains("e"));
    }
}
