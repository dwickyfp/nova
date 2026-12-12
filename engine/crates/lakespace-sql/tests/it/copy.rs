//! `COPY INTO` a table in the session (grammar/pipelines.md §2), against a
//! stage whose files are kept in memory and a store that records what it
//! commits: the privileges come first, each file loads once, the rows are
//! cast to the table, and errors either fail the whole load or skip the
//! file that holds them (NSQL-STG-004, session half).

use std::collections::BTreeSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use arrow::array::RecordBatch;
use arrow::datatypes::DataType;
use arrow::util::display::{ArrayFormatter, FormatOptions};
use async_trait::async_trait;
use datafusion::common::TableReference;
use datafusion::execution::SendableRecordBatchStream;
use datafusion::object_store::memory::InMemory;
use datafusion::object_store::path::Path;
use datafusion::object_store::{ObjectStoreExt, PutPayload};
use futures::TryStreamExt;
use lakespace_sql::ErrorCode;
use lakespace_sql::error::Result;
use lakespace_sql::plan::copy::{CopyTarget, LoadedFiles, file_key};
use lakespace_sql::plan::dml::{InsertColumn, TableWrite};
use lakespace_sql::plan::loads::LoadRecord;
use lakespace_sql::plan::merge::MergeBase;
use lakespace_sql::plan::policy::{PolicyProvider, Privilege, Securable, TablePolicy};
use lakespace_sql::plan::stages::{
    NewStage, ResolvedStage, StageCatalog, StageChange, StageInfo, StageLocation, StageStorage,
    StageStore, StagedFile,
};
use lakespace_sql::plan::{LakeSpaceSession, engine_error};

/// `loader` may insert into `sales.public.t` and read the stage `landing`;
/// `blind` may insert but not read the stage; `reader` may read the stage
/// but not insert.
#[derive(Debug)]
struct Grants;

impl PolicyProvider for Grants {
    fn table_policy(&self, _: &TableReference, _: &str) -> Result<TablePolicy> {
        Ok(TablePolicy::default())
    }

    fn may_activate(&self, _: &str, _: &str) -> Result<bool> {
        Ok(false)
    }

    fn revision(&self) -> Result<String> {
        Ok("r".into())
    }

    fn may(&self, role: &str, privilege: Privilege, object: &Securable) -> Result<bool> {
        Ok(match (role, privilege, object) {
            ("loader" | "blind", Privilege::Insert, Securable::Table(t)) => t.table() == "t",
            ("loader" | "reader", Privilege::Read, Securable::Stage(s)) => s.table() == "landing",
            _ => false,
        })
    }
}

/// One stage, `sales.public.landing`; `bump` moves its revision.
#[derive(Debug)]
struct Stages {
    stage: Mutex<StageInfo>,
}

impl Stages {
    fn new(format: Option<&str>) -> Self {
        let format = format.map(|f| {
            let sql = format!("create stage x format = {f}");
            let parsed = lakespace_sql::LakeSpaceParser::new()
                .parse_one(&sql)
                .unwrap();
            let lakespace_sql::ast::Statement::Create(c) = parsed.statement else {
                panic!()
            };
            let lakespace_sql::ast::CreateBody::Stage { properties, .. } = &c.body else {
                panic!("{:?}", c.body)
            };
            let lakespace_sql::ast::PropertyValue::Nested(f) = &properties[0].value else {
                panic!()
            };
            lakespace_sql::plan::stages::file_format(f).unwrap()
        });
        Self {
            stage: Mutex::new(StageInfo {
                name: TableReference::full("sales", "public", "landing"),
                id: "stage-1".into(),
                revision: 1,
                location: StageLocation::Internal {
                    prefix: "memory://lake/stages/stage-1/".into(),
                    profile: "lake".into(),
                },
                path: None,
                format,
                owner_role: Some("owner".into()),
                comment: None,
                created_at: None,
            }),
        }
    }

    fn bump(&self) {
        self.stage.lock().unwrap().revision += 1;
    }
}

