//! `COPY INTO @stage` in the session (grammar/pipelines.md §2), against a
//! stage whose files are kept in memory: the stage's `WRITE` comes first,
//! the query reads under the role's row filter and masks, files close at
//! `MAX_FILE_SIZE`, and a failed unload leaves no file behind
//! (NSQL-STG-006, session half).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use arrow::array::{ArrayRef, Int32Array, Int64Array, RecordBatch, StringArray};
use arrow::datatypes::{DataType, Field, Schema};
use arrow::util::display::{ArrayFormatter, FormatOptions};
use async_trait::async_trait;
use datafusion::common::{ScalarValue, TableReference};
use datafusion::datasource::MemTable;
use datafusion::object_store::memory::InMemory;
use datafusion::object_store::path::Path;
use datafusion::object_store::{ObjectStore, ObjectStoreExt};
use datafusion::prelude::{col, lit};
use futures::TryStreamExt;
use lakespace_sql::ErrorCode;
use lakespace_sql::error::Result;
use lakespace_sql::plan::LakeSpaceSession;
use lakespace_sql::plan::policy::{PolicyProvider, Privilege, Securable, TablePolicy};
use lakespace_sql::plan::stages::{
    NewStage, ResolvedStage, StageAccess, StageCatalog, StageChange, StageInfo, StageLocation,
    StageStorage, StageStore, StagedFile,
};

/// `unloader` writes the stage `out` and reads `emp` as engineering rows
/// with salaries masked; `reader` only reads the stage; `blind` holds
/// nothing on it.
#[derive(Debug)]
struct Grants;

impl PolicyProvider for Grants {
    fn table_policy(&self, table: &TableReference, _: &str) -> Result<TablePolicy> {
        if table.table() != "emp" {
            return Ok(TablePolicy::default());
        }
        Ok(TablePolicy {
            row_filter: Some(col("dept").eq(lit("eng"))),
            column_masks: vec![("salary".into(), lit(ScalarValue::Int32(None)))],
            bound: vec![],
        })
    }

    fn may_activate(&self, _: &str, _: &str) -> Result<bool> {
        Ok(false)
    }

    fn revision(&self) -> Result<String> {
        Ok("r".into())
    }

    fn may(&self, role: &str, privilege: Privilege, object: &Securable) -> Result<bool> {
        Ok(match (role, privilege, object) {
            ("unloader", Privilege::Write, Securable::Stage(s)) => s.table() == "out",
            ("reader", Privilege::Read, Securable::Stage(s)) => s.table() == "out",
            _ => false,
        })
    }
}

/// One stage, `lakespace.public.out`; `bump` moves its revision.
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
                name: TableReference::full("lakespace", "public", "out"),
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
    stages: Arc<Stages>,
    /// Move the stage's revision when its store is opened.
    change_stage: AtomicBool,
}

impl Files {
    /// Each file below the stage, with its contents.
    async fn contents(&self) -> Vec<(String, Vec<u8>)> {
        let listed: Vec<_> = self.store.list(None).try_collect().await.unwrap();
        let mut out = vec![];
        for meta in listed {
            let body = self.store.get(&meta.location).await.unwrap();
            let path = meta.location.as_ref().to_owned();
            let path = path.strip_prefix("stages/stage-1/").unwrap().to_owned();
            out.push((path, body.bytes().await.unwrap().to_vec()));
        }
        out.sort();
        out
    }
}

#[async_trait]
impl StageStorage for Files {
    async fn list(&self, _: &ResolvedStage) -> Result<Vec<StagedFile>> {
        unreachable!("an unload lists nothing")
    }

    async fn remove(&self, _: &ResolvedStage, _: &[String]) -> Result<u64> {
        unreachable!("an unload removes what it wrote through its own store")
    }

    async fn store(&self, stage: &ResolvedStage) -> Result<StageStore> {
        assert_eq!(stage.id, "stage-1");
        // The key is issued for the access that was checked.
        assert_eq!(stage.access, StageAccess::Write);
        if self.change_stage.load(Ordering::SeqCst) {
            self.stages.stage.lock().unwrap().revision += 1;
        }
        Ok(StageStore {
            store: self.store.clone(),
            root: Path::from("stages/stage-1"),
        })
    }
}

struct Fixture {
    files: Arc<Files>,
    stages: Arc<Stages>,
}

fn fixture(format: Option<&str>) -> Fixture {
    let stages = Arc::new(Stages::new(format));
    Fixture {
        files: Arc::new(Files {
            store: Arc::new(InMemory::new()),
            stages: stages.clone(),
            change_stage: AtomicBool::new(false),
        }),
        stages,
    }
}

