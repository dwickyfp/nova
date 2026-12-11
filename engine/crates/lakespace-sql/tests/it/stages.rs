//! Stages in the session (grammar/pipelines.md §1): their definitions, the
//! privileges that govern them, and resolving `@stage[/path]` for loading
//! and unloading. The privilege check comes first and fails closed; a stage
//! the role may not see is reported as missing. Listing and removing files
//! go through the session's stage storage, which this test keeps in memory;
//! without it they are `LAKESPACE_FEATURE_UNSUPPORTED`.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use arrow::array::RecordBatch;
use arrow::util::display::{ArrayFormatter, FormatOptions};
use async_trait::async_trait;
use datafusion::common::TableReference;
use lakespace_sql::ErrorCode;
use lakespace_sql::ast::StageRef;
use lakespace_sql::error::{LakeSpaceError, Result};
use lakespace_sql::plan::LakeSpaceSession;
use lakespace_sql::plan::connections::{
    ConnectionCatalog, ConnectionChange, ConnectionInfo, NewConnection,
};
use lakespace_sql::plan::policy::{PolicyProvider, Privilege, Securable, TablePolicy};
use lakespace_sql::plan::stages::{
    FileFormat, FormatType, NewStage, ResolvedStage, StageAccess, StageCatalog, StageChange,
    StageInfo, StageLocation, StageStorage, StagedFile, file_format, stage_path,
};

/// `maker` may create stages in `sales.public`; `reader` holds `READ` on
/// `landing`, `writer` `WRITE`, `viewer` `USAGE`; `stranger` holds nothing.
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
        let landing = |s: &TableReference| s.table() == "landing";
        Ok(match (role, privilege, object) {
            ("maker", Privilege::CreateStage, Securable::Schema { database, schema }) => {
                database == "sales" && schema == "public"
            }
            ("reader", Privilege::Read, Securable::Stage(s)) => landing(s),
            ("writer", Privilege::Write, Securable::Stage(s)) => landing(s),
            ("viewer", Privilege::Usage, Securable::Stage(s)) => landing(s),
            // External stages: `maker` may use the connections `partner`,
            // `pg` and `wide`, not `hidden`.
            ("maker", Privilege::Usage, Securable::Connection(c)) => {
                ["partner", "pg", "wide"].contains(&c.as_str())
            }
            _ => false,
        })
    }
}

/// Keeps stages in memory, as the gateway's catalog does: an ID per stage,
/// a revision that moves with each change, and records each call.
#[derive(Debug, Default)]
struct Store {
    rows: Mutex<BTreeMap<String, StageInfo>>,
    next: Mutex<u32>,
    calls: Mutex<Vec<String>>,
}

#[async_trait]
impl StageCatalog for Store {
    async fn create_stage(
        &self,
        name: &TableReference,
        new: &NewStage,
        replace: Option<&StageInfo>,
    ) -> Result<()> {
        let replace = replace.map(|s| (s.id.as_str(), s.revision));
        self.calls
            .lock()
            .unwrap()
            .push(format!("create {name} replace={replace:?}"));
        let mut rows = self.rows.lock().unwrap();
        let key = name.to_string();
        match (rows.get(&key), replace) {
            (Some(live), Some((id, revision))) if live.id == id && live.revision == revision => {}
            (Some(_), Some(_)) => {
                return Err(LakeSpaceError::new(ErrorCode::CatalogConflict, "moved"));
            }
            (Some(_), _) => return Err(LakeSpaceError::new(ErrorCode::ObjectExists, "exists")),
            (None, _) => {}
        }
        let mut next = self.next.lock().unwrap();
        *next += 1;
        let id = format!("stage-{next}");
        rows.insert(
            key,
            StageInfo {
                name: name.clone(),
                location: match &new.connection {
                    Some(connection) => StageLocation::External {
                        connection: connection.clone(),
                        url: None,
                    },
                    None => StageLocation::Internal {
                        prefix: format!("s3://lake/stages/{id}/"),
                        profile: "lake".into(),
                    },
                },
                id,
                revision: 1,
                path: new.path.clone(),
                format: new.format.clone(),
                owner_role: new.owner_role.clone(),
                comment: new.comment.clone(),
                created_at: None,
            },
        );
        Ok(())
    }

    async fn alter_stage(&self, stage: &StageInfo, change: &StageChange) -> Result<()> {
        self.calls
            .lock()
            .unwrap()
            .push(format!("alter {}", stage.name));
        let mut rows = self.rows.lock().unwrap();
        let row = rows
            .get_mut(&stage.name.to_string())
            .filter(|r| r.id == stage.id && r.revision == stage.revision)
            .ok_or_else(|| LakeSpaceError::new(ErrorCode::ObjectNotFound, "gone"))?;
        if let Some(p) = &change.path {
            row.path = p.clone();
        }
        if let Some(f) = &change.format {
            row.format = f.clone();
        }
        if let Some(c) = &change.comment {
            row.comment = c.clone();
        }
        row.revision += 1;
        Ok(())
    }

