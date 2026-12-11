//! Streams in the session (grammar/pipelines.md §4): the frontend half of
//! NSQL-STRM-001, NSQL-STRM-003, NSQL-STRM-004, NSQL-STRM-005 and
//! NSQL-STRM-006. The hook here keeps streams and a change log in memory and
//! answers reads the way the gateway's Iceberg hook does; the gateway's
//! catalog-stack test reads real change-tracked tables.
//!
//! The session's part: `CREATE | DROP | ALTER STREAM`, `SHOW STREAMS` and
//! `DESCRIBE STREAM` reach the hook with the right properties and grants,
//! reading never moves the offset, every event is filtered and masked by the
//! source's policy, and a stale stream or one whose source was dropped is
//! `LAKESPACE_STREAM_STALE`. An `INSERT` that reads a stream hands the hook the
//! range it read (the session half of NSQL-STRM-002); the hook here moves
//! the offset as the gateway's does, only once the rows are written.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use arrow::array::{ArrayRef, BooleanArray, Int32Array, Int64Array, RecordBatch, StringArray};
use arrow::datatypes::{DataType, Field, Schema};
use arrow::util::display::{ArrayFormatter, FormatOptions};
use async_trait::async_trait;
use datafusion::common::{ScalarValue, TableReference};
use datafusion::datasource::MemTable;
use datafusion::execution::SendableRecordBatchStream;
use datafusion::prelude::{col, lit};
use futures::StreamExt;
use lakespace_sql::ErrorCode;
use lakespace_sql::error::{LakeSpaceError, Result};
use lakespace_sql::plan::LakeSpaceSession;
use lakespace_sql::plan::ddl::{Created, NewTable, TableChange, TableDdl};
use lakespace_sql::plan::dml::{InsertColumn, TableWrite};
use lakespace_sql::plan::policy::{PolicyProvider, Privilege, Securable, TablePolicy};
use lakespace_sql::plan::streams::{
    ConsumedStream, NewStream, StreamDefinition, StreamMode, StreamRows, StreamStatus,
};
use lakespace_sql::plan::travel::TravelPoint;

const EMP: &str = "lakespace.public.emp";
const SINK: &str = "lakespace.public.sink";

/// `owner` reads everything and may create, alter, drop, insert and
/// delete; `analyst` may insert, and reads `emp` through a row filter and
/// a mask, and the streams;
/// `nostream` reads `emp` but no stream; `nosource` reads the streams but
/// not `emp`; `masked` has a mask on a stream.
#[derive(Debug)]
struct Grants;

impl PolicyProvider for Grants {
    fn table_policy(&self, table: &TableReference, role: &str) -> Result<TablePolicy> {
        let source = table.table() == "emp";
        match (role, source) {
            ("owner", _) => Ok(TablePolicy::default()),
            ("analyst", true) => Ok(TablePolicy {
                row_filter: Some(col("dept").eq(lit("eng"))),
                column_masks: vec![("salary".into(), lit(ScalarValue::Null))],
                bound: vec![],
            }),
            ("analyst", false) | ("nosource", false) | ("nostream", true) => {
                Ok(TablePolicy::default())
            }
            ("masked", true) => Ok(TablePolicy::default()),
            ("masked", false) => Ok(TablePolicy {
                row_filter: None,
                column_masks: vec![("name".into(), lit("***"))],
                bound: vec![],
            }),
            _ => Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                format!("role {role} cannot read {table}"),
            )),
        }
    }

    fn may_activate(&self, _: &str, _: &str) -> Result<bool> {
        Ok(false)
    }

    fn revision(&self) -> Result<String> {
        Ok("r".into())
    }

    fn may(&self, role: &str, privilege: Privilege, _: &Securable) -> Result<bool> {
        Ok(match role {
            "owner" => true,
            "analyst" => privilege == Privilege::Insert,
            _ => false,
        })
    }
}

/// One change event of `emp`.
#[derive(Debug, Clone)]
struct Event {
    dept: &'static str,
    name: &'static str,
    salary: i32,
    action: &'static str,
    is_update: bool,
    row_id: i64,
    /// The snapshot that made the change.
    snapshot: i64,
}

#[derive(Debug, Clone)]
struct StoredStream {
    id: String,
    new: NewStream,
    /// The source's object ID; `None` once it was dropped.
    source: Option<String>,
    offset: i64,
    revision: i64,
}

/// The object catalog and `emp`'s history, in memory.
#[derive(Debug, Default)]
struct Catalog {
    /// Tables by full name.
    tables: HashMap<String, String>,
    streams: HashMap<String, StoredStream>,
    /// `emp`'s rows at snapshot 1.
    rows_at_1: Vec<Event>,
    /// Changes after snapshot 1.
    log: Vec<Event>,
    /// The current snapshot.
    head: i64,
    /// The oldest snapshot still in history.
    oldest: i64,
    /// `stream_rows` calls, to show reads call nothing else.
    reads: usize,
    /// The rows written to `sink`, `|`-joined.
    sink: Vec<String>,
    /// The ranges each `INSERT` consumed.
    consumed: Vec<Consumed>,
}