#[async_trait]
impl StageCatalog for Stages {
    async fn create_stage(
        &self,
        _: &TableReference,
        _: &NewStage,
        _: Option<&StageInfo>,
    ) -> Result<()> {
        unreachable!()
    }
    async fn alter_stage(&self, _: &StageInfo, _: &StageChange) -> Result<()> {
        unreachable!()
    }
    async fn drop_stage(&self, _: &StageInfo) -> Result<()> {
        unreachable!()
    }
    async fn stages(&self, _: &str, _: Option<&TableReference>) -> Result<Vec<StageInfo>> {
        Ok(vec![self.stage.lock().unwrap().clone()])
    }
}

/// The stage's files, in an in-memory object store under `stages/stage-1`.
#[derive(Debug)]
struct Files {
    store: Arc<InMemory>,
    files: Mutex<Vec<StagedFile>>,
    stages: Arc<Stages>,
    /// Move the stage's revision when its store is opened.
    change_stage: AtomicBool,
}

impl Files {
    async fn put(&self, path: &str, body: &str, last_modified: Option<SystemTime>) {
        self.store
            .put(
                &Path::from(format!("stages/stage-1/{path}")),
                PutPayload::from(body.as_bytes().to_vec()),
            )
            .await
            .unwrap();
        let mut files = self.files.lock().unwrap();
        files.retain(|f| f.path != path);
        files.push(StagedFile {
            path: path.into(),
            size: body.len() as u64,
            last_modified,
            etag: Some(format!("{:x}", body.len() * 31 + path.len())),
        });
    }
}

#[async_trait]
impl StageStorage for Files {
    async fn list(&self, stage: &ResolvedStage) -> Result<Vec<StagedFile>> {
        let prefix = stage.path.as_ref().map(|p| format!("{p}/"));
        Ok(self
            .files
            .lock()
            .unwrap()
            .iter()
            .filter(|f| prefix.as_ref().is_none_or(|p| f.path.starts_with(p)))
            .cloned()
            .collect())
    }

    async fn remove(&self, _: &ResolvedStage, _: &[String]) -> Result<u64> {
        unreachable!()
    }

    async fn store(&self, stage: &ResolvedStage) -> Result<StageStore> {
        assert_eq!(stage.id, "stage-1");
        if self.change_stage.load(Ordering::SeqCst) {
            self.stages.bump();
        }
        Ok(StageStore {
            store: self.store.clone(),
            root: Path::from("stages/stage-1"),
        })
    }
}

/// `sales.public.t (id BIGINT NOT NULL, name VARCHAR)`, holding the rows of
/// each commit and the keys of the files its commits loaded.
#[derive(Debug, Default)]
struct Table {
    rows: Mutex<Vec<RecordBatch>>,
    loaded: Mutex<BTreeSet<String>>,
    commits: Mutex<u32>,
    /// The history is not whole: snapshots before this time expired.
    expired_before: Mutex<Option<SystemTime>>,
    /// The load records the session wrote; recording fails when set.
    records: Mutex<Vec<LoadRecord>>,
    refuse_records: AtomicBool,
}

fn columns() -> Vec<InsertColumn> {
    vec![
        InsertColumn {
            name: "id".into(),
            data_type: DataType::Int64,
            nullable: false,
            has_default: false,
            write_default: None,
            extension: Default::default(),
        },
        InsertColumn {
            name: "name".into(),
            data_type: DataType::Utf8View,
            nullable: true,
            has_default: false,
            write_default: None,
            extension: Default::default(),
        },
    ]
}

#[async_trait]
impl TableWrite for Table {
    async fn record_load(&self, database: &str, load: &LoadRecord) -> Result<()> {
        assert_eq!(database, "sales");
        if self.refuse_records.load(Ordering::SeqCst) {
            return Err(lakespace_sql::error::LakeSpaceError::new(
                ErrorCode::StorageUnavailable,
                "the load history is unavailable",
            ));
        }
        self.records.lock().unwrap().push(load.clone());
        Ok(())
    }

