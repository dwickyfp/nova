//! DR-004 evidence from the saved PG cursor/receipt and the main branches
//! in the saved catalog. Verification has no write or replay path.

use std::collections::{BTreeMap, BTreeSet};

use iceberg::spec::TableMetadata;
use lakespace_gateway::consume::MARKER;
use lakespace_iceberg::legacy;
use lakespace_iceberg_write::producer::TXN_PROPERTY;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::checkpoint::{Reader, Scope};
use crate::{Result, fail};

#[derive(Debug, PartialEq, Clone, Deserialize, Serialize)]
struct Cursor {
    stream_id: String,
    source_table_uuid: String,
    source_name: Option<String>,
    source_live: bool,
    offset_snapshot_id: Option<i64>,
    initial_rows: bool,
    revision: i64,
}

#[derive(Debug, PartialEq, Clone, Deserialize, Serialize)]
struct Batch {
    batch_id: String,
    stream_id: String,
    stream_revision: i64,
    start_snapshot_id: Option<i64>,
    end_snapshot_id: Option<i64>,
    sink_table_uuid: String,
    sink_txn_id: Option<String>,
    txn_state: Option<String>,
    committed_snapshot_id: Option<i64>,
    undispatched_abort: bool,
    state: String,
}

#[derive(Debug, PartialEq, Clone, Default)]
pub(crate) struct Streams {
    cursors: Vec<Cursor>,
    batches: Vec<Batch>,
}

async fn records<T: serde::de::DeserializeOwned>(reader: &Reader<'_>, sql: &str) -> Result<Vec<T>> {
    reader
        .rows(sql)
        .await?
        .into_iter()
        .map(|row| {
            row.first()
                .and_then(|text| serde_json::from_str(text).ok())
                .ok_or_else(|| fail("the stream recovery inventory could not be read"))
        })
        .collect()
}

impl Streams {
    pub(crate) async fn read(reader: &Reader<'_>) -> Result<Self> {
        let cursors = records(reader, "SELECT row_to_json(c) FROM (
            SELECT s.stream_id, s.source_table_uuid, src.schema_name || '.' || src.object_name AS source_name,
                coalesce(src.dropped_at IS NULL AND src.table_uuid = s.source_table_uuid, false) AS source_live,
                s.offset_snapshot_id, s.initial_rows, s.revision
            FROM lakespace_engine.engine_streams s
            JOIN lakespace_engine.engine_objects o ON o.object_id = s.stream_id
            LEFT JOIN lakespace_engine.engine_objects src ON src.object_id = s.source_id
            WHERE o.dropped_at IS NULL ORDER BY s.stream_id) c").await?;
        let batches = records(
            reader,
            "SELECT row_to_json(b) FROM (
            SELECT batch_id, stream_id, stream_revision, start_snapshot_id, end_snapshot_id,
                   sink_table_uuid, sink_txn_id, b.state, w.state AS txn_state, (w.body->>'committed_snapshot_id')::bigint AS committed_snapshot_id,
                   coalesce(w.state = 'ABORTED' AND w.body->'attempts' = '[]'::jsonb AND
                            w.body->'committed_snapshot_id' = 'null'::jsonb, false) AS undispatched_abort
            FROM lakespace_engine.engine_stream_batches b
            LEFT JOIN lakespace_engine.write_intents w ON w.txn_id = b.sink_txn_id
            ORDER BY stream_id, stream_revision, batch_id) b",
        )
        .await?;
        Ok(Self { cursors, batches })
    }

    pub(crate) fn verify(&self, scope: &Scope, tables: &BTreeMap<String, History>) -> Findings {
        let mut result = Findings::default();
        let mut markers = BTreeMap::new();
        for (uuid, table) in tables {
            for (batch, txn, snapshot) in &table.markers {
                if markers
                    .insert(batch.as_str(), (uuid, txn.as_str(), *snapshot))
                    .is_some()
                {
                    result
                        .issues
                        .push(format!("batch {batch}: repeated sink marker"));
                }
            }
        }
        // A scoped sink also brings its source cursor into the verification.
        let dependencies: BTreeSet<_> = self
            .batches
            .iter()
            .filter(|b| {
                tables.contains_key(&b.sink_table_uuid) || markers.contains_key(b.batch_id.as_str())
            })
            .map(|b| &b.stream_id)
            .collect();
        let mut active = BTreeMap::new();
        for cursor in &self.cursors {
            if !(scope.namespaces.is_empty() && scope.tables.is_empty()
                || cursor
                    .source_name
                    .as_ref()
                    .is_some_and(|n| scope.contains(n))
                || tables.contains_key(&cursor.source_table_uuid)
                || dependencies.contains(&cursor.stream_id))
            {
                continue;
            }
            let valid_offset = cursor.source_live
                && tables.get(&cursor.source_table_uuid).is_some_and(|source| {
                    cursor
                        .offset_snapshot_id
                        .map_or(!source.missing_parent, |id| source.snapshots.contains(&id))
                });
            if !valid_offset {
                result.issues.push(format!(
                    "stream {}: source binding or cursor is absent from the retained main branch",
                    cursor.stream_id
                ));
            }
            active.insert(&cursor.stream_id, cursor);
            let mut row = json!(cursor);
            // Retain the offset status exposed by the v2 manifest.
            row["status"] = if valid_offset { "ok" } else { "ahead" }.into();
            result.cursors.push(row);
        }
        let mut previous: BTreeMap<&str, &Batch> = BTreeMap::new();
        for batch in &self.batches {
            let marker = markers.remove(batch.batch_id.as_str());
            let live = active.contains_key(&batch.stream_id);
            if !live && marker.is_none() {
                continue;
            }
            result.batches.push(json!(batch));
            let matched = marker.is_some_and(|(sink, txn, snapshot)| {
                sink == &batch.sink_table_uuid
                    && batch.sink_txn_id.as_deref() == Some(txn)
                    && Some(snapshot) == batch.committed_snapshot_id
            });
            let consistent = match batch.state.as_str() {
                "DONE" if batch.undispatched_abort => {
                    marker.is_none() && tables.contains_key(&batch.sink_table_uuid)
                }
                "DONE" => {
                    matched && matches!(batch.txn_state.as_deref(), Some("COMMITTED" | "DONE"))
                }
                "ABORTED" => marker.is_none(),
                _ => false,
            };
            if !consistent {
                result.issues.push(format!(
                    "batch {}: {} receipt and sink commit require reconciliation",
                    batch.batch_id, batch.state
                ));
            }
            if live && batch.state == "DONE" {
                let prior = previous.insert(&batch.stream_id, batch);
                let follows = prior.map_or(batch.stream_revision == 1, |p| {
                    p.stream_revision.checked_add(1) == Some(batch.stream_revision)
                        && p.end_snapshot_id == batch.start_snapshot_id
                });
                if !follows {
                    result.issues.push(format!(
                        "batch {}: gap in completed stream ranges",
                        batch.batch_id
                    ));
                }
            }
        }
        for (id, cursor) in active {
            let aligned = previous.get(id.as_str()).map_or(cursor.revision == 1, |b| {
                b.stream_revision.checked_add(1) == Some(cursor.revision)
                    && b.end_snapshot_id == cursor.offset_snapshot_id
                    && !cursor.initial_rows
            });
            if !aligned {
                result.issues.push(format!(
                    "stream {id}: cursor differs from its last completed range"
                ));
            }
        }
        for batch in markers.keys() {
            result.issues.push(format!(
                "batch {batch}: sink marker has no restored receipt"
            ));
        }
        result
    }
}