/// The ranges one `INSERT` consumed: stream ID, offset, through.
type Consumed = Vec<(String, Option<i64>, Option<i64>)>;

#[derive(Debug, Default)]
struct Store(Mutex<Catalog>);

fn event(dept: &'static str, name: &'static str, salary: i32, action: &'static str) -> Event {
    Event {
        dept,
        name,
        salary,
        action,
        is_update: false,
        row_id: 0,
        snapshot: 0,
    }
}

impl Store {
    /// `emp` at snapshot 1: ana (eng), bo (eng), cy (ops).
    fn new() -> Arc<Self> {
        let s = Self::default();
        {
            let mut c = s.0.lock().unwrap();
            c.tables.insert(EMP.into(), "t1".into());
            c.rows_at_1 = vec![
                event("eng", "ana", 300, "INSERT"),
                event("eng", "bo", 200, "INSERT"),
                event("ops", "cy", 100, "INSERT"),
            ];
            for (i, e) in c.rows_at_1.iter_mut().enumerate() {
                e.row_id = i as i64;
                e.snapshot = 1;
            }
            c.head = 1;
            c.oldest = 1;
        }
        Arc::new(s)
    }

    /// Commits `events` as one snapshot.
    fn commit(&self, events: Vec<Event>) {
        let mut c = self.0.lock().unwrap();
        c.head += 1;
        let snapshot = c.head;
        c.log
            .extend(events.into_iter().map(|e| Event { snapshot, ..e }));
    }

    /// Snapshot 2 inserts dee; snapshot 3 raises bo, deletes cy and
    /// inserts eve (ops).
    fn two_commits(&self) {
        self.commit(vec![Event {
            row_id: 3,
            ..event("eng", "dee", 400, "INSERT")
        }]);
        let update = |action| Event {
            is_update: true,
            row_id: 1,
            ..event(
                "eng",
                "bo",
                if action == "DELETE" { 200 } else { 250 },
                action,
            )
        };
        self.commit(vec![
            update("DELETE"),
            update("INSERT"),
            Event {
                row_id: 2,
                ..event("ops", "cy", 100, "DELETE")
            },
            Event {
                row_id: 4,
                ..event("ops", "eve", 500, "INSERT")
            },
        ]);
    }

    fn offset(&self, stream: &str) -> i64 {
        self.0.lock().unwrap().streams[stream].offset
    }

    fn reads(&self) -> usize {
        self.0.lock().unwrap().reads
    }

    fn consumed(&self) -> Vec<Consumed> {
        self.0.lock().unwrap().consumed.clone()
    }

    fn sink(&self) -> Vec<String> {
        self.0.lock().unwrap().sink.clone()
    }
}

fn not_found(what: &str) -> LakeSpaceError {
    LakeSpaceError::new(ErrorCode::ObjectNotFound, format!("{what} does not exist"))
}

fn parts(name: &str) -> TableReference {
    let p: Vec<&str> = name.split('.').collect();
    TableReference::full(p[0], p[1], p[2])
}

/// `emp`'s columns, then the event columns.
fn events_table(events: &[Event]) -> Arc<MemTable> {
    let schema = Arc::new(Schema::new(vec![
        Field::new("dept", DataType::Utf8, false),
        Field::new("name", DataType::Utf8, false),
        Field::new("salary", DataType::Int32, false),
        Field::new("lakespace$action", DataType::Utf8, false),
        Field::new("lakespace$is_update", DataType::Boolean, false),
        Field::new("lakespace$row_id", DataType::Int64, false),
        Field::new("lakespace$commit_sequence", DataType::Int64, false),
    ]));
    let text = |f: fn(&Event) -> &'static str| -> ArrayRef {
        Arc::new(StringArray::from(events.iter().map(f).collect::<Vec<_>>()))
    };
    let cols: Vec<ArrayRef> = vec![
        text(|e| e.dept),
        text(|e| e.name),
        Arc::new(Int32Array::from(
            events.iter().map(|e| e.salary).collect::<Vec<_>>(),
        )),
        text(|e| e.action),
        Arc::new(BooleanArray::from(
            events.iter().map(|e| e.is_update).collect::<Vec<_>>(),
        )),
        Arc::new(Int64Array::from(
            events.iter().map(|e| e.row_id).collect::<Vec<_>>(),
        )),
        Arc::new(Int64Array::from(
            events.iter().map(|e| e.snapshot).collect::<Vec<_>>(),
        )),
    ];
    let batch = RecordBatch::try_new(schema.clone(), cols).unwrap();
    Arc::new(MemTable::try_new(schema, vec![vec![batch]]).unwrap())
}

#[async_trait]
impl TableDdl for Store {
    async fn create_table(&self, _: &TableReference, _: &NewTable) -> Result<Created> {
        unreachable!()
    }

    async fn alter_table(&self, _: &TableReference, _: &TableChange) -> Result<()> {
        unreachable!()
    }

    /// Dropping `emp` leaves its streams without a source.
    async fn drop_table(&self, table: &TableReference, _: bool) -> Result<()> {
        let mut c = self.0.lock().unwrap();
        let id = c
            .tables
            .remove(&table.to_string())
            .ok_or_else(|| not_found("table"))?;
        for s in c.streams.values_mut() {
            if s.source.as_deref() == Some(id.as_str()) {
                s.source = None;
            }
        }
        Ok(())
    }