    async fn copy_target(&self, table: &TableReference) -> Result<Option<CopyTarget>> {
        if table.table() != "t" {
            return Ok(None);
        }
        let since = *self.expired_before.lock().unwrap();
        Ok(Some(CopyTarget {
            base: MergeBase {
                table_uuid: "u".into(),
                schema_id: 0,
                snapshot_id: Some(*self.commits.lock().unwrap() as i64),
            },
            columns: columns(),
            loaded: self.loaded.lock().unwrap().clone(),
            complete: since.is_none(),
            since,
        }))
    }

    async fn copy(
        &self,
        _: &TableReference,
        base: &MergeBase,
        rows: SendableRecordBatchStream,
        files: &LoadedFiles,
    ) -> Result<u64> {
        let batches: Vec<RecordBatch> = rows.try_collect().await.map_err(engine_error)?;
        assert_eq!(base.snapshot_id, Some(*self.commits.lock().unwrap() as i64));
        let count = batches.iter().map(|b| b.num_rows() as u64).sum();
        *self.commits.lock().unwrap() += 1;
        self.rows.lock().unwrap().extend(batches);
        self.loaded.lock().unwrap().extend(files.keys());
        Ok(count)
    }

    async fn insert_target(&self, _: &TableReference) -> Result<Option<Vec<InsertColumn>>> {
        Ok(Some(columns()))
    }

    async fn insert(
        &self,
        _: &TableReference,
        _: bool,
        _: SendableRecordBatchStream,
        _: &[lakespace_sql::plan::streams::ConsumedStream],
    ) -> Result<u64> {
        unreachable!("COPY goes through copy()")
    }
}

struct Fixture {
    table: Arc<Table>,
    files: Arc<Files>,
    stages: Arc<Stages>,
}

fn fixture(format: Option<&str>) -> Fixture {
    let stages = Arc::new(Stages::new(format));
    Fixture {
        table: Arc::new(Table::default()),
        files: Arc::new(Files {
            store: Arc::new(InMemory::new()),
            files: Mutex::default(),
            stages: stages.clone(),
            change_stage: AtomicBool::new(false),
        }),
        stages,
    }
}

impl Fixture {
    fn session(&self, role: &str) -> LakeSpaceSession {
        let mut s = LakeSpaceSession::new();
        s.set_policy_provider(Arc::new(Grants));
        s.set_role(role);
        s.set_stages(self.stages.clone());
        s.set_stage_storage(self.files.clone());
        s.set_table_write(self.table.clone());
        s
    }

    async fn copy(&self, role: &str, sql: &str) -> Result<Vec<String>> {
        let mut s = self.session(role);
        Ok(text(&s.execute(sql).await?))
    }

    fn rows(&self) -> Vec<String> {
        let mut rows = text(&self.table.rows.lock().unwrap());
        rows.sort();
        rows
    }
}

fn text(batches: &[RecordBatch]) -> Vec<String> {
    let options = FormatOptions::default().with_null("NULL");
    let mut out = vec![];
    for b in batches {
        let formatters: Vec<_> = b
            .columns()
            .iter()
            .map(|c| ArrayFormatter::try_new(c.as_ref(), &options).unwrap())
            .collect();
        for row in 0..b.num_rows() {
            out.push(
                formatters
                    .iter()
                    .map(|f| f.value(row).to_string())
                    .collect::<Vec<_>>()
                    .join("|"),
            );
        }
    }
    out
}

const CSV: &str = "(type = csv header = true null_if = ('NA'))";