    async fn drop_stage(&self, stage: &StageInfo) -> Result<()> {
        self.calls
            .lock()
            .unwrap()
            .push(format!("drop {}", stage.name));
        let mut rows = self.rows.lock().unwrap();
        match rows.get(&stage.name.to_string()) {
            Some(r) if r.id == stage.id && r.revision == stage.revision => {
                rows.remove(&stage.name.to_string());
                Ok(())
            }
            _ => Err(LakeSpaceError::new(ErrorCode::ObjectNotFound, "gone")),
        }
    }

    async fn stages(
        &self,
        database: &str,
        name: Option<&TableReference>,
    ) -> Result<Vec<StageInfo>> {
        Ok(self
            .rows
            .lock()
            .unwrap()
            .values()
            .filter(|r| r.name.catalog() == Some(database))
            .filter(|r| name.is_none_or(|n| &r.name == n))
            .cloned()
            .collect())
    }
}

/// Files in memory, by stage ID; records what was asked. `objects` holds
/// the bytes of files put with [`put`], at `<stage id>/<path>`.
#[derive(Debug, Default)]
struct Files {
    files: Mutex<BTreeMap<String, Vec<StagedFile>>>,
    asked: Mutex<Vec<(String, Option<String>, StageAccess)>>,
    objects: datafusion::object_store::memory::InMemory,
}

/// Puts `bytes` at `path` of stage `id`, listed and readable.
async fn put(files: &Files, id: &str, path: &str, bytes: &[u8]) {
    use datafusion::object_store::ObjectStoreExt;
    files
        .files
        .lock()
        .unwrap()
        .entry(id.into())
        .or_default()
        .push(file(path, bytes.len() as u64));
    files
        .objects
        .put(
            &datafusion::object_store::path::Path::from(format!("{id}/{path}")),
            bytes.to_vec().into(),
        )
        .await
        .unwrap();
}

fn file(path: &str, size: u64) -> StagedFile {
    StagedFile {
        path: path.into(),
        size,
        last_modified: None,
        etag: Some(format!("etag-{path}")),
    }
}

#[async_trait]
impl StageStorage for Files {
    async fn list(&self, stage: &ResolvedStage) -> Result<Vec<StagedFile>> {
        self.asked
            .lock()
            .unwrap()
            .push((stage.id.clone(), stage.path.clone(), stage.access));
        let prefix = stage.path.as_ref().map(|p| format!("{p}/"));
        Ok(self
            .files
            .lock()
            .unwrap()
            .get(&stage.id)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|f| prefix.as_ref().is_none_or(|p| f.path.starts_with(p)))
            .collect())
    }

    async fn remove(&self, stage: &ResolvedStage, paths: &[String]) -> Result<u64> {
        let mut files = self.files.lock().unwrap();
        let held = files.entry(stage.id.clone()).or_default();
        let before = held.len();
        held.retain(|f| !paths.contains(&f.path));
        Ok((before - held.len()) as u64)
    }

    async fn store(
        &self,
        stage: &ResolvedStage,
    ) -> Result<lakespace_sql::plan::stages::StageStore> {
        Ok(lakespace_sql::plan::stages::StageStore {
            store: Arc::new(self.objects.clone()),
            root: datafusion::object_store::path::Path::from(stage.id.as_str()),
        })
    }
}

fn session(role: &str, store: &Arc<Store>, files: Option<&Arc<Files>>) -> LakeSpaceSession {
    let mut s = LakeSpaceSession::new();
    s.set_policy_provider(Arc::new(Grants));
    s.set_role(role);
    s.set_stages(store.clone());
    if let Some(f) = files {
        s.set_stage_storage(f.clone());
    }
    s
}

fn text(batches: &[RecordBatch]) -> Vec<Vec<String>> {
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
                    .collect(),
            );
        }
    }
    out
}

async fn rows(s: &mut LakeSpaceSession, sql: &str) -> Result<Vec<Vec<String>>> {
    Ok(text(&s.execute(sql).await?))
}

const LANDING: &str = "create stage sales.public.landing path = 'daily/' \
    format = (type = csv header = true delimiter = ';' null_if = ('', 'NA')) \
    comment = 'partner drops'";

fn reference(sql: &str) -> StageRef {
    // `@sales.public.landing/2026` written as the statements write it.
    let (stage, path) = match sql.split_once('/') {
        Some((s, p)) => (s, Some(p.to_owned())),
        None => (sql, None),
    };
    StageRef {
        stage: sqlparser::ast::ObjectName::from(
            stage
                .split('.')
                .map(sqlparser::ast::Ident::new)
                .collect::<Vec<_>>(),
        ),
        path,
    }
}