    async fn create_stream(
        &self,
        stream: &TableReference,
        new: &NewStream,
        replace: bool,
    ) -> Result<()> {
        let mut c = self.0.lock().unwrap();
        let name = stream.to_string();
        if c.streams.contains_key(&name) && !replace {
            return Err(LakeSpaceError::new(ErrorCode::ObjectExists, "exists"));
        }
        let source = c
            .tables
            .get(&new.source.to_string())
            .cloned()
            .ok_or_else(|| not_found("source"))?;
        let offset = match new.at {
            Some(TravelPoint::Snapshot(s)) => s,
            Some(TravelPoint::Instant(_)) => unreachable!(),
            None => c.head,
        };
        let id = format!("s{}", c.streams.len() + 1);
        c.streams.insert(
            name,
            StoredStream {
                id,
                new: new.clone(),
                source: Some(source),
                offset,
                revision: 1,
            },
        );
        Ok(())
    }

    async fn stream(&self, name: &TableReference) -> Result<Option<StreamDefinition>> {
        let c = self.0.lock().unwrap();
        let Some(s) = c.streams.get(&name.to_string()) else {
            return Ok(None);
        };
        let source = s.source.as_ref().and_then(|id| {
            c.tables
                .iter()
                .find(|(_, i)| *i == id)
                .map(|(n, _)| parts(n))
        });
        Ok(Some(StreamDefinition {
            id: s.id.clone(),
            name: name.clone(),
            source,
            mode: s.new.mode,
            initial_rows: s.new.initial_rows,
            offset: Some(s.offset),
            revision: s.revision,
        }))
    }

    async fn stream_rows(&self, stream: &StreamDefinition) -> Result<StreamRows> {
        let mut c = self.0.lock().unwrap();
        c.reads += 1;
        let offset = stream.offset.unwrap();
        if offset < c.oldest {
            return Err(LakeSpaceError::new(
                ErrorCode::StreamStale,
                format!("the history of {} after its offset expired", stream.name),
            ));
        }
        let mut events = vec![];
        if stream.initial_rows {
            events.extend(c.rows_at_1.iter().cloned());
        }
        events.extend(c.log.iter().filter(|e| e.snapshot > offset).cloned());
        if stream.mode == StreamMode::AppendOnly {
            events.retain(|e| e.action == "INSERT" && !e.is_update);
        }
        Ok(StreamRows {
            rows: events_table(&events),
            through: Some(c.head),
        })
    }

    async fn stream_status(
        &self,
        database: &str,
        name: Option<&TableReference>,
    ) -> Result<Vec<StreamStatus>> {
        let c = self.0.lock().unwrap();
        let mut out = vec![];
        for (n, s) in &c.streams {
            let reference = parts(n);
            if reference.catalog() != Some(database) || name.is_some_and(|w| *w != reference) {
                continue;
            }
            let (state, reason) = if s.source.is_none() {
                (
                    "BROKEN_SOURCE",
                    Some("the source table was dropped".to_owned()),
                )
            } else if s.offset < c.oldest {
                ("STALE", Some("history after the offset expired".to_owned()))
            } else {
                ("ACTIVE", None)
            };
            out.push(StreamStatus {
                name: reference,
                source: s.source.as_ref().map(|_| parts(EMP)),
                mode: s.new.mode,
                initial_rows: s.new.initial_rows,
                offset: Some(s.offset),
                state: state.into(),
                reason,
                current_snapshot: Some(c.head),
                pending_commits: Some(c.head - s.offset),
                owner_role: s.new.owner_role.clone(),
                created_at: None,
                comment: s.new.comment.clone(),
            });
        }
        out.sort_by_key(|s| s.name.to_string());
        Ok(out)
    }

    async fn drop_stream(&self, stream: &TableReference) -> Result<()> {
        let mut c = self.0.lock().unwrap();
        c.streams
            .remove(&stream.to_string())
            .map(|_| ())
            .ok_or_else(|| not_found("stream"))
    }

    async fn comment_stream(&self, stream: &TableReference, comment: Option<String>) -> Result<()> {
        let mut c = self.0.lock().unwrap();
        let s = c
            .streams
            .get_mut(&stream.to_string())
            .ok_or_else(|| not_found("stream"))?;
        s.new.comment = comment;
        Ok(())
    }
}

/// `sink (dept VARCHAR NOT NULL, name VARCHAR, salary INT)`. A write that
/// fails moves no offset; one that succeeds, or writes nothing, moves each
/// consumed stream's offset to the end of its range, as a compare-and-swap
/// on the revision it was read at.
#[async_trait]
impl TableWrite for Store {
    async fn insert_target(&self, table: &TableReference) -> Result<Option<Vec<InsertColumn>>> {
        if table.to_string() != SINK {
            return Ok(None);
        }
        let column = |name: &str, data_type, nullable| InsertColumn {
            name: name.into(),
            data_type,
            nullable,
            has_default: false,
            write_default: None,
            extension: Default::default(),
        };
        Ok(Some(vec![
            column("dept", DataType::Utf8, false),
            column("name", DataType::Utf8, true),
            column("salary", DataType::Int32, true),
        ]))
    }