/// NSQL-STG-004 (session half): each file loads once, in one commit with
/// the keys of the files it loaded; `FORCE = TRUE` loads them again.
#[tokio::test]
async fn nsql_stg_004_copy_loads_each_file_once() {
    let f = fixture(Some(CSV));
    f.files
        .put("daily/a.csv", "id,name\n1,ann\n2,NA\n", None)
        .await;
    f.files.put("daily/b.csv", "id,name\n3,bo\n", None).await;
    let copy = "copy into sales.public.t from @sales.public.landing/daily";
    assert_eq!(
        f.copy("loader", copy).await.unwrap(),
        ["daily/a.csv|LOADED|2|0|NULL", "daily/b.csv|LOADED|1|0|NULL"]
    );
    assert_eq!(f.rows(), ["1|ann", "2|NULL", "3|bo"]);
    assert_eq!(*f.table.commits.lock().unwrap(), 1);
    let keys: BTreeSet<String> = f
        .files
        .files
        .lock()
        .unwrap()
        .iter()
        .map(|file| file_key("stage-1", file))
        .collect();
    assert_eq!(*f.table.loaded.lock().unwrap(), keys);

    // Again: nothing loads and nothing commits.
    assert_eq!(
        f.copy("loader", copy).await.unwrap(),
        [
            "daily/a.csv|SKIPPED|0|0|already loaded",
            "daily/b.csv|SKIPPED|0|0|already loaded"
        ]
    );
    assert_eq!(*f.table.commits.lock().unwrap(), 1);

    // A file written again under its name is a new file.
    f.files
        .put("daily/b.csv", "id,name\n3,bo\n4,cy\n", None)
        .await;
    assert_eq!(
        f.copy("loader", copy).await.unwrap(),
        [
            "daily/a.csv|SKIPPED|0|0|already loaded",
            "daily/b.csv|LOADED|2|0|NULL"
        ]
    );
    // FORCE loads the loaded ones; PATTERN narrows by the path in the stage.
    assert_eq!(
        f.copy(
            "loader",
            &format!("{copy} pattern = 'daily/a\\.csv' force = true")
        )
        .await
        .unwrap(),
        ["daily/a.csv|LOADED|2|0|NULL"]
    );
    assert_eq!(*f.table.commits.lock().unwrap(), 3);
}

/// Without the whole history, a file whose load cannot be told is skipped
/// unless `FORCE = TRUE`; a file written after the oldest kept snapshot
/// loads.
#[tokio::test]
async fn a_file_of_unknown_load_status_is_skipped() {
    let f = fixture(Some(CSV));
    let horizon = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000);
    *f.table.expired_before.lock().unwrap() = Some(horizon);
    f.files
        .put(
            "old.csv",
            "id,name\n1,a\n",
            Some(horizon - Duration::from_secs(1)),
        )
        .await;
    f.files.put("unknown.csv", "id,name\n2,b\n", None).await;
    f.files
        .put(
            "new.csv",
            "id,name\n3,c\n",
            Some(horizon + Duration::from_secs(1)),
        )
        .await;
    let note = "whether it was loaded is no longer known; FORCE = TRUE loads it";
    assert_eq!(
        f.copy(
            "loader",
            "copy into sales.public.t from @sales.public.landing"
        )
        .await
        .unwrap(),
        [
            "new.csv|LOADED|1|0|NULL".to_owned(),
            format!("old.csv|SKIPPED|0|0|{note}"),
            format!("unknown.csv|SKIPPED|0|0|{note}"),
        ]
    );
    f.copy(
        "loader",
        "copy into sales.public.t from @sales.public.landing force = true",
    )
    .await
    .unwrap();
    assert_eq!(f.rows(), ["1|a", "2|b", "3|c", "3|c"]);
}

/// The statement's format overrides the stage's; JSON records map by
/// name with `MATCH_BY_NAME`, and a column the files lack is `NULL`.
#[tokio::test]
async fn json_maps_columns_by_name() {
    let f = fixture(None);
    f.files
        .put(
            "e.json",
            "{\"name\": \"ann\", \"id\": 1, \"extra\": true}\n{\"id\": 2}\n",
            None,
        )
        .await;
    assert_eq!(
        f.copy(
            "loader",
            "copy into sales.public.t from @sales.public.landing \
             format = (type = json) match_by_name = true"
        )
        .await
        .unwrap(),
        ["e.json|LOADED|2|0|NULL"]
    );
    assert_eq!(f.rows(), ["1|ann", "2|NULL"]);
    // A column list loads by position into the listed columns.
    f.files.put("ids.csv", "7\n8\n", None).await;
    f.copy(
        "loader",
        "copy into sales.public.t (id) from @sales.public.landing pattern = 'ids.csv' \
         format = (type = csv)",
    )
    .await
    .unwrap();
    assert_eq!(f.rows(), ["1|ann", "2|NULL", "7|NULL", "8|NULL"]);
}

