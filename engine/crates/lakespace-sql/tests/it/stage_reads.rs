//! Staged files read as a table in the session (grammar/pipelines.md §1):
//! `SELECT ... FROM @stage[/path] [(FORMAT => (...))]` reads CSV by
//! position, and Parquet and JSON by name, with the stage's `READ`; the
//! files are kept in memory (NSQL-STG-001, session half).

use std::sync::{Arc, Mutex};

use arrow::array::{ArrayRef, Int64Array, RecordBatch, StringArray};
use arrow::datatypes::{DataType, Field, Schema};
use arrow::util::display::{ArrayFormatter, FormatOptions};
use async_trait::async_trait;
use datafusion::common::TableReference;
use datafusion::object_store::memory::InMemory;
use datafusion::object_store::path::Path;
use datafusion::object_store::{ObjectStoreExt, PutPayload};
use datafusion::parquet::arrow::ArrowWriter;
use lakespace_sql::ErrorCode;
use lakespace_sql::analyze::{Access, analyze_parsed};
use lakespace_sql::ast::{ObjectKind, Statement};
use lakespace_sql::error::Result;
use lakespace_sql::plan::LakeSpaceSession;
use lakespace_sql::plan::policy::{PolicyProvider, Privilege, Securable, TablePolicy};
use lakespace_sql::plan::stages::{
    NewStage, ResolvedStage, StageAccess, StageCatalog, StageChange, StageInfo, StageLocation,
    StageStorage, StageStore, StagedFile,
};

/// `reader` reads the stage `landing`; `writer` only writes it; `stranger`
/// holds nothing on it.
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
            ("reader", Privilege::Read, Securable::Stage(s)) => s.table() == "landing",
            ("writer", Privilege::Write, Securable::Stage(s)) => s.table() == "landing",
            _ => false,
        })
    }
}

/// One stage, `lakespace.public.landing`, of CSV with a header line unless
/// `bare`.
#[derive(Debug)]
struct Stages {
    bare: bool,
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
        let format = (!self.bare).then(|| {
            let parsed = lakespace_sql::LakeSpaceParser::new()
                .parse_one("create stage x format = (type = csv header = true null_if = ('NA'))")
                .unwrap();
            let Statement::Create(c) = parsed.statement else {
                panic!()
            };
            let lakespace_sql::ast::CreateBody::Stage { properties, .. } = &c.body else {
                panic!()
            };
            let lakespace_sql::ast::PropertyValue::Nested(f) = &properties[0].value else {
                panic!()
            };
            lakespace_sql::plan::stages::file_format(f).unwrap()
        });
        Ok(vec![StageInfo {
            name: TableReference::full("lakespace", "public", "landing"),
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
        }])
    }
}

/// The stage's files, in an in-memory object store under `stages/stage-1`.
#[derive(Debug, Default)]
struct Files {
    store: Arc<InMemory>,
    files: Mutex<Vec<StagedFile>>,
}

impl Files {
    async fn put(&self, path: &str, body: Vec<u8>) {
        let size = body.len() as u64;
        self.store
            .put(
                &Path::from(format!("stages/stage-1/{path}")),
                PutPayload::from(body),
            )
            .await
            .unwrap();
        self.files.lock().unwrap().push(StagedFile {
            path: path.into(),
            size,
            last_modified: None,
            etag: None,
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
        // The key is issued for reading only.
        assert_eq!(stage.access, StageAccess::Read);
        Ok(StageStore {
            store: self.store.clone(),
            root: Path::from("stages/stage-1"),
        })
    }
}

fn parquet() -> Vec<u8> {
    let schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Int64, false),
        Field::new("name", DataType::Utf8, true),
    ]));
    let batch = RecordBatch::try_new(
        schema.clone(),
        vec![
            Arc::new(Int64Array::from(vec![7, 8])) as ArrayRef,
            Arc::new(StringArray::from(vec![Some("gil"), None])),
        ],
    )
    .unwrap();
    let mut out = Vec::new();
    let mut w = ArrowWriter::try_new(&mut out, schema, None).unwrap();
    w.write(&batch).unwrap();
    w.close().unwrap();
    out
}

async fn files() -> Arc<Files> {
    let f = Arc::new(Files::default());
    f.put("csv/a.csv", b"id,name\n1,ann\n2,NA\n".to_vec()).await;
    f.put("csv/b.csv", b"id,name\n3,cy\n".to_vec()).await;
    f.put("p/one.parquet", parquet()).await;
    f.put(
        "j/x.json",
        b"{\"id\":4,\"name\":\"dee\"}\n{\"id\":5,\"name\":\"eve\"}\n".to_vec(),
    )
    .await;
    f
}

fn session(role: &str, files: &Arc<Files>, bare: bool) -> LakeSpaceSession {
    let mut s = LakeSpaceSession::new();
    s.set_policy_provider(Arc::new(Grants));
    s.set_role(role);
    s.set_stages(Arc::new(Stages { bare }));
    s.set_stage_storage(files.clone());
    s
}

async fn rows(role: &str, files: &Arc<Files>, sql: &str) -> Result<Vec<String>> {
    run(&mut session(role, files, false), sql)
}