/// A stage is a schema object: created with `CREATE STAGE` on its schema,
/// owned by the creating role, described property by property, and seen
/// only by a role that holds a privilege on it.
#[tokio::test]
async fn a_stage_is_defined_and_seen_by_its_privileges() {
    let store = Arc::new(Store::default());
    let mut maker = session("maker", &store, None);
    rows(&mut maker, LANDING).await.unwrap();
    assert_eq!(
        store.calls.lock().unwrap().as_slice(),
        ["create sales.public.landing replace=None"]
    );
    let described = rows(&mut maker, "describe stage sales.public.landing")
        .await
        .unwrap();
    let value = |key: &str| {
        described
            .iter()
            .find(|r| r[0] == key)
            .map(|r| r[1].clone())
            .unwrap_or_else(|| panic!("{key}: {described:?}"))
    };
    assert_eq!(value("type"), "INTERNAL");
    assert_eq!(value("connection"), "NULL");
    assert_eq!(value("path"), "daily");
    assert_eq!(
        value("format"),
        "(TYPE = CSV HEADER = TRUE DELIMITER = ';' NULL_IF = ('', 'NA'))"
    );
    assert_eq!(value("owner_role"), "maker");
    assert_eq!(value("comment"), "partner drops");
    // The object ID a COPY INTO names its loaded files by.
    let id = value("object_id");
    assert_eq!(id, "stage-1", "DESCRIBE STAGE shows the stage's object ID");
    assert!(
        described.iter().all(|r| !r[1].contains("s3://")),
        "a stage's location is never shown: {described:?}"
    );

    // Each of READ, WRITE and USAGE lets a role see it; nothing does not.
    for role in ["reader", "writer", "viewer"] {
        let mut s = session(role, &store, None);
        let shown = rows(&mut s, "show stages in schema sales.public")
            .await
            .unwrap();
        assert_eq!(shown.len(), 1, "{role}");
        assert_eq!(shown[0][..4], ["landing", "sales", "public", "INTERNAL"]);
        rows(&mut s, "describe stage sales.public.landing")
            .await
            .unwrap();
    }
    let mut stranger = session("stranger", &store, None);
    assert!(
        rows(&mut stranger, "show stages in database sales")
            .await
            .unwrap()
            .is_empty()
    );
    let hidden = rows(&mut stranger, "describe stage sales.public.landing")
        .await
        .unwrap_err();
    assert_eq!(hidden.code, ErrorCode::ObjectNotFound);
    let missing = rows(&mut stranger, "describe stage sales.public.nothing")
        .await
        .unwrap_err();
    assert_eq!(
        missing.message.replace("nothing", "landing"),
        hidden.message,
        "a hidden stage and a missing one read the same"
    );
    assert!(
        rows(
            &mut maker,
            "show stages like 'LAND%' in schema sales.public"
        )
        .await
        .unwrap()
        .len()
            == 1
    );

    // Creating needs CREATE STAGE on the schema.
    let e = rows(&mut stranger, &LANDING.replace("landing", "mine"))
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::PermissionDenied);
    assert!(e.message.contains("CREATE STAGE"), "{}", e.message);
    let e = rows(&mut maker, "create stage sales.other.landing")
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::PermissionDenied);

    // Only its owner changes it: READ is not ownership.
    let mut reader = session("reader", &store, None);
    for sql in [
        "alter stage sales.public.landing set comment = 'x'",
        "drop stage sales.public.landing",
        "create or replace stage sales.public.landing",
    ] {
        let e = rows(&mut reader, sql).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::PermissionDenied, "{sql}");
    }
    rows(
        &mut maker,
        "alter stage sales.public.landing set path = 'weekly' format = (type = parquet)",
    )
    .await
    .unwrap();
    rows(&mut maker, "alter stage sales.public.landing unset comment")
        .await
        .unwrap();
    let shown = rows(&mut maker, "show stages in schema sales.public")
        .await
        .unwrap();
    assert_eq!(
        (
            shown[0][5].as_str(),
            shown[0][6].as_str(),
            shown[0][7].as_str()
        ),
        ("weekly", "(TYPE = PARQUET)", "3")
    );
    assert_eq!(shown[0][10], "NULL");

    // Exists, IF NOT EXISTS, OR REPLACE (a new ID), IF EXISTS.
    let e = rows(&mut maker, LANDING).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::ObjectExists);
    rows(
        &mut maker,
        &LANDING.replace("create stage", "create stage if not exists"),
    )
    .await
    .unwrap();
    rows(
        &mut maker,
        &LANDING.replace("create stage", "create or replace stage"),
    )
    .await
    .unwrap();
    let id = store.rows.lock().unwrap()["sales.public.landing"]
        .id
        .clone();
    assert_eq!(id, "stage-2", "a replaced stage is a new object");
    let shown = rows(&mut maker, "show stages in schema sales.public")
        .await
        .unwrap();
    assert_eq!(shown[0][11], "stage-2", "SHOW STAGES shows the new ID");
    rows(&mut maker, "drop stage sales.public.landing")
        .await
        .unwrap();
    rows(&mut maker, "drop stage if exists sales.public.landing")
        .await
        .unwrap();
    let e = rows(&mut maker, "drop stage sales.public.landing")
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::ObjectNotFound);
}