/// `ON_ERROR = ABORT` fails the statement on a bad value and commits
/// nothing; `SKIP_FILE` leaves out the file that holds it and says why.
#[tokio::test]
async fn errors_abort_the_load_or_skip_their_file() {
    let f = fixture(Some(CSV));
    f.files.put("good.csv", "id,name\n1,ann\n", None).await;
    f.files.put("bad.csv", "id,name\nx,bo\n", None).await;
    f.files.put("null.csv", "id,name\nNA,cy\n", None).await;
    let e = f
        .copy(
            "loader",
            "copy into sales.public.t from @sales.public.landing",
        )
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::InvalidCast, "{e:?}");
    assert_eq!(*f.table.commits.lock().unwrap(), 0);
    assert!(f.table.loaded.lock().unwrap().is_empty());

    let out = f
        .copy(
            "loader",
            "copy into sales.public.t from @sales.public.landing on_error = skip_file",
        )
        .await
        .unwrap();
    assert_eq!(out[1], "good.csv|LOADED|1|0|NULL");
    assert!(out[0].starts_with("bad.csv|LOAD_FAILED|0|0|"), "{out:?}");
    assert!(
        out[2].starts_with("null.csv|LOAD_FAILED|0|0|column id is NOT NULL"),
        "{out:?}"
    );
    assert_eq!(f.rows(), ["1|ann"]);
    // Only the file that loaded is recorded: the others load once fixed.
    let good = f.files.files.lock().unwrap()[0].clone();
    assert_eq!(
        *f.table.loaded.lock().unwrap(),
        BTreeSet::from([file_key("stage-1", &good)])
    );
}

/// NSQL-STG-005: `ON_ERROR = CONTINUE` loads the rows that cast, leaves
/// out the others and reports how many per file. A file it read is
/// recorded as loaded, so running it again skips the file.
#[tokio::test]
async fn nsql_stg_005_continue_reports_skipped_rows() {
    let f = fixture(Some(CSV));
    f.files.put("good.csv", "id,name\n1,ann\n", None).await;
    f.files
        .put("mixed.csv", "id,name\n2,bo\nx,cy\nNA,dee\n3,NA\n", None)
        .await;
    f.files.put("one.csv", "id,name\n4.5,fay\n", None).await;
    let copy = "copy into sales.public.t from @sales.public.landing on_error = continue";
    let rows_note = "did not cast to their column or left a NOT NULL column empty";
    assert_eq!(
        f.copy("loader", copy).await.unwrap(),
        [
            "good.csv|LOADED|1|0|NULL".to_owned(),
            format!("mixed.csv|PARTIALLY_LOADED|2|2|2 rows {rows_note}"),
            "one.csv|PARTIALLY_LOADED|0|1|1 row did not cast to its column or left a \
             NOT NULL column empty"
                .to_owned(),
        ]
    );
    assert_eq!(f.rows(), ["1|ann", "2|bo", "3|NULL"]);
    assert_eq!(*f.table.commits.lock().unwrap(), 1);
    assert_eq!(f.table.loaded.lock().unwrap().len(), 3);
    assert_eq!(
        f.copy("loader", copy).await.unwrap(),
        [
            "good.csv|SKIPPED|0|0|already loaded",
            "mixed.csv|SKIPPED|0|0|already loaded",
            "one.csv|SKIPPED|0|0|already loaded",
        ]
    );
    // Without CONTINUE the same file fails the statement.
    let e = f
        .copy(
            "loader",
            "copy into sales.public.t from @sales.public.landing pattern = 'mixed.csv' \
             force = true",
        )
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::InvalidCast, "{e:?}");
    assert_eq!(*f.table.commits.lock().unwrap(), 1);
}