    async fn insert(
        &self,
        _: &TableReference,
        overwrite: bool,
        mut rows: SendableRecordBatchStream,
        consumes: &[ConsumedStream],
    ) -> Result<u64> {
        assert!(!overwrite || consumes.is_empty());
        let mut written = vec![];
        while let Some(b) = rows.next().await {
            let b =
                b.map_err(|e| LakeSpaceError::new(ErrorCode::ConstraintViolation, e.to_string()))?;
            let options = FormatOptions::default().with_null("NULL");
            let fmts: Vec<_> = b
                .columns()
                .iter()
                .map(|c| ArrayFormatter::try_new(c.as_ref(), &options).unwrap())
                .collect();
            for r in 0..b.num_rows() {
                written.push(
                    fmts.iter()
                        .map(|f| f.value(r).to_string())
                        .collect::<Vec<_>>()
                        .join("|"),
                );
            }
        }
        let mut c = self.0.lock().unwrap();
        for consumed in consumes {
            let s = c
                .streams
                .values_mut()
                .find(|s| s.id == consumed.stream.id)
                .unwrap();
            if s.revision != consumed.stream.revision {
                return Err(LakeSpaceError::new(ErrorCode::CatalogConflict, "consumed"));
            }
            s.offset = consumed.through.unwrap();
            s.revision += 1;
        }
        c.consumed.push(
            consumes
                .iter()
                .map(|s| (s.stream.id.clone(), s.stream.offset, s.through))
                .collect(),
        );
        let n = written.len() as u64;
        if overwrite {
            c.sink.clear();
        }
        c.sink.extend(written);
        Ok(n)
    }
}

/// `emp` as the session's table: its rows at snapshot 1.
fn emp() -> Arc<MemTable> {
    let schema = Arc::new(Schema::new(vec![
        Field::new("dept", DataType::Utf8, false),
        Field::new("name", DataType::Utf8, false),
        Field::new("salary", DataType::Int32, false),
    ]));
    let batch = RecordBatch::try_new(
        schema.clone(),
        vec![
            Arc::new(StringArray::from(vec!["eng", "eng", "ops"])),
            Arc::new(StringArray::from(vec!["ana", "bo", "cy"])),
            Arc::new(Int32Array::from(vec![300, 200, 100])),
        ],
    )
    .unwrap();
    Arc::new(MemTable::try_new(schema, vec![vec![batch]]).unwrap())
}

/// Runs `sql` as `role` and returns its rows, `|`-joined, or its error.
fn run(store: &Arc<Store>, role: &str, sql: &str) -> Result<Vec<String>> {
    run_as(store, role, sql, false)
}

/// [`run`] in a session confined to a task's stream trigger check.
fn run_as(store: &Arc<Store>, role: &str, sql: &str, trigger_check: bool) -> Result<Vec<String>> {
    let (store, role, sql) = (store.clone(), role.to_owned(), sql.to_owned());
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let mut s = LakeSpaceSession::new();
            s.context().register_table("emp", emp()).unwrap();
            s.set_policy_provider(Arc::new(Grants));
            s.set_role(&role);
            s.set_table_ddl(store.clone());
            s.set_table_write(store);
            if trigger_check {
                s.confine_stream_trigger_check();
            }
            let batches = rt.block_on(s.execute(&sql))?;
            let options = FormatOptions::default().with_null("NULL");
            let mut rows = vec![];
            for b in &batches {
                let fmts: Vec<_> = b
                    .columns()
                    .iter()
                    .map(|c| ArrayFormatter::try_new(c.as_ref(), &options).unwrap())
                    .collect();
                for r in 0..b.num_rows() {
                    rows.push(
                        fmts.iter()
                            .map(|f| f.value(r).to_string())
                            .collect::<Vec<_>>()
                            .join("|"),
                    );
                }
            }
            Ok(rows)
        })
        .unwrap()
        .join()
        .unwrap()
}

fn ok(store: &Arc<Store>, role: &str, sql: &str) -> Vec<String> {
    run(store, role, sql).unwrap_or_else(|e| panic!("{role}: {sql}: {e}"))
}

fn code(r: Result<Vec<String>>) -> ErrorCode {
    match r {
        Ok(rows) => panic!("expected an error, got {rows:?}"),
        Err(e) => e.code,
    }
}

const EVENTS: &str = "select name, salary, \"lakespace$action\", \"lakespace$is_update\", \
     \"lakespace$commit_sequence\" from s order by \"lakespace$commit_sequence\", name, \"lakespace$action\"";

/// `s` on `emp` from snapshot 1, then two commits.
fn with_stream(properties: &str) -> Arc<Store> {
    let store = Store::new();
    ok(
        &store,
        "owner",
        &format!("create stream s on table emp {properties}"),
    );
    store.two_commits();
    store
}