/// What is not served yet says so, and a property that is not a stage's
/// or not a format's is refused before anything is stored.
#[tokio::test]
async fn a_stage_refuses_what_it_cannot_serve() {
    let store = Arc::new(Store::default());
    let mut maker = session("maker", &store, None);
    for (sql, code) in [
        (
            "create stage sales.public.s connection = partner",
            ErrorCode::FeatureUnsupported,
        ),
        (
            "create stage sales.public.s path = '../other'",
            ErrorCode::InvalidProperty,
        ),
        (
            "create stage sales.public.s path = 's3://bucket/x'",
            ErrorCode::InvalidProperty,
        ),
        (
            "create stage sales.public.s format = (type = parquet header = true)",
            ErrorCode::InvalidProperty,
        ),
        (
            "create stage sales.public.s format = (type = csv strip_outer_array = true)",
            ErrorCode::InvalidProperty,
        ),
        (
            "create or replace stage if not exists sales.public.s",
            ErrorCode::PropertyConflict,
        ),
    ] {
        let e = rows(&mut maker, sql).await.unwrap_err();
        assert_eq!(e.code, code, "{sql}: {}", e.message);
    }
    assert!(store.calls.lock().unwrap().is_empty());

    // Without stage storage, LIST and REMOVE say they are not served yet,
    // after the privilege check.
    rows(&mut maker, "create stage sales.public.s")
        .await
        .unwrap();
    for sql in ["list @sales.public.s", "remove @sales.public.s"] {
        let e = rows(&mut maker, sql).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::FeatureUnsupported, "{sql}");
    }
    let mut stranger = session("stranger", &store, None);
    let e = rows(&mut stranger, "list @sales.public.s")
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::ObjectNotFound);

    // Without a stage catalog nothing is served.
    let mut bare = LakeSpaceSession::new();
    let e = rows(&mut bare, "create stage sales.public.s")
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::FeatureUnsupported);
}

/// The interface loading and unloading use: `resolve_stage` checks the
/// privilege for the access (READ to load, WRITE to unload) and returns the
/// stage's ID, revision, location and format; `check_stage` notices a
/// change made since.
#[tokio::test]
async fn a_stage_resolves_for_one_access_and_notices_a_change() {
    let store = Arc::new(Store::default());
    let mut maker = session("maker", &store, None);
    rows(&mut maker, LANDING).await.unwrap();
    let reader = session("reader", &store, None);
    let landing = reader
        .resolve_stage(&reference("sales.public.landing"), StageAccess::Read)
        .await
        .unwrap();
    assert_eq!(
        landing.name,
        TableReference::full("sales", "public", "landing")
    );
    assert_eq!(landing.id, "stage-1");
    assert_eq!(landing.revision, 1);
    assert_eq!(landing.path.as_deref(), Some("daily"), "the stage's PATH");
    assert_eq!(
        landing.location,
        StageLocation::Internal {
            prefix: "s3://lake/stages/stage-1/".into(),
            profile: "lake".into()
        }
    );
    let format = landing.format.clone().unwrap();
    assert_eq!(format.format_type, FormatType::Csv);
    assert_eq!(format.header, Some(true));
    assert_eq!(format.delimiter.as_deref(), Some(";"));
    assert_eq!(format.null_if, Some(vec!["".into(), "NA".into()]));
    assert_eq!(format.quote, None);

    // The reference's own path wins over the stage's.
    let dated = reader
        .resolve_stage(
            &reference("sales.public.landing/2026/12"),
            StageAccess::Read,
        )
        .await
        .unwrap();
    assert_eq!(dated.path.as_deref(), Some("2026/12"));
    let e = reader
        .resolve_stage(&reference("sales.public.landing/../x"), StageAccess::Read)
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::InvalidProperty);

    // Fail closed: READ is not WRITE, USAGE is neither, a stranger sees no
    // stage, and a missing stage is missing.
    let e = reader
        .resolve_stage(&reference("sales.public.landing"), StageAccess::Write)
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::PermissionDenied);
    let writer = session("writer", &store, None);
    let unload = writer
        .resolve_stage(&reference("sales.public.landing"), StageAccess::Write)
        .await
        .unwrap();
    assert_eq!(unload.access, StageAccess::Write);
    let viewer = session("viewer", &store, None);
    for access in [StageAccess::Read, StageAccess::Write] {
        let e = viewer
            .resolve_stage(&reference("sales.public.landing"), access)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::PermissionDenied, "{access:?}");
    }
    let stranger = session("stranger", &store, None);
    let e = stranger
        .resolve_stage(&reference("sales.public.landing"), StageAccess::Read)
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::ObjectNotFound);
    let e = reader
        .resolve_stage(&reference("sales.public.nothing"), StageAccess::Read)
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::ObjectNotFound);
    // The owner resolves for either access.
    maker
        .resolve_stage(&reference("sales.public.landing"), StageAccess::Write)
        .await
        .unwrap();

    // Before a commit: unchanged passes; altered, replaced or dropped is a
    // conflict.
    reader.check_stage(&landing).await.unwrap();
    rows(
        &mut maker,
        "alter stage sales.public.landing set comment = 'moved'",
    )
    .await
    .unwrap();
    let e = reader.check_stage(&landing).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::CatalogConflict);
    let altered = reader
        .resolve_stage(&reference("sales.public.landing"), StageAccess::Read)
        .await
        .unwrap();
    rows(
        &mut maker,
        &LANDING.replace("create stage", "create or replace stage"),
    )
    .await
    .unwrap();
    let e = reader.check_stage(&altered).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::CatalogConflict, "replaced");
    let replaced = reader
        .resolve_stage(&reference("sales.public.landing"), StageAccess::Read)
        .await
        .unwrap();
    rows(&mut maker, "drop stage sales.public.landing")
        .await
        .unwrap();
    let e = reader.check_stage(&replaced).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::CatalogConflict, "dropped");
}