/// The privileges come first, and what the load cannot serve is refused
/// before any file is read.
#[tokio::test]
async fn copy_refuses_before_it_reads() {
    let f = fixture(Some(CSV));
    f.files.put("a.csv", "id,name\n1,ann\n", None).await;
    let from = "copy into sales.public.t from @sales.public.landing";
    for (role, sql, code) in [
        ("reader", from.to_owned(), ErrorCode::PermissionDenied),
        ("blind", from.to_owned(), ErrorCode::ObjectNotFound),
        (
            "loader",
            "copy into sales.public.nope from @sales.public.landing".to_owned(),
            ErrorCode::PermissionDenied,
        ),
        (
            "loader",
            format!("{from} on_error = skip_rows"),
            ErrorCode::InvalidProperty,
        ),
        (
            "loader",
            format!("{from} format = (type = avro)"),
            ErrorCode::FeatureUnsupported,
        ),
        (
            "loader",
            format!("{from} format = (type = csv skip_rows = 1)"),
            ErrorCode::FeatureUnsupported,
        ),
        (
            "loader",
            format!("{from} max_file_size = 10"),
            ErrorCode::InvalidProperty,
        ),
        (
            "loader",
            format!("{from} pattern = '('"),
            ErrorCode::InvalidProperty,
        ),
        (
            "loader",
            // Unloading needs WRITE on the stage; READ is not enough.
            "copy into @sales.public.landing from sales.public.t".to_owned(),
            ErrorCode::PermissionDenied,
        ),
        (
            "loader",
            // One listed column; the file has two.
            "copy into sales.public.t (id) from @sales.public.landing".to_owned(),
            ErrorCode::TypeMismatch,
        ),
    ] {
        let e = f.copy(role, &sql).await.unwrap_err();
        assert_eq!(e.code, code, "{sql}: {e:?}");
    }
    assert_eq!(*f.table.commits.lock().unwrap(), 0);
    // A stage without a format needs one in the statement.
    let bare = fixture(None);
    bare.files.put("a.csv", "1,a\n", None).await;
    let e = bare.copy("loader", from).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::InvalidProperty, "{e:?}");
}

/// A stage that changes while its files load fails the statement before
/// the commit.
#[tokio::test]
async fn a_stage_changed_during_the_load_commits_nothing() {
    let f = fixture(Some(CSV));
    f.files.put("a.csv", "id,name\n1,ann\n", None).await;
    f.files.change_stage.store(true, Ordering::SeqCst);
    let e = f
        .copy(
            "loader",
            "copy into sales.public.t from @sales.public.landing",
        )
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::CatalogConflict, "{e:?}");
    assert_eq!(*f.table.commits.lock().unwrap(), 0);
}

/// More than `MAX_FILES` matching files is refused with a hint.
#[tokio::test]
async fn too_many_files_are_refused() {
    let f = fixture(Some(CSV));
    {
        let mut files = f.files.files.lock().unwrap();
        for i in 0..=lakespace_sql::plan::copy::MAX_FILES {
            files.push(StagedFile {
                path: format!("f{i}.csv"),
                size: 1,
                last_modified: None,
                etag: None,
            });
        }
    }
    let e = f
        .copy(
            "loader",
            "copy into sales.public.t from @sales.public.landing",
        )
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::ResourceExhausted);
    assert!(e.hint.unwrap().contains("PATTERN"));
}