/// Runs `sql` in `s`. A governed statement plans deeper than a test
/// thread's stack in a debug build, so it runs on a thread of its own, as
/// the policy tests do.
fn run(s: &mut LakeSpaceSession, sql: &str) -> Result<Vec<String>> {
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

/// NSQL-STG-001 (session half): one file or a folder of CSV by position,
/// Parquet and JSON by name, each in the stage's format or the read's.
#[tokio::test]
async fn nsql_stg_001_selects_each_format() {
    let f = files().await;
    // One CSV file, in the stage's format: the header is skipped, `$n`
    // names a column and NULL_IF holds.
    assert_eq!(
        rows(
            "reader",
            &f,
            "select $1, $2 from @lakespace.public.landing/csv/a.csv order by $1"
        )
        .await
        .unwrap(),
        ["1|ann", "2|NULL"]
    );
    // A folder, with an alias and a cast.
    assert_eq!(
        rows(
            "reader",
            &f,
            "select count(*), sum(cast($1 as bigint)) from @lakespace.public.landing/csv c"
        )
        .await
        .unwrap(),
        ["3|6"]
    );
    // Parquet and JSON in the read's format, by name.
    assert_eq!(
        rows(
            "reader",
            &f,
            "select id, name from @lakespace.public.landing/p (format => (type = parquet)) order by id"
        )
        .await
        .unwrap(),
        ["7|gil", "8|NULL"]
    );
    assert_eq!(
        rows(
            "reader",
            &f,
            "select name from @lakespace.public.landing/j/x.json (format => (type = json)) \
             where id > 4"
        )
        .await
        .unwrap(),
        ["eve"]
    );
    // Two stage reads joined, and a stage read in a subquery.
    assert_eq!(
        rows(
            "reader",
            &f,
            "select p.name, j.name from @lakespace.public.landing/p (format => (type = parquet)) p \
             join @lakespace.public.landing/j (format => (type = json)) j on j.id + 3 = p.id \
             order by p.id"
        )
        .await
        .unwrap(),
        ["gil|dee", "NULL|eve"]
    );
    assert_eq!(
        rows(
            "reader",
            &f,
            "select count(*) from (select $1 from @lakespace.public.landing/csv/b.csv)"
        )
        .await
        .unwrap(),
        ["1"]
    );
}

/// The stage's `READ` comes first, and what a read cannot serve is refused.
#[tokio::test]
async fn a_stage_read_refuses_what_it_cannot_serve() {
    let f = files().await;
    let csv = "select $1 from @lakespace.public.landing/csv";
    for (role, sql, code) in [
        ("writer", csv, ErrorCode::PermissionDenied),
        ("stranger", csv, ErrorCode::ObjectNotFound),
        (
            "reader",
            "select $1 from @lakespace.public.landing/none",
            ErrorCode::ObjectNotFound,
        ),
        (
            "reader",
            "select $1 from @lakespace.public.landing (format => (type = avro))",
            ErrorCode::FeatureUnsupported,
        ),
        (
            "reader",
            "select $1 from @lakespace.public.landing (format => (type = csv skip_rows = 1))",
            ErrorCode::FeatureUnsupported,
        ),
        (
            "reader",
            "create view lakespace.public.v as select $1 from @lakespace.public.landing/csv",
            ErrorCode::FeatureUnsupported,
        ),
    ] {
        let e = rows(role, &f, sql).await.unwrap_err();
        assert_eq!(e.code, code, "{role}: {sql}: {e:?}");
    }
    // A stage without a format needs one in the read.
    let mut s = session("reader", &f, true);
    let e = run(&mut s, csv).unwrap_err();
    assert_eq!(e.code, ErrorCode::InvalidProperty, "{e:?}");
    let out = run(
        &mut s,
        "select $2 from @lakespace.public.landing/csv/b.csv (format => (type = csv))",
    )
    .unwrap();
    assert_eq!(out, ["name", "cy"]);
}

/// A stage read parses as a table of the query, writes back as written,
/// and leaves the stage of `COPY INTO`, `LIST` and `REMOVE` alone; the
/// analysis reports it as a read of the stage, without parameters.
#[test]
fn a_stage_read_parses_and_analyses_as_a_stage() {
    let parser = lakespace_sql::LakeSpaceParser::new();
    let stmt = parser
        .parse_one("select $1 from @landing/in/a.csv (format => (type = csv header = true)) t")
        .unwrap();
    assert_eq!(stmt.stage_reads.len(), 1);
    assert_eq!(stmt.stage_reads[0].stage.path.as_deref(), Some("in/a.csv"));
    let sql = stmt.to_sql();
    assert!(
        sql.to_ascii_uppercase()
            .contains("@LANDING/IN/A.CSV (FORMAT => (TYPE = CSV HEADER = TRUE)) T"),
        "{sql}"
    );
    assert_eq!(
        parser.parse_one(&sql).unwrap().stage_reads,
        stmt.stage_reads
    );

    let a = analyze_parsed(&stmt, "lakespace", "public");
    assert_eq!(a.parameters.positional, 0);
    assert!(a.read_only());
    assert_eq!(a.objects.len(), 1);
    assert_eq!(a.objects[0].kind, Some(ObjectKind::Stage));
    assert_eq!(a.objects[0].access, Access::Read);
    assert_eq!(a.objects[0].name, ["lakespace", "public", "landing"]);

    for sql in [
        "copy into t from @landing",
        "list @landing/in",
        "remove @landing/in",
        "create pipe p as copy into t from @landing",
    ] {
        assert!(
            parser.parse_one(sql).unwrap().stage_reads.is_empty(),
            "{sql}"
        );
    }
    let unload = parser
        .parse_one("copy into @out from (select $1 from @landing)")
        .unwrap();
    assert_eq!(unload.stage_reads.len(), 1);
    assert_eq!(unload.stage_reads[0].stage.stage.to_string(), "landing");
}