#[derive(Debug, Default, PartialEq, Clone)]
pub(crate) struct History {
    snapshots: BTreeSet<i64>,
    missing_parent: bool,
    markers: Vec<(String, String, i64)>,
}

impl History {
    pub(crate) fn from_metadata(metadata: &TableMetadata) -> Result<Self> {
        let mut history = Self::default();
        let mut current = metadata.current_snapshot();
        while let Some(snapshot) = current {
            if !history.snapshots.insert(snapshot.snapshot_id()) {
                return Err(fail("the table has a cycle in its snapshot ancestry"));
            }
            let props = &snapshot.summary().additional_properties;
            if let Some(ids) = legacy::get(props, MARKER) {
                let txn = legacy::get(props, TXN_PROPERTY)
                    .ok_or_else(|| fail("a stream sink marker has no transaction"))?;
                for id in ids.split(',') {
                    let id = uuid::Uuid::parse_str(id)
                        .map_err(|_| fail("a sink snapshot has an invalid stream batch ID"))?;
                    history
                        .markers
                        .push((id.to_string(), txn.clone(), snapshot.snapshot_id()));
                }
            }
            let parent = snapshot.parent_snapshot_id();
            current = parent.and_then(|id| metadata.snapshot_by_id(id));
            history.missing_parent = parent.is_some() && current.is_none();
        }
        Ok(history)
    }
}

#[derive(Debug, Default, PartialEq)]
pub(crate) struct Findings {
    pub(crate) cursors: Vec<Value>,
    pub(crate) batches: Vec<Value>,
    pub(crate) issues: Vec<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retained_but_wrong_cursor_and_missing_source_are_held() {
        let mut state = Streams {
            cursors: vec![Cursor {
                stream_id: "stream".into(),
                source_name: Some("ns.source".into()),
                source_table_uuid: "source".into(),
                source_live: true,
                initial_rows: false,
                offset_snapshot_id: Some(10),
                revision: 2,
            }],
            batches: vec![Batch {
                batch_id: "batch".into(),
                stream_id: "stream".into(),
                stream_revision: 1,
                start_snapshot_id: Some(10),
                end_snapshot_id: Some(20),
                sink_table_uuid: "sink".into(),
                sink_txn_id: Some("txn".into()),
                txn_state: Some("DONE".into()),
                committed_snapshot_id: Some(30),
                undispatched_abort: false,
                state: "DONE".into(),
            }],
        };
        let mut tables = BTreeMap::from([
            (
                "source".into(),
                History {
                    snapshots: [10, 20].into(),
                    ..Default::default()
                },
            ),
            (
                "sink".into(),
                History {
                    markers: vec![("batch".into(), "txn".into(), 30)],
                    ..Default::default()
                },
            ),
        ]);
        let scope = Scope::default();
        assert_eq!(state.verify(&scope, &tables).issues.len(), 1);
        state.cursors[0].offset_snapshot_id = Some(20);
        assert!(state.verify(&scope, &tables).issues.is_empty());
        state.batches[0].committed_snapshot_id = Some(99);
        assert_eq!(state.verify(&scope, &tables).issues.len(), 1);
        state.batches[0].committed_snapshot_id = Some(30);
        tables.remove("source");
        assert_eq!(state.verify(&scope, &tables).issues.len(), 1);
    }
}