#[test]
fn a_stream_trigger_check_runs_show_streams_and_nothing_else() {
    let store = with_stream("");
    // The scheduler's check as the task's owner reads the same rows.
    assert_eq!(
        run_as(
            &store,
            "owner",
            "show streams in schema lakespace.public",
            true
        )
        .unwrap(),
        ok(&store, "owner", "show streams in schema lakespace.public")
    );
    for sql in [
        "select name from emp",
        "select * from s",
        "select * from information_schema.streams",
        "describe stream s",
        "show tables",
        "insert into emp select * from emp",
        "drop stream s",
        "use role owner",
    ] {
        let refused = run_as(&store, "owner", sql, true).expect_err(sql);
        assert_eq!(refused.code, ErrorCode::PermissionDenied, "{sql}");
        assert!(
            refused.message.contains("stream trigger check"),
            "{sql}: {refused}"
        );
    }
    // The stream is still there and unconsumed.
    assert_eq!(ok(&store, "owner", "show streams").len(), 1);
}

#[test]
fn creating_a_stream_records_its_source_mode_and_owner() {
    let store = Store::new();
    ok(
        &store,
        "owner",
        "create stream s on table emp mode = append_only initial_rows = true comment = 'hires'",
    );
    ok(
        &store,
        "owner",
        "create stream s2 on table emp at (snapshot => 1)",
    );
    let c = store.0.lock().unwrap();
    let s = &c.streams["lakespace.public.s"];
    assert_eq!(s.new.source.to_string(), EMP);
    assert_eq!(s.new.mode, StreamMode::AppendOnly);
    assert!(s.new.initial_rows);
    assert_eq!(s.new.at, None);
    assert_eq!(s.new.owner_role.as_deref(), Some("owner"));
    assert_eq!(s.new.comment.as_deref(), Some("hires"));
    assert_eq!(c.streams["lakespace.public.s2"].new.mode, StreamMode::All);
    assert_eq!(
        c.streams["lakespace.public.s2"].new.at,
        Some(TravelPoint::Snapshot(1))
    );
}

#[test]
fn create_checks_privileges_names_and_properties() {
    let store = Store::new();
    // CREATE on the schema, and a grant on the source.
    assert_eq!(
        code(run(&store, "analyst", "create stream s on table emp")),
        ErrorCode::PermissionDenied
    );
    assert_eq!(
        code(run(&store, "owner", "create stream s on table nope")),
        ErrorCode::ObjectNotFound
    );
    ok(&store, "owner", "create stream s on table emp");
    assert_eq!(
        code(run(&store, "owner", "create stream s on table emp")),
        ErrorCode::ObjectExists
    );
    ok(
        &store,
        "owner",
        "create stream if not exists s on table emp",
    );
    // OR REPLACE starts the stream again at the current snapshot.
    store.two_commits();
    ok(
        &store,
        "owner",
        "create or replace stream s on table emp mode = append_only",
    );
    assert_eq!(store.offset("lakespace.public.s"), 3);
    assert_eq!(
        code(run(
            &store,
            "owner",
            "create or replace stream if not exists s on table emp"
        )),
        ErrorCode::PropertyConflict
    );
    assert_eq!(
        code(run(
            &store,
            "owner",
            "create stream s3 on table emp target_lag = '1 minute'"
        )),
        ErrorCode::InvalidProperty
    );
}

/// NSQL-STRM-001: reading a stream returns the events after the offset and
/// leaves the offset where it was.
#[test]
fn reading_a_stream_does_not_move_its_offset() {
    let store = with_stream("");
    let first = ok(&store, "owner", EVENTS);
    assert_eq!(first.len(), 5, "{first:?}");
    assert_eq!(ok(&store, "owner", EVENTS), first);
    assert_eq!(store.offset("lakespace.public.s"), 1);
    assert_eq!(store.reads(), 2);
    // A newer commit adds to what the next read returns.
    store.commit(vec![event("eng", "fay", 600, "INSERT")]);
    let third = ok(&store, "owner", EVENTS);
    assert_eq!(third.len(), 6, "{third:?}");
    assert_eq!(third[..5], first[..]);
    assert_eq!(store.offset("lakespace.public.s"), 1);
}

/// NSQL-STRM-003: `MODE = ALL` reports an update as a delete and an insert,
/// both marked `lakespace$is_update`.
#[test]
fn mode_all_reports_an_update_as_a_delete_and_an_insert() {
    let store = with_stream("mode = all");
    assert_eq!(
        ok(&store, "owner", EVENTS),
        [
            "dee|400|INSERT|false|2",
            "bo|200|DELETE|true|3",
            "bo|250|INSERT|true|3",
            "cy|100|DELETE|false|3",
            "eve|500|INSERT|false|3",
        ]
    );
}

/// NSQL-STRM-004: `MODE = APPEND_ONLY` returns inserts only.
#[test]
fn mode_append_only_ignores_deletes() {
    let store = with_stream("mode = append_only");
    assert_eq!(
        ok(&store, "owner", EVENTS),
        ["dee|400|INSERT|false|2", "eve|500|INSERT|false|3"]
    );
}