impl Fixture {
    fn session(&self, role: &str) -> LakeSpaceSession {
        let mut s = LakeSpaceSession::new();
        let emp = Arc::new(Schema::new(vec![
            Field::new("dept", DataType::Utf8, false),
            Field::new("name", DataType::Utf8, false),
            Field::new("salary", DataType::Int32, true),
        ]));
        let cols: Vec<ArrayRef> = vec![
            Arc::new(StringArray::from(vec!["eng", "eng", "ops"])),
            Arc::new(StringArray::from(vec!["ana", "bo, jr", "cy"])),
            Arc::new(Int32Array::from(vec![300, 200, 100])),
        ];
        let batch = RecordBatch::try_new(emp.clone(), cols).unwrap();
        s.context()
            .register_table(
                "emp",
                Arc::new(MemTable::try_new(emp, vec![vec![batch]]).unwrap()),
            )
            .unwrap();
        // 10,000 numbers in one batch.
        let big = Arc::new(Schema::new(vec![Field::new("n", DataType::Int64, false)]));
        let batch = RecordBatch::try_new(
            big.clone(),
            vec![Arc::new(Int64Array::from_iter_values(0..10_000)) as ArrayRef],
        )
        .unwrap();
        s.context()
            .register_table(
                "big",
                Arc::new(MemTable::try_new(big, vec![vec![batch]]).unwrap()),
            )
            .unwrap();
        s.set_policy_provider(Arc::new(Grants));
        s.set_role(role);
        s.set_stages(self.stages.clone());
        s.set_stage_storage(self.files.clone());
        s
    }

    /// Runs `sql` as `role`. A statement under a row filter and masks plans
    /// deeper than a test thread's stack in a debug build, so it runs on a
    /// thread of its own, as the policy tests do.
    async fn unload(&self, role: &str, sql: &str) -> Result<Vec<String>> {
        let mut s = self.session(role);
        std::thread::scope(|scope| {
            std::thread::Builder::new()
                .stack_size(16 << 20)
                .spawn_scoped(scope, move || {
                    let rt = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .unwrap();
                    rt.block_on(s.execute(sql)).map(|batches| text(&batches))
                })
                .unwrap()
                .join()
                .unwrap()
        })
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

/// `data_<statement>_<n>.<ext>` below `folder`, the result row's path.
fn named(path: &str, folder: &str, n: usize, ext: &str) -> bool {
    let Some(name) = path.strip_prefix(folder) else {
        return false;
    };
    let Some(rest) = name.strip_prefix("data_") else {
        return false;
    };
    let suffix = format!("_{n}.{ext}");
    rest.strip_suffix(&suffix)
        .is_some_and(|id| id.len() == 32 && id.chars().all(|c| c.is_ascii_hexdigit()))
}

/// NSQL-STG-006 (session half): a table and a query unload to new files
/// below the path, as the role reads them.
#[tokio::test]
async fn nsql_stg_006_unloads_what_the_role_reads() {
    let f = fixture(Some("(type = csv header = true null_if = ('NA'))"));
    let out = f
        .unload(
            "unloader",
            "copy into @lakespace.public.out/daily from lakespace.public.emp",
        )
        .await
        .unwrap();
    assert_eq!(out.len(), 1, "{out:?}");
    let row: Vec<&str> = out[0].split('|').collect();
    assert!(named(row[0], "daily/", 0, "csv"), "{out:?}");
    assert_eq!(row[1], "2", "the row filter leaves the engineering rows");
    let files = f.files.contents().await;
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].0, row[0]);
    assert_eq!(row[2], files[0].1.len().to_string());
    assert_eq!(
        String::from_utf8(files[0].1.clone()).unwrap(),
        "dept,name,salary\neng,ana,NA\neng,\"bo, jr\",NA\n",
        "the mask holds and NULL is written as the first NULL_IF value"
    );

    // A query, in the statement's format; the earlier file stays.
    let out = f
        .unload(
            "unloader",
            "copy into @lakespace.public.out from (select name, salary is null as masked \
             from lakespace.public.emp order by name) format = (type = json)",
        )
        .await
        .unwrap();
    assert_eq!(out.len(), 1, "{out:?}");
    let row: Vec<&str> = out[0].split('|').collect();
    assert!(named(row[0], "", 0, "json"), "{out:?}");
    let files = f.files.contents().await;
    assert_eq!(files.len(), 2);
    let json = files.iter().find(|(p, _)| p == row[0]).unwrap();
    assert_eq!(
        String::from_utf8(json.1.clone()).unwrap(),
        "{\"name\":\"ana\",\"masked\":true}\n{\"name\":\"bo, jr\",\"masked\":true}\n"
    );
}