/// `LIST` reads with `READ` and `REMOVE` writes with `WRITE`, through the
/// session's stage storage, below the path the reference names.
#[tokio::test]
async fn list_and_remove_go_through_stage_storage_with_their_privilege() {
    let store = Arc::new(Store::default());
    let files = Arc::new(Files::default());
    let mut maker = session("maker", &store, Some(&files));
    rows(&mut maker, "create stage sales.public.landing")
        .await
        .unwrap();
    files.files.lock().unwrap().insert(
        "stage-1".into(),
        vec![
            file("2026/a.csv", 10),
            file("2026/b.json", 20),
            file("2025/c.csv", 30),
        ],
    );
    let mut reader = session("reader", &store, Some(&files));
    let listed = rows(&mut reader, "list @sales.public.landing")
        .await
        .unwrap();
    assert_eq!(listed.len(), 3);
    assert_eq!(listed[0], ["2026/a.csv", "10", "NULL", "etag-2026/a.csv"]);
    let csv = rows(&mut reader, "list @sales.public.landing/2026 like '%.CSV'")
        .await
        .unwrap();
    assert_eq!(csv.len(), 1);
    assert_eq!(csv[0][0], "2026/a.csv");
    assert_eq!(
        files.asked.lock().unwrap().last().unwrap(),
        &("stage-1".into(), Some("2026".into()), StageAccess::Read)
    );

    // READ does not remove; WRITE does not list.
    let e = rows(&mut reader, "remove @sales.public.landing")
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::PermissionDenied);
    let mut writer = session("writer", &store, Some(&files));
    let e = rows(&mut writer, "list @sales.public.landing")
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::PermissionDenied);
    let removed = rows(
        &mut writer,
        "remove @sales.public.landing/2026 like '%.csv'",
    )
    .await
    .unwrap();
    assert_eq!(removed, [["1"]]);
    let left = rows(&mut reader, "list @sales.public.landing")
        .await
        .unwrap();
    let names: Vec<&str> = left.iter().map(|r| r[0].as_str()).collect();
    assert_eq!(names, ["2026/b.json", "2025/c.csv"]);
    let none = rows(&mut writer, "remove @sales.public.landing like 'x%'")
        .await
        .unwrap();
    assert_eq!(none, [["0"]]);

    // A path that names one file removes that file.
    let one = rows(&mut writer, "remove @sales.public.landing/2025/c.csv")
        .await
        .unwrap();
    assert_eq!(one, [["1"]]);
    let left = rows(&mut reader, "list @sales.public.landing")
        .await
        .unwrap();
    let names: Vec<&str> = left.iter().map(|r| r[0].as_str()).collect();
    assert_eq!(names, ["2026/b.json"]);
    let missing = rows(&mut writer, "remove @sales.public.landing/2025/c.csv")
        .await
        .unwrap();
    assert_eq!(missing, [["0"]]);
}

/// The checked forms the catalog stores.
#[test]
fn stage_paths_and_formats_are_checked() {
    assert_eq!(stage_path("/daily/").unwrap().as_deref(), Some("daily"));
    assert_eq!(stage_path("a/b").unwrap().as_deref(), Some("a/b"));
    assert_eq!(stage_path("").unwrap(), None);
    for bad in ["a//b", "./a", "a/..", "s3://b/k", "a\\b"] {
        assert_eq!(
            stage_path(bad).unwrap_err().code,
            ErrorCode::InvalidProperty,
            "{bad}"
        );
    }
    let mut csv = FileFormat::new(FormatType::Csv);
    csv.skip_rows = Some(1);
    csv.quote = Some("'".into());
    assert_eq!(csv.text(), "(TYPE = CSV QUOTE = '''' SKIP_ROWS = 1)");
    assert!(file_format(&[]).is_err());
}

/// The account's connections, in memory.
#[derive(Debug, Default)]
struct Connections {
    rows: Mutex<BTreeMap<String, ConnectionInfo>>,
}

impl Connections {
    fn with(list: &[(&str, &str, &str)]) -> Arc<Self> {
        let c = Self::default();
        for (name, kind, endpoint) in list {
            c.rows.lock().unwrap().insert(
                (*name).into(),
                ConnectionInfo {
                    id: "00000000-0000-0000-0000-000000000001".into(),
                    endpoint_revision: 1,
                    name: (*name).into(),
                    connector_type: (*kind).into(),
                    endpoint: (*endpoint).into(),
                    secret: "aws://partner".into(),
                    owner_role: Some("admin".into()),
                    comment: None,
                    created_at: None,
                },
            );
        }
        Arc::new(c)
    }
}