/// NSQL-STRM-005: `INITIAL_ROWS = TRUE` returns the rows of the starting
/// snapshot first.
#[test]
fn initial_rows_returns_the_existing_rows_first() {
    let store = with_stream("initial_rows = true");
    let rows = ok(&store, "owner", EVENTS);
    assert_eq!(
        rows[..3],
        [
            "ana|300|INSERT|false|1",
            "bo|200|INSERT|false|1",
            "cy|100|INSERT|false|1"
        ]
    );
    assert_eq!(rows.len(), 8, "{rows:?}");
}

/// The source's row filter and mask apply to every event, the before image
/// of a delete included.
#[test]
fn reading_a_stream_applies_the_sources_policy() {
    let store = with_stream("");
    assert_eq!(
        ok(&store, "analyst", EVENTS),
        [
            "dee|NULL|INSERT|false|2",
            "bo|NULL|DELETE|true|3",
            "bo|NULL|INSERT|true|3",
        ]
    );
    assert_eq!(
        ok(
            &store,
            "analyst",
            r#"with "S" as (select count(*) as n from s) select n from "S""#
        ),
        ["3"]
    );
    // Through joins, aliases and subqueries too.
    assert_eq!(
        ok(
            &store,
            "analyst",
            "select count(*) from s as a join public.s b on a.\"lakespace$row_id\" = b.\"lakespace$row_id\" \
             where a.name in (select name from s)"
        ),
        // bo's two events pair with each other: 2 x 2, plus dee.
        ["5"]
    );
    // A stream read beside its source in one statement.
    assert_eq!(
        ok(
            &store,
            "analyst",
            "select e.name, s.\"lakespace$action\" from emp e join s on e.name = s.name \
             order by 2"
        ),
        ["bo|DELETE", "bo|INSERT"]
    );
}

#[test]
fn a_stream_needs_a_grant_on_itself_and_on_its_source() {
    let store = with_stream("");
    assert_eq!(
        code(run(&store, "nostream", EVENTS)),
        ErrorCode::PermissionDenied
    );
    assert_eq!(
        code(run(&store, "nosource", EVENTS)),
        ErrorCode::PermissionDenied
    );
    // A policy on the stream itself is refused, not ignored.
    assert_eq!(
        code(run(&store, "masked", EVENTS)),
        ErrorCode::FeatureUnsupported
    );
}

#[test]
fn a_stream_is_not_read_at_a_point_in_time_or_by_a_view() {
    let store = with_stream("");
    assert_eq!(
        code(run(&store, "owner", "select * from s at (snapshot => 2)")),
        ErrorCode::FeatureUnsupported
    );
    assert_eq!(
        code(run(&store, "owner", "create view v as select * from s")),
        ErrorCode::FeatureUnsupported
    );
    // A CTE of the same name is not the stream.
    assert_eq!(
        ok(&store, "owner", "with s as (select 1 as x) select x from s"),
        ["1"]
    );
}

/// NSQL-STRM-006: a stream whose history after the offset expired, or whose
/// source was dropped, is `LAKESPACE_STREAM_STALE` and is never reset.
#[test]
fn a_stale_stream_fails_and_is_never_reset() {
    let store = with_stream("");
    store.0.lock().unwrap().oldest = 2;
    assert_eq!(code(run(&store, "owner", EVENTS)), ErrorCode::StreamStale);
    assert_eq!(store.offset("lakespace.public.s"), 1);
    let show = ok(&store, "owner", "show streams");
    assert_eq!(show.len(), 1);
    assert!(show[0].contains("|STALE|true|"), "{show:?}");

    let store = with_stream("");
    ok(&store, "owner", "drop table emp");
    let e = run(&store, "owner", EVENTS).unwrap_err();
    assert_eq!(e.code, ErrorCode::StreamStale, "{e}");
    assert!(e.to_string().contains("source table was dropped"), "{e}");
    let show = ok(&store, "owner", "show streams");
    assert!(show[0].contains("|BROKEN_SOURCE|true|"), "{show:?}");
}