/// NSQL-STG-009 (session half): a load that read a file is recorded once
/// it committed or failed, with its load log and the place of its first
/// rejected row (file, row among its data rows, column, reason) and never a
/// value it read; a load that read no file is not recorded; a load whose
/// record cannot be written keeps its outcome and says so.
#[tokio::test]
async fn nsql_stg_009_loads_are_recorded_without_their_values() {
    let f = fixture(Some(CSV));
    f.files.put("good.csv", "id,name\n1,ann\n", None).await;
    f.files
        .put("mixed.csv", "id,name\n2,bo\nx,cy\nNA,dee\n3,NA\n", None)
        .await;
    let copy = "copy into sales.public.t from @sales.public.landing on_error = continue";
    f.copy("loader", copy).await.unwrap();
    let record = f
        .table
        .records
        .lock()
        .unwrap()
        .pop()
        .expect("the load's record");
    assert_eq!(record.table.to_string(), "sales.public.t");
    assert_eq!(record.stage.to_string(), "sales.public.landing");
    assert_eq!(record.role, "loader");
    assert_eq!(
        (record.state.as_str(), record.error_code.as_deref()),
        ("partially_loaded", None)
    );
    assert_eq!((record.rows_loaded, record.rows_rejected), (3, 2));
    let first = record
        .first_rejected
        .as_ref()
        .expect("its first rejected row");
    assert_eq!(
        (first.file.as_str(), first.row, first.column.as_str()),
        ("mixed.csv", 2, "id")
    );
    assert!(first.reason.starts_with("does not cast to "), "{first:?}");
    let log: Vec<_> = record
        .files
        .iter()
        .map(|f| {
            (
                f.file.as_str(),
                f.status.as_str(),
                f.rows_loaded,
                f.rows_rejected,
            )
        })
        .collect();
    assert_eq!(
        log,
        [
            ("good.csv", "LOADED", 1, 0),
            ("mixed.csv", "PARTIALLY_LOADED", 2, 2)
        ]
    );
    // The load id is random hex, so it is left out before looking for
    // the values the load read ("dee" can appear inside it).
    let debug = format!("{record:?}").replace(&record.load_id, "");
    for value in ["cy", "dee", "'x'"] {
        assert!(!debug.contains(value), "{value} in {debug}");
    }

    // Nothing new to read: no record.
    f.copy("loader", copy).await.unwrap();
    assert!(f.table.records.lock().unwrap().is_empty());

    // A NOT NULL column without a value is named as such.
    f.files.put("empty.csv", "id,name\nNA,eve\n", None).await;
    f.copy("loader", copy).await.unwrap();
    let record = f.table.records.lock().unwrap().pop().unwrap();
    let first = record.first_rejected.unwrap();
    assert_eq!(
        (first.row, first.reason.as_str()),
        (1, "is empty for a NOT NULL column")
    );

    // A failed load: nothing committed, its code, no engine message.
    f.files.put("bad.csv", "id,name\nx,bo\n", None).await;
    let e = f
        .copy(
            "loader",
            "copy into sales.public.t from @sales.public.landing pattern = 'bad.csv'",
        )
        .await
        .unwrap_err();
    let record = f.table.records.lock().unwrap().pop().unwrap();
    assert_eq!(record.state, "load_failed");
    assert_eq!(record.error_code.as_deref(), Some(e.code.as_str()));
    assert_eq!(
        (record.rows_loaded, record.first_rejected.as_ref()),
        (0, None)
    );
    assert!(!format!("{record:?}").contains("'x'"));

    // SKIP_FILE: the failed file's note is its code, not the message.
    f.copy(
        "loader",
        "copy into sales.public.t from @sales.public.landing pattern = 'bad.csv' \
         on_error = skip_file",
    )
    .await
    .unwrap();
    let record = f.table.records.lock().unwrap().pop().unwrap();
    assert_eq!(record.state, "load_failed");
    assert_eq!(record.error_code, None);
    assert_eq!(
        record.files[0].note.as_deref(),
        Some(ErrorCode::InvalidCast.as_str())
    );

    // A record that cannot be written leaves the load committed, with a warning.
    f.table.refuse_records.store(true, Ordering::SeqCst);
    f.files.put("late.csv", "id,name\n9,zed\n", None).await;
    let mut s = f.session("loader");
    let out = s
        .execute("copy into sales.public.t from @sales.public.landing pattern = 'late.csv'")
        .await
        .unwrap();
    assert!(f.rows().contains(&"9|zed".to_owned()));
    assert_eq!(
        out[0]
            .schema()
            .metadata()
            .get(lakespace_sql::plan::discovery::WARNING),
        Some(&lakespace_sql::plan::loads::UNRECORDED.to_owned())
    );
}