/// Files close at `MAX_FILE_SIZE`; each holds whole rows and the rows add
/// up. Parquet files are complete.
#[tokio::test]
async fn files_close_at_max_file_size() {
    let f = fixture(Some("(type = parquet)"));
    let out = f
        .unload(
            "unloader",
            "copy into @lakespace.public.out/n from lakespace.public.big max_file_size = 1",
        )
        .await
        .unwrap();
    assert_eq!(out.len(), 3, "{out:?}");
    let mut total = 0;
    for (i, line) in out.iter().enumerate() {
        let row: Vec<&str> = line.split('|').collect();
        assert!(named(row[0], "n/", i, "parquet"), "{out:?}");
        total += row[1].parse::<u64>().unwrap();
    }
    assert_eq!(total, 10_000);
    let files = f.files.contents().await;
    assert_eq!(files.len(), 3);
    for (_, body) in &files {
        assert!(body.starts_with(b"PAR1") && body.ends_with(b"PAR1"));
    }

    // Under the default size, one file holds every row.
    let out = f
        .unload(
            "unloader",
            "copy into @lakespace.public.out/one from lakespace.public.big",
        )
        .await
        .unwrap();
    assert_eq!(out.len(), 1, "{out:?}");
    assert!(out[0].contains("|10000|"), "{out:?}");
}

/// A query without rows writes no file.
#[tokio::test]
async fn no_rows_write_no_file() {
    let f = fixture(Some("(type = csv)"));
    let out = f
        .unload(
            "unloader",
            "copy into @lakespace.public.out from (select * from lakespace.public.emp where dept = 'ops')",
        )
        .await
        .unwrap();
    assert!(out.is_empty(), "{out:?}");
    assert!(f.files.contents().await.is_empty());
}

/// Privileges and options are checked before the query runs, and nothing
/// is written.
#[tokio::test]
async fn unload_refuses_before_it_writes() {
    let f = fixture(Some("(type = csv)"));
    let into = "copy into @lakespace.public.out from lakespace.public.emp";
    for (role, sql, code) in [
        ("reader", into.to_owned(), ErrorCode::PermissionDenied),
        ("blind", into.to_owned(), ErrorCode::ObjectNotFound),
        (
            "unloader",
            "copy into @lakespace.public.nope from lakespace.public.emp".to_owned(),
            ErrorCode::ObjectNotFound,
        ),
        (
            "unloader",
            format!("{into} pattern = '.*'"),
            ErrorCode::InvalidProperty,
        ),
        (
            "unloader",
            format!("{into} force = true"),
            ErrorCode::InvalidProperty,
        ),
        (
            "unloader",
            format!("{into} max_file_size = 0"),
            ErrorCode::InvalidProperty,
        ),
        (
            "unloader",
            format!("{into} max_file_size = 268435457"),
            ErrorCode::InvalidProperty,
        ),
        (
            "unloader",
            format!("{into} format = (type = avro)"),
            ErrorCode::FeatureUnsupported,
        ),
        (
            "unloader",
            format!("{into} format = (type = csv skip_rows = 1)"),
            ErrorCode::InvalidProperty,
        ),
        (
            "unloader",
            format!("{into} format = (type = csv delimiter = '||')"),
            ErrorCode::InvalidProperty,
        ),
    ] {
        let e = f.unload(role, &sql).await.unwrap_err();
        assert_eq!(e.code, code, "{sql}: {e:?}");
    }
    // A stage without a format needs one in the statement.
    let bare = fixture(None);
    let e = bare.unload("unloader", into).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::InvalidProperty, "{e:?}");
    assert!(f.files.contents().await.is_empty());
    assert!(bare.files.contents().await.is_empty());
}

/// A stage that changes while the files are written fails the statement,
/// and the files it wrote are removed.
#[tokio::test]
async fn a_stage_changed_during_the_unload_keeps_no_file() {
    let f = fixture(Some("(type = csv)"));
    f.files.change_stage.store(true, Ordering::SeqCst);
    let e = f
        .unload(
            "unloader",
            "copy into @lakespace.public.out from lakespace.public.big max_file_size = 1",
        )
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::CatalogConflict, "{e:?}");
    assert!(f.files.contents().await.is_empty());
}