#[test]
fn show_and_describe_report_state_offset_and_lag() {
    let store = with_stream("comment = 'all changes'");
    ok(
        &store,
        "owner",
        "create stream hires on table emp mode = append_only",
    );
    // name, database, schema, table, mode, initial_rows, state, stale,
    // reason, offset, current, pending, owner, created_at, comment.
    assert_eq!(
        ok(&store, "owner", "show streams"),
        [
            "hires|lakespace|public|lakespace.public.emp|APPEND_ONLY|false|ACTIVE|false|NULL|3|3|0|owner|NULL|NULL",
            "s|lakespace|public|lakespace.public.emp|ALL|false|ACTIVE|false|NULL|1|3|2|owner|NULL|all changes",
        ]
    );
    assert_eq!(ok(&store, "owner", "show streams like 'h%'").len(), 1);
    assert_eq!(
        ok(&store, "owner", "show streams in database lakespace").len(),
        2
    );
    // NSQL-SHOW-001: information_schema.streams holds the SHOW rows.
    assert_eq!(
        ok(&store, "owner", "select * from information_schema.streams"),
        ok(&store, "owner", "show streams in database lakespace")
    );
    assert!(
        ok(
            &store,
            "nostream",
            "select * from information_schema.streams"
        )
        .is_empty()
    );
    // NSQL-SHOW-005: DESCRIBE STREAM is one row per property: property,
    // value, default, source.
    assert_eq!(
        ok(&store, "owner", "describe stream hires"),
        [
            "name|hires|NULL|SYSTEM",
            "database_name|lakespace|NULL|SYSTEM",
            "schema_name|public|NULL|SYSTEM",
            "table_name|lakespace.public.emp|NULL|USER",
            "mode|APPEND_ONLY|ALL|USER",
            "initial_rows|false|false|DEFAULT",
            "state|ACTIVE|NULL|SYSTEM",
            "stale|false|NULL|SYSTEM",
            "reason|NULL|NULL|SYSTEM",
            "offset_snapshot_id|3|NULL|SYSTEM",
            "current_snapshot_id|3|NULL|SYSTEM",
            "pending_commits|0|NULL|SYSTEM",
            "owner_role|owner|NULL|SYSTEM",
            "created_at|NULL|NULL|SYSTEM",
            "comment|NULL|NULL|DEFAULT",
        ]
    );
    assert!(
        ok(&store, "owner", "describe stream s")
            .contains(&"comment|all changes|NULL|USER".to_owned())
    );
    // A role without a grant on a stream does not see it.
    assert!(ok(&store, "nostream", "show streams").is_empty());
    assert_eq!(
        code(run(&store, "nostream", "describe stream s")),
        ErrorCode::PermissionDenied
    );
    assert_eq!(
        code(run(&store, "owner", "describe stream nope")),
        ErrorCode::ObjectNotFound
    );
}

#[test]
fn alter_sets_only_the_comment_and_drop_removes_the_stream() {
    let store = with_stream("");
    ok(&store, "owner", "alter stream s set comment = 'feed'");
    assert_eq!(
        store.0.lock().unwrap().streams["lakespace.public.s"]
            .new
            .comment
            .as_deref(),
        Some("feed")
    );
    ok(&store, "owner", "alter stream s unset comment");
    assert_eq!(
        store.0.lock().unwrap().streams["lakespace.public.s"]
            .new
            .comment,
        None
    );
    // NSQL-STRM-007 is the parser's: MODE is fixed at CREATE.
    assert_eq!(
        code(run(
            &store,
            "owner",
            "alter stream s set mode = append_only"
        )),
        ErrorCode::InvalidProperty
    );
    assert_eq!(
        code(run(&store, "analyst", "alter stream s set comment = 'x'")),
        ErrorCode::PermissionDenied
    );
    ok(
        &store,
        "owner",
        "alter stream if exists nope set comment = 'x'",
    );
    assert_eq!(
        code(run(&store, "analyst", "drop stream s")),
        ErrorCode::PermissionDenied
    );
    ok(&store, "owner", "drop stream s");
    assert!(store.0.lock().unwrap().streams.is_empty());
    assert_eq!(
        code(run(&store, "owner", "drop stream s")),
        ErrorCode::ObjectNotFound
    );
    ok(&store, "owner", "drop stream if exists s");
    // Without the stream, `s` is an unknown table again.
    assert_eq!(
        code(run(&store, "owner", "select * from s")),
        ErrorCode::ObjectNotFound
    );
}

/// NSQL-STRM-002 (the session half): an `INSERT` that reads a stream hands
/// the hook the range it read, after the offset through the snapshot it
/// read up to, and the hook moves the offset there once the rows are
/// written. A `SELECT` consumes nothing, and the next read returns only
/// newer changes.
#[test]
fn an_insert_that_reads_a_stream_consumes_the_range_it_read() {
    let store = with_stream("");
    ok(&store, "owner", EVENTS);
    assert!(store.consumed().is_empty());
    assert_eq!(
        ok(
            &store,
            "owner",
            "insert into sink select dept, name, salary from s \
             where \"lakespace$action\" = 'INSERT' order by name"
        ),
        ["3"]
    );
    assert_eq!(store.sink(), ["eng|bo|250", "eng|dee|400", "ops|eve|500"]);
    assert_eq!(
        store.consumed(),
        [vec![("s1".to_owned(), Some(1), Some(3))]]
    );
    assert_eq!(store.offset("lakespace.public.s"), 3);
    assert_eq!(ok(&store, "owner", EVENTS), Vec::<String>::new());

    // Under the source's policy: analyst copies the eng rows, masked. The
    // whole range is consumed, the rows the filter left out included.
    store.commit(vec![
        event("eng", "fay", 600, "INSERT"),
        event("ops", "gus", 700, "INSERT"),
    ]);
    assert_eq!(
        ok(
            &store,
            "analyst",
            "insert into sink select dept, name, salary from s"
        ),
        ["1"]
    );
    assert_eq!(store.sink()[3..], ["eng|fay|NULL"]);
    assert_eq!(store.offset("lakespace.public.s"), 4);
    // A query that returns nothing still consumes its range.
    store.commit(vec![event("ops", "hal", 800, "INSERT")]);
    assert_eq!(
        ok(
            &store,
            "analyst",
            "insert into sink select dept, name, salary from s"
        ),
        ["0"]
    );
    assert_eq!(store.offset("lakespace.public.s"), 5);
    assert_eq!(store.sink().len(), 4);
}