#[async_trait]
impl ConnectionCatalog for Connections {
    async fn create_connection(&self, _: &NewConnection, _: bool) -> Result<()> {
        unreachable!("not created here")
    }
    async fn drop_connection(&self, name: &str) -> Result<()> {
        self.rows.lock().unwrap().remove(name);
        Ok(())
    }
    async fn alter_connection(&self, _: &str, _: &ConnectionChange) -> Result<()> {
        unreachable!("not altered here")
    }
    async fn connections(&self, name: Option<&str>) -> Result<Vec<ConnectionInfo>> {
        Ok(self
            .rows
            .lock()
            .unwrap()
            .values()
            .filter(|c| name.is_none_or(|n| c.name == n))
            .cloned()
            .collect())
    }
}

/// A stage on an S3 connection reads the files where they are: creating
/// one needs `USAGE` on the connection, the connection is fixed, the stage
/// is read-only, and its location is resolved from the connection only
/// after the privilege check, never shown.
#[tokio::test]
async fn an_external_stage_reads_its_connections_location() {
    let store = Arc::new(Store::default());
    let connections = Connections::with(&[
        ("partner", "S3", "s3://partner-drops/orders/"),
        ("hidden", "S3", "s3://secret-bucket"),
        ("pg", "POSTGRES", "postgres://db.internal:5432/app"),
        ("wide", "S3", "s3://partner-drops/*"),
    ]);
    let with = |role: &str| {
        let mut s = session(role, &store, None);
        s.set_connections(connections.clone());
        s
    };
    let mut maker = with("maker");
    for (sql, code) in [
        ("hidden", ErrorCode::ObjectNotFound),
        ("missing", ErrorCode::ObjectNotFound),
        ("pg", ErrorCode::InvalidProperty),
        ("wide", ErrorCode::InvalidProperty),
    ] {
        let e = rows(
            &mut maker,
            &format!("create stage sales.public.landing connection = {sql}"),
        )
        .await
        .unwrap_err();
        assert_eq!(e.code, code, "{sql}: {e}");
        assert!(
            !e.message.contains("s3://") && !e.message.contains("postgres://"),
            "{e}"
        );
    }
    assert!(store.rows.lock().unwrap().is_empty());
    rows(
        &mut maker,
        "create stage sales.public.landing connection = Partner path = 'daily' \
         format = (type = csv)",
    )
    .await
    .unwrap();
    let described = rows(&mut maker, "describe stage sales.public.landing")
        .await
        .unwrap();
    let value = |key: &str| {
        described
            .iter()
            .find(|r| r[0] == key)
            .map(|r| r[1].clone())
            .unwrap_or_else(|| panic!("{key}: {described:?}"))
    };
    assert_eq!(value("type"), "EXTERNAL");
    assert_eq!(value("connection"), "partner");
    assert!(
        described.iter().all(|r| !r[1].contains("s3://")),
        "an external stage's location is never shown: {described:?}"
    );
    let e = rows(
        &mut maker,
        "alter stage sales.public.landing set connection = wide",
    )
    .await
    .unwrap_err();
    assert_eq!(e.code, ErrorCode::InvalidProperty);

    // Reading resolves the location from the connection.
    let reader = with("reader");
    let resolved = reader
        .resolve_stage(&reference("sales.public.landing"), StageAccess::Read)
        .await
        .unwrap();
    assert_eq!(
        resolved.location,
        StageLocation::External {
            connection: "partner".into(),
            url: Some("s3://partner-drops/orders".into()),
        }
    );
    assert_eq!(resolved.path.as_deref(), Some("daily"));
    // Writing is refused: an external stage is read-only.
    let writer = with("writer");
    let e = writer
        .resolve_stage(&reference("sales.public.landing"), StageAccess::Write)
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::FeatureUnsupported);
    // A stranger learns nothing, the location included.
    let stranger = with("stranger");
    let e = stranger
        .resolve_stage(&reference("sales.public.landing"), StageAccess::Read)
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::ObjectNotFound);
    // A connection dropped since is reported, never guessed.
    connections.drop_connection("partner").await.unwrap();
    let e = reader
        .resolve_stage(&reference("sales.public.landing"), StageAccess::Read)
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::ObjectNotFound);
}

/// `GET @stage/path` (W5, Attach From a stage): one file's bytes with READ.
async fn get(s: &mut LakeSpaceSession, sql: &str) -> Result<(String, i64, Vec<u8>)> {
    let batches = s.execute(sql).await?;
    let b = &batches[0];
    assert_eq!(b.num_rows(), 1);
    let path = b
        .column(0)
        .as_any()
        .downcast_ref::<arrow::array::StringArray>()
        .unwrap();
    let size = b
        .column(1)
        .as_any()
        .downcast_ref::<arrow::array::Int64Array>()
        .unwrap();
    let content = b
        .column(2)
        .as_any()
        .downcast_ref::<arrow::array::BinaryArray>()
        .unwrap();
    Ok((
        path.value(0).to_owned(),
        size.value(0),
        content.value(0).to_vec(),
    ))
}