/// A stream named twice in one `INSERT` is read once: one range, one
/// offset move.
#[test]
fn a_stream_read_twice_in_one_insert_is_one_range() {
    let store = with_stream("");
    ok(
        &store,
        "owner",
        "insert into sink select a.dept, a.name, a.salary from s a \
         join public.s b on a.\"lakespace$row_id\" = b.\"lakespace$row_id\" \
         and a.\"lakespace$action\" = b.\"lakespace$action\" where a.\"lakespace$action\" = 'INSERT'",
    );
    assert_eq!(
        store.consumed(),
        [vec![("s1".to_owned(), Some(1), Some(3))]]
    );
    assert_eq!(store.reads(), 1);
    assert_eq!(store.offset("lakespace.public.s"), 3);
}

/// A consuming `INSERT` that fails moves no offset: a `NULL` in a
/// `NOT NULL` column, a refused `INSERT OVERWRITE`, a role without the
/// `INSERT` privilege.
#[test]
fn a_failed_consuming_insert_moves_no_offset() {
    let store = with_stream("");
    assert_eq!(
        code(run(
            &store,
            "owner",
            "insert into sink select case when name = 'eve' then null else dept end, name, salary from s"
        )),
        ErrorCode::ConstraintViolation
    );
    assert_eq!(
        code(run(
            &store,
            "owner",
            "insert overwrite into sink select dept, name, salary from s"
        )),
        ErrorCode::FeatureUnsupported
    );
    assert_eq!(
        code(run(
            &store,
            "nostream",
            "insert into sink select dept, name, salary from s"
        )),
        ErrorCode::PermissionDenied
    );
    assert!(store.consumed().is_empty());
    assert!(store.sink().is_empty());
    assert_eq!(store.offset("lakespace.public.s"), 1);
    assert_eq!(ok(&store, "owner", EVENTS).len(), 5);
}

/// A policy whose filtered grant on `emp` binds only once the table was
/// opened, as the gateway's static policy binds a row filter to the columns
/// it last read the table with.
#[derive(Debug, Default)]
struct BindsOnOpen {
    opened: std::sync::atomic::AtomicBool,
}

impl PolicyProvider for BindsOnOpen {
    fn table_policy(&self, table: &TableReference, _: &str) -> Result<TablePolicy> {
        if table.table() == "emp" && self.opened.load(std::sync::atomic::Ordering::SeqCst) {
            return Ok(TablePolicy {
                row_filter: Some(col("dept").eq(lit("eng"))),
                column_masks: vec![],
                bound: vec![],
            });
        }
        Err(LakeSpaceError::new(
            ErrorCode::PermissionDenied,
            format!("the access policy for table {table} cannot be applied"),
        ))
    }

    fn may_activate(&self, _: &str, _: &str) -> Result<bool> {
        Ok(false)
    }

    fn revision(&self) -> Result<String> {
        Ok("r".into())
    }

    fn may(&self, _: &str, privilege: Privilege, _: &Securable) -> Result<bool> {
        Ok(privilege == Privilege::Create)
    }
}

/// The session's schema, which tells the policy when `emp` is opened.
#[derive(Debug)]
struct OpeningSchema(Arc<BindsOnOpen>);

#[async_trait]
impl datafusion::catalog::SchemaProvider for OpeningSchema {
    fn table_names(&self) -> Vec<String> {
        vec!["emp".into()]
    }

    async fn table(
        &self,
        name: &str,
    ) -> datafusion::error::Result<Option<Arc<dyn datafusion::catalog::TableProvider>>> {
        if name != "emp" {
            return Ok(None);
        }
        self.0
            .opened
            .store(true, std::sync::atomic::Ordering::SeqCst);
        Ok(Some(emp()))
    }

    fn table_exist(&self, name: &str) -> bool {
        name == "emp"
    }
}

fn create_with_unbound_policy(store: &Arc<Store>, sql: &str) -> Result<Vec<String>> {
    let (store, sql) = (store.clone(), sql.to_owned());
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let policy = Arc::new(BindsOnOpen::default());
            let mut s = LakeSpaceSession::new();
            s.context()
                .catalog("lakespace")
                .unwrap()
                .register_schema("public", Arc::new(OpeningSchema(policy.clone())))
                .unwrap();
            s.set_policy_provider(policy);
            s.set_role("builder");
            s.set_table_ddl(store);
            rt.block_on(s.execute(&sql)).map(|_| vec![])
        })
        .unwrap()
        .join()
        .unwrap()
}

/// A stream on a governed table that was created but not yet read: the
/// source is opened so its policy binds, and a source that cannot be
/// opened is refused the same way as one without a grant.
#[test]
fn a_stream_on_a_governed_table_not_yet_read_binds_its_policy() {
    let store = Store::new();
    create_with_unbound_policy(&store, "create stream s on table emp")
        .unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(
        store.0.lock().unwrap().streams["lakespace.public.s"]
            .new
            .source
            .to_string(),
        EMP
    );
    assert_eq!(
        code(create_with_unbound_policy(
            &store,
            "create stream s2 on table nope"
        )),
        ErrorCode::PermissionDenied
    );
}