/// A stage `landing` with three files, and the storage holding them.
async fn landing() -> (Arc<Store>, Arc<Files>) {
    let store = Arc::new(Store::default());
    let files = Arc::new(Files::default());
    let mut maker = session("maker", &store, Some(&files));
    rows(&mut maker, "create stage sales.public.landing")
        .await
        .unwrap();
    put(&files, "stage-1", "2026/a.csv", b"id\n1\n").await;
    put(&files, "stage-1", "2026/ab.csv", b"id\n2\n").await;
    put(&files, "stage-1", "top.json", b"{}").await;
    (store, files)
}

#[tokio::test]
async fn get_returns_one_file_of_a_stage_with_read() {
    let (store, files) = landing().await;
    let mut reader = session("reader", &store, Some(&files));
    assert_eq!(
        get(&mut reader, "get @sales.public.landing/2026/a.csv")
            .await
            .unwrap(),
        ("2026/a.csv".into(), 5, b"id\n1\n".to_vec())
    );
    assert_eq!(
        get(&mut reader, "get @sales.public.landing/top.json")
            .await
            .unwrap(),
        ("top.json".into(), 2, b"{}".to_vec())
    );
    // A folder, a prefix of a file's name and a missing file are no file.
    for path in ["2026", "2026/a", "2026/zz.csv"] {
        let e = get(&mut reader, &format!("get @sales.public.landing/{path}"))
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::ObjectNotFound, "{path}: {e}");
    }
    // GET names a file.
    let e = get(&mut reader, "get @sales.public.landing")
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::SyntaxError);
}

#[tokio::test]
async fn get_is_refused_as_list_is_without_read() {
    let (store, files) = landing().await;
    for role in ["writer", "viewer", "nobody"] {
        let mut s = session(role, &store, Some(&files));
        let listed = rows(&mut s, "list @sales.public.landing")
            .await
            .unwrap_err();
        let got = get(&mut s, "get @sales.public.landing/2026/a.csv")
            .await
            .unwrap_err();
        assert_eq!(got.code, listed.code, "{role}: {got}");
        assert!(!got.message.contains("a.csv"), "{role}: {got}");
    }
    let mut nobody = session("nobody", &store, Some(&files));
    let e = get(&mut nobody, "get @sales.public.landing/2026/a.csv")
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::ObjectNotFound);
}

#[tokio::test]
async fn get_refuses_a_file_over_the_session_limit() {
    let (store, files) = landing().await;
    let mut reader = session("reader", &store, Some(&files));
    reader.set_stage_get_max_bytes(4);
    let e = get(&mut reader, "get @sales.public.landing/2026/a.csv")
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::InvalidProperty);
    assert!(e.message.contains("at most 4 bytes"), "{e}");
    reader.set_stage_get_max_bytes(5);
    assert_eq!(
        get(&mut reader, "get @sales.public.landing/2026/a.csv")
            .await
            .unwrap()
            .1,
        5
    );
    assert_eq!(reader.stage_get(), Some(5));
    assert_eq!(LakeSpaceSession::new().stage_get(), None);
}

#[tokio::test]
async fn get_refuses_a_path_that_leaves_its_folder() {
    let (store, files) = landing().await;
    let mut reader = session("reader", &store, Some(&files));
    for path in [
        "2026/../top.json",
        "./top.json",
        "2026/./a.csv",
        "../landing/top.json",
    ] {
        let e = get(&mut reader, &format!("get @sales.public.landing/{path}"))
            .await
            .unwrap_err();
        assert!(
            matches!(e.code, ErrorCode::InvalidProperty | ErrorCode::SyntaxError),
            "{path}: {e}"
        );
    }
    // `//` starts a comment: the path ends before it, at a folder.
    let e = get(&mut reader, "get @sales.public.landing/2026//a.csv")
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::ObjectNotFound);
    assert!(e.message.contains("file 2026 "), "{e}");
}

/// The bytes stored at `path` of stage `id`, or `None`.
async fn stored(files: &Files, id: &str, path: &str) -> Option<Vec<u8>> {
    use datafusion::object_store::ObjectStoreExt;
    let location = datafusion::object_store::path::Path::from(format!("{id}/{path}"));
    let found = files.objects.get(&location).await.ok()?;
    Some(found.bytes().await.unwrap().to_vec())
}

/// `PUT 'file://<name>' @stage[/path]` (W5, stage upload): the file the
/// client sends with the statement, written with `WRITE` on the stage.
#[tokio::test]
async fn put_writes_the_sent_file_below_the_stage_with_write() {
    let (store, files) = landing().await;
    let mut writer = session("writer", &store, Some(&files));
    writer.set_upload(b"id\n3\n".to_vec());
    assert_eq!(
        rows(
            &mut writer,
            "put 'file:///tmp/drops/c.csv' @sales.public.landing/2026"
        )
        .await
        .unwrap(),
        vec![vec!["c.csv", "2026/c.csv", "5", "UPLOADED"]]
    );
    assert_eq!(
        stored(&files, "stage-1", "2026/c.csv").await,
        Some(b"id\n3\n".to_vec())
    );
    // At the stage's top, with an empty file.
    writer.set_upload(Vec::new());
    assert_eq!(
        rows(&mut writer, "put 'file://empty.txt' @sales.public.landing")
            .await
            .unwrap(),
        vec![vec!["empty.txt", "empty.txt", "0", "UPLOADED"]]
    );
    assert_eq!(
        stored(&files, "stage-1", "empty.txt").await,
        Some(Vec::new())
    );
    // The file is taken once: a PUT the client sent nothing with is refused.
    let e = rows(&mut writer, "put 'file://d.csv' @sales.public.landing")
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::InvalidProperty);
    assert!(e.message.contains("none was sent"), "{e}");
    assert_eq!(stored(&files, "stage-1", "d.csv").await, None);
}

#[tokio::test]
async fn put_keeps_a_file_of_the_same_name_unless_overwrite_is_true() {
    let (store, files) = landing().await;
    let mut writer = session("writer", &store, Some(&files));
    for sql in [
        "put 'file://a.csv' @sales.public.landing/2026",
        "put 'file://a.csv' @sales.public.landing/2026 overwrite = false",
    ] {
        writer.set_upload(b"id\n9\n".to_vec());
        let e = rows(&mut writer, sql).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::ObjectExists, "{sql}: {e}");
        assert!(e.message.contains("2026/a.csv already exists"), "{e}");
        assert_eq!(
            e.hint.as_deref(),
            Some("PUT ... OVERWRITE = TRUE replaces it")
        );
        assert_eq!(
            stored(&files, "stage-1", "2026/a.csv").await,
            Some(b"id\n1\n".to_vec())
        );
    }
    writer.set_upload(b"id\n9\n".to_vec());
    rows(
        &mut writer,
        "put 'file://a.csv' @sales.public.landing/2026 overwrite = true",
    )
    .await
    .unwrap();
    assert_eq!(
        stored(&files, "stage-1", "2026/a.csv").await,
        Some(b"id\n9\n".to_vec())
    );
}

#[tokio::test]
async fn put_needs_write_on_the_stage_and_respects_the_session_limit() {
    let (store, files) = landing().await;
    // READ is not WRITE; a role that cannot see the stage is told it is missing.
    for (role, code) in [
        ("reader", ErrorCode::PermissionDenied),
        ("viewer", ErrorCode::PermissionDenied),
        ("nobody", ErrorCode::ObjectNotFound),
    ] {
        let mut s = session(role, &store, Some(&files));
        s.set_upload(b"x".to_vec());
        let e = rows(&mut s, "put 'file://x.csv' @sales.public.landing")
            .await
            .unwrap_err();
        assert_eq!(e.code, code, "{role}: {e}");
    }
    assert_eq!(stored(&files, "stage-1", "x.csv").await, None);
    let mut writer = session("writer", &store, Some(&files));
    writer.set_stage_get_max_bytes(4);
    writer.set_upload(b"12345".to_vec());
    let e = rows(&mut writer, "put 'file://x.csv' @sales.public.landing")
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::InvalidProperty);
    assert!(e.message.contains("at most 4 bytes"), "{e}");
    assert_eq!(stored(&files, "stage-1", "x.csv").await, None);
    // Without stage storage nothing is written.
    let mut bare = session("writer", &store, None);
    bare.set_upload(b"x".to_vec());
    let e = rows(&mut bare, "put 'file://x.csv' @sales.public.landing")
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::FeatureUnsupported);
}

#[tokio::test]
async fn put_names_one_quoted_file_and_takes_overwrite_only() {
    let (store, files) = landing().await;
    let mut writer = session("writer", &store, Some(&files));
    for (sql, says) in [
        // Unquoted, `//` would start a comment.
        ("put file://a.csv @sales.public.landing", "in quotes"),
        ("put 'a.csv' @sales.public.landing", "'file://<name>'"),
        ("put 'file:///tmp/' @sales.public.landing", "one file"),
        ("put 'file://..' @sales.public.landing", "one file"),
        (
            "put 'file://a.csv' @sales.public.landing auto_compress = true",
            "OVERWRITE only",
        ),
        (
            "put 'file://a.csv' @sales.public.landing overwrite = maybe",
            "TRUE or FALSE",
        ),
    ] {
        writer.set_upload(b"x".to_vec());
        let e = rows(&mut writer, sql).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::SyntaxError, "{sql}: {e}");
        assert!(e.message.contains(says), "{sql}: {e}");
        writer.clear_upload();
    }
    let parsed = lakespace_sql::parser::LakeSpaceParser::new()
        .parse_one("PUT 'file:///tmp/a.csv' @sales.public.landing/2026 OVERWRITE = TRUE")
        .unwrap();
    assert_eq!(
        parsed.statement.to_string(),
        "PUT 'file://a.csv' @sales.public.landing/2026 OVERWRITE = TRUE"
    );
    assert_eq!(parsed.statement.kind_name(), "put");
}
