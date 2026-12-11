//! Stages (grammar/pipelines.md §1): `CREATE | ALTER | DROP STAGE`, `SHOW
//! STAGES`, `DESCRIBE STAGE`, `LIST` and `REMOVE`, and the resolution of
//! `@stage[/path]` that loading and unloading (`COPY INTO`, pipes) use.
//!
//! - **A schema object.** A stage has a `database.schema.name` name in the
//!   same name space as the schema's tables, an owner, a comment and a
//!   revision. Creating one needs `CREATE STAGE` on its schema; reading its
//!   files needs `READ`, writing or removing them `WRITE`; seeing it needs
//!   `USAGE`, `READ` or `WRITE`; altering, replacing or dropping it needs its
//!   ownership. The creating role owns it.
//! - **Internal stages.** A stage without `CONNECTION` keeps its files under
//!   a prefix LakeSpace manages beneath the database's storage root, named by the
//!   stage's object ID, so a rename never moves files and a new stage of the
//!   same name never sees an old one's. Users name files through `@stage`
//!   only, never by location.
//! - **External stages.** A stage on a `CONNECTION` of type `S3` reads the
//!   files under the connection's `ENDPOINT` (`s3://bucket[/prefix]`), where
//!   they already are. Creating one needs `USAGE` on the connection besides
//!   `CREATE STAGE` on the schema; the connection is fixed at `CREATE`. An
//!   external stage is read-only: `LIST`, `COPY INTO` a table and `SELECT
//!   ... FROM @s`. The connection's endpoint is resolved when a statement
//!   resolves the stage ([`StageLocation::External`]`::url`), after the
//!   privilege check, and is never shown. The session's [`StageStorage`]
//!   hook issues credentials for the files.
//! - **For loading.** [`LakeSpaceSession::resolve_stage`] checks the caller's
//!   privilege for the access asked (fail closed) and returns the stage's
//!   opaque ID, revision, location and default format;
//!   [`LakeSpaceSession::check_stage`] tells, before a commit, whether the stage
//!   is still that revision.

use std::sync::Arc;
use std::time::SystemTime;

use arrow::array::{Array, ArrayRef, Int64Array, StringArray, TimestampMicrosecondArray};
use arrow::datatypes::{DataType, Field, Schema, TimeUnit};
use arrow::record_batch::RecordBatch;
use async_trait::async_trait;
use datafusion::common::TableReference;
use sqlparser::ast::ObjectName;

use crate::ast::{
    Alter, AlterAction, Create, CreateBody, Drop, Property, PropertyValue, Show, StageFiles,
    StagePut, StageRef,
};
use crate::error::{ErrorCode, LakeSpaceError, Result};

use super::discovery::Within;
use super::{LakeSpaceSession, engine_error, policy};

/// A file format's `TYPE`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FormatType {
    Parquet,
    Csv,
    Json,
    Avro,
    Orc,
}

impl FormatType {
    pub fn as_str(self) -> &'static str {
        match self {
            FormatType::Parquet => "PARQUET",
            FormatType::Csv => "CSV",
            FormatType::Json => "JSON",
            FormatType::Avro => "AVRO",
            FormatType::Orc => "ORC",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Some(match s.to_ascii_uppercase().as_str() {
            "PARQUET" => FormatType::Parquet,
            "CSV" => FormatType::Csv,
            "JSON" => FormatType::Json,
            "AVRO" => FormatType::Avro,
            "ORC" => FormatType::Orc,
            _ => return None,
        })
    }
}

/// `FORMAT = (TYPE = ... options)`: what a stage's files are, unless a
/// statement says otherwise. Each option is `None` when not given.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileFormat {
    pub format_type: FormatType,
    /// CSV: the first line names the columns.
    pub header: Option<bool>,
    /// CSV.
    pub delimiter: Option<String>,
    /// CSV.
    pub quote: Option<String>,
    /// CSV: strings read as NULL.
    pub null_if: Option<Vec<String>>,
    /// CSV: lines skipped before the data.
    pub skip_rows: Option<i64>,
    /// CSV.
    pub encoding: Option<String>,
    /// JSON: one array of records rather than one record per line.
    pub strip_outer_array: Option<bool>,
}

impl FileFormat {
    pub fn new(format_type: FormatType) -> Self {
        Self {
            format_type,
            header: None,
            delimiter: None,
            quote: None,
            null_if: None,
            skip_rows: None,
            encoding: None,
            strip_outer_array: None,
        }
    }

    /// The format as written: `(TYPE = CSV HEADER = TRUE ...)`.
    pub fn text(&self) -> String {
        let quote = |s: &str| format!("'{}'", s.replace('\'', "''"));
        let mut out = format!("(TYPE = {}", self.format_type.as_str());
        if let Some(b) = self.header {
            out.push_str(&format!(" HEADER = {}", if b { "TRUE" } else { "FALSE" }));
        }
        if let Some(s) = &self.delimiter {
            out.push_str(&format!(" DELIMITER = {}", quote(s)));
        }
        if let Some(s) = &self.quote {
            out.push_str(&format!(" QUOTE = {}", quote(s)));
        }
        if let Some(list) = &self.null_if {
            let items: Vec<String> = list.iter().map(|s| quote(s)).collect();
            out.push_str(&format!(" NULL_IF = ({})", items.join(", ")));
        }
        if let Some(n) = self.skip_rows {
            out.push_str(&format!(" SKIP_ROWS = {n}"));
        }
        if let Some(s) = &self.encoding {
            out.push_str(&format!(" ENCODING = {}", quote(s)));
        }
        if let Some(b) = self.strip_outer_array {
            out.push_str(&format!(
                " STRIP_OUTER_ARRAY = {}",
                if b { "TRUE" } else { "FALSE" }
            ));
        }
        out.push(')');
        out
    }
}

/// A stage to create. Only internal stages are created today.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewStage {
    /// The account connection of an external stage (`CONNECTION`); `None`
    /// for an internal one.
    pub connection: Option<String>,
    /// A folder under the stage's prefix its files are read from and
    /// written to by default (`PATH`); `None` for the prefix itself.
    pub path: Option<String>,
    pub format: Option<FileFormat>,
    pub owner_role: Option<String>,
    pub comment: Option<String>,
}

/// A change to a stage: each `Some` replaces that property.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct StageChange {
    pub path: Option<Option<String>>,
    pub format: Option<Option<FileFormat>>,
    pub comment: Option<Option<String>>,
}

/// Where a stage's files are.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StageLocation {
    /// Under a prefix LakeSpace manages: `prefix` (a storage URL ending in `/`)
    /// in the storage profile named `profile`. The profile names how the
    /// gateway obtains credentials after authorization; it is never a
    /// credential itself.
    Internal { prefix: String, profile: String },
    /// Under the `ENDPOINT` of the account connection `connection`.
    /// `url` is that endpoint (`s3://bucket[/prefix]`, checked by
    /// [`external_url`]), filled only when a statement resolves the stage
    /// for its files; `None` in the catalog's listing.
    External {
        connection: String,
        url: Option<String>,
    },
}

/// A stage as the catalog records it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StageInfo {
    pub name: TableReference,
    /// The opaque, stable object ID.
    pub id: String,
    /// Changes with every `ALTER` or `OR REPLACE`.
    pub revision: i64,
    pub location: StageLocation,
    pub path: Option<String>,
    pub format: Option<FileFormat>,
    pub owner_role: Option<String>,
    pub comment: Option<String>,
    pub created_at: Option<SystemTime>,
}

/// One file of a stage, relative to the stage.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StagedFile {
    /// The path below the stage's prefix, without a leading `/`.
    pub path: String,
    pub size: u64,
    pub last_modified: Option<SystemTime>,
    /// The object store's ETag or content hash, when it has one.
    pub etag: Option<String>,
}

/// Keeps a database's stages.
#[async_trait]
pub trait StageCatalog: Send + Sync {
    /// Records `new` as `name`, or replaces the live stage `replace` with a
    /// new object of the same name. A live object of that name otherwise
    /// is `LAKESPACE_OBJECT_EXISTS`; a schema that does not exist is
    /// `LAKESPACE_OBJECT_NOT_FOUND`; `replace` no longer at its revision is
    /// `LAKESPACE_CATALOG_CONFLICT`.
    async fn create_stage(
        &self,
        name: &TableReference,
        new: &NewStage,
        replace: Option<&StageInfo>,
    ) -> Result<()>;
    /// Changes the live stage `stage`, a compare-and-swap on its revision.
    async fn alter_stage(&self, stage: &StageInfo, change: &StageChange) -> Result<()>;
    /// Drops the live stage `stage`, a compare-and-swap on its revision.
    async fn drop_stage(&self, stage: &StageInfo) -> Result<()>;
    /// The live stages of `database`, or the one named `name`.
    async fn stages(&self, database: &str, name: Option<&TableReference>)
    -> Result<Vec<StageInfo>>;
}

/// Where a stage's files are read: an object store holding credentials
/// scoped to the stage, and the stage's prefix in it. A file's
/// [`StagedFile::path`] is below `root`.
#[derive(Debug, Clone)]
pub struct StageStore {
    pub store: Arc<dyn datafusion::object_store::ObjectStore>,
    pub root: datafusion::object_store::path::Path,
}

/// Reads and removes a stage's files, with credentials scoped to it.
#[async_trait]
pub trait StageStorage: Send + Sync {
    /// The files under `stage`'s prefix and `path` within it.
    async fn list(&self, stage: &ResolvedStage) -> Result<Vec<StagedFile>>;
    /// Removes `files` (paths relative to the stage); returns how many.
    async fn remove(&self, stage: &ResolvedStage, files: &[String]) -> Result<u64>;
    /// The store `stage`'s files are read from (`COPY INTO` a table), with
    /// credentials issued for `stage` only.
    async fn store(&self, stage: &ResolvedStage) -> Result<StageStore> {
        let _ = stage;
        Err(unsupported("reading the files of a stage"))
    }
}

/// The default largest file `GET @stage/path` returns: 2 MiB, the app's
/// attachment limit.
pub const STAGE_GET_MAX_BYTES: u64 = 2 * 1024 * 1024;

/// What a statement may do with a stage's files.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StageAccess {
    /// Read or list them (`COPY INTO` a table, `LIST`, `SELECT ... FROM @s`).
    Read,
    /// Write or remove them (`COPY INTO @s`, `REMOVE`).
    Write,
}

/// A stage reference resolved for one access by the caller's active role.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedStage {
    pub name: TableReference,
    pub id: String,
    pub revision: i64,
    pub location: StageLocation,
    /// The folder within the stage the reference names: the reference's
    /// own path, else the stage's `PATH`, else `None` (the whole stage).
    pub path: Option<String>,
    /// The stage's default format, for the statement's options to merge
    /// into.
    pub format: Option<FileFormat>,
    pub access: StageAccess,
}

fn unsupported(what: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!("{what} is not served yet"),
    )
}

fn not_found(name: &TableReference) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::ObjectNotFound,
        format!("stage {name} does not exist"),
    )
}

/// `Ok` when `stage` is still the live stage of its name in `catalog` at
/// the revision it was resolved at; `LAKESPACE_CATALOG_CONFLICT` otherwise.
pub(crate) async fn still_current(catalog: &dyn StageCatalog, stage: &ResolvedStage) -> Result<()> {
    let database = stage.name.catalog().unwrap_or_default();
    let live = catalog
        .stages(database, Some(&stage.name))
        .await?
        .into_iter()
        .find(|s| s.name == stage.name);
    match live {
        Some(s) if s.id == stage.id && s.revision == stage.revision => Ok(()),
        _ => Err(LakeSpaceError::new(
            ErrorCode::CatalogConflict,
            format!("stage {} changed while the statement ran", stage.name),
        )
        .with_hint("run the statement again")),
    }
}

/// The connector type an external stage's connection must have.
pub const EXTERNAL_STAGE_CONNECTOR: &str = "S3";

/// The location of an external stage, from its connection's `ENDPOINT`:
/// `s3://bucket[/prefix]`, normalized without a trailing `/`. The bucket is
/// an S3 bucket name; each prefix folder holds letters, digits and `-`,
/// `_`, `.` or `=` only, and is not `.` or `..`, so the location cannot
/// widen a storage policy. `LAKESPACE_INVALID_PROPERTY` otherwise, without
/// repeating the endpoint.
pub fn external_url(endpoint: &str) -> Result<String> {
    let invalid = || {
        LakeSpaceError::new(
            ErrorCode::InvalidProperty,
            "an external stage needs an S3 connection whose ENDPOINT names a bucket and optional folder using the S3 URI scheme",
        )
    };
    let rest = endpoint.strip_prefix("s3://").ok_or_else(invalid)?;
    let rest = rest.trim_end_matches('/');
    let (bucket, prefix) = rest.split_once('/').unwrap_or((rest, ""));
    let bucket_ok = (3..=63).contains(&bucket.len())
        && bucket
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'.')
        && !bucket.starts_with(['-', '.'])
        && !bucket.ends_with(['-', '.']);
    let prefix_ok = prefix.is_empty()
        || prefix.split('/').all(|s| {
            !s.is_empty()
                && s != "."
                && s != ".."
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'='))
        });
    if !bucket_ok || !prefix_ok {
        return Err(invalid());
    }
    Ok(format!("s3://{rest}"))
}

/// A folder path as written in `PATH` or after `@stage/`: segments without
/// `.`, `..` or empty parts, no leading `/`. `LAKESPACE_INVALID_PROPERTY`
/// otherwise.
pub fn stage_path(path: &str) -> Result<Option<String>> {
    let trimmed = path.trim_matches('/');
    if trimmed.is_empty() {
        return Ok(None);
    }
    let bad = trimmed.split('/').any(|s| {
        s.is_empty() || s == "." || s == ".." || s.chars().any(|c| c.is_control() || c == '\\')
    }) || trimmed.contains("://");
    if bad {
        return Err(LakeSpaceError::new(
            ErrorCode::InvalidProperty,
            "a stage path is folders below the stage, without '.', '..' or empty parts",
        ));
    }
    Ok(Some(trimmed.to_owned()))
}

/// The format of `FORMAT = (...)`, checked against its type.
pub fn file_format(props: &[Property]) -> Result<FileFormat> {
    let invalid = |m: String| LakeSpaceError::new(ErrorCode::InvalidProperty, m);
    let format_type = props
        .iter()
        .find(|p| p.key == "TYPE")
        .and_then(|p| match &p.value {
            PropertyValue::Name(n) => FormatType::parse(&n.to_string()),
            _ => None,
        })
        .ok_or_else(|| invalid("a format needs TYPE".into()))?;
    let mut f = FileFormat::new(format_type);
    for p in props {
        let csv_only = matches!(
            p.key.as_str(),
            "HEADER" | "DELIMITER" | "QUOTE" | "NULL_IF" | "SKIP_ROWS" | "ENCODING"
        );
        if csv_only && format_type != FormatType::Csv
            || p.key == "STRIP_OUTER_ARRAY" && format_type != FormatType::Json
        {
            return Err(invalid(format!(
                "{} does not apply to TYPE = {}",
                p.key,
                format_type.as_str()
            )));
        }
        match (p.key.as_str(), &p.value) {
            ("TYPE", _) => {}
            ("HEADER", PropertyValue::Boolean(b)) => f.header = Some(*b),
            ("DELIMITER", PropertyValue::String(s)) => f.delimiter = Some(s.clone()),
            ("QUOTE", PropertyValue::String(s)) => f.quote = Some(s.clone()),
            ("ENCODING", PropertyValue::String(s)) => f.encoding = Some(s.clone()),
            ("SKIP_ROWS", PropertyValue::Number(n)) => {
                f.skip_rows = Some(
                    n.parse::<i64>()
                        .ok()
                        .filter(|n| *n >= 0)
                        .ok_or_else(|| invalid("SKIP_ROWS is a count of lines".into()))?,
                )
            }
            ("NULL_IF", PropertyValue::List(items)) => {
                f.null_if = Some(
                    items
                        .iter()
                        .map(|i| match i {
                            PropertyValue::String(s) => Ok(s.clone()),
                            _ => Err(invalid("NULL_IF lists strings".into())),
                        })
                        .collect::<Result<_>>()?,
                )
            }
            ("STRIP_OUTER_ARRAY", PropertyValue::Boolean(b)) => f.strip_outer_array = Some(*b),
            (key, _) => return Err(invalid(format!("{key} is not a format option here"))),
        }
    }
    Ok(f)
}

/// `SHOW STAGES` columns.
fn schema() -> Arc<Schema> {
    let text = |n: &str, nullable: bool| Field::new(n, DataType::Utf8, nullable);
    Arc::new(Schema::new(vec![
        text("name", false),
        text("database_name", false),
        text("schema_name", false),
        text("type", false),
        text("connection", true),
        text("path", true),
        text("format", true),
        Field::new("revision", DataType::Int64, false),
        text("owner_role", true),
        Field::new(
            "created_at",
            DataType::Timestamp(TimeUnit::Microsecond, Some("UTC".into())),
            true,
        ),
        text("comment", true),
        // The stable object ID: `OR REPLACE` gives a new one. A `COPY INTO`
        // names the files it loaded by it (`copy::file_key`), so a migration
        // that records loaded files needs it.
        text("object_id", false),
    ]))
}

/// The properties a stage is given, for `DESCRIBE STAGE`.
const GIVEN: &[super::discovery::Given] = &[
    ("type", Some("INTERNAL")),
    ("connection", None),
    ("path", None),
    ("format", None),
    ("comment", None),
];

fn batch(rows: &[StageInfo]) -> Result<RecordBatch> {
    let text = |f: &dyn Fn(&StageInfo) -> Option<String>| -> ArrayRef {
        Arc::new(StringArray::from(rows.iter().map(f).collect::<Vec<_>>()))
    };
    let micros = |t: Option<SystemTime>| {
        t.and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
            .map(|d| d.as_micros() as i64)
    };
    let columns: Vec<ArrayRef> = vec![
        text(&|r| Some(r.name.table().to_owned())),
        text(&|r| r.name.catalog().map(str::to_owned)),
        text(&|r| r.name.schema().map(str::to_owned)),
        text(&|r| {
            Some(match r.location {
                StageLocation::Internal { .. } => "INTERNAL".into(),
                StageLocation::External { .. } => "EXTERNAL".into(),
            })
        }),
        text(&|r| match &r.location {
            StageLocation::External { connection, .. } => Some(connection.clone()),
            StageLocation::Internal { .. } => None,
        }),
        text(&|r| r.path.clone()),
        text(&|r| r.format.as_ref().map(FileFormat::text)),
        Arc::new(Int64Array::from(
            rows.iter().map(|r| r.revision).collect::<Vec<_>>(),
        )),
        text(&|r| r.owner_role.clone()),
        Arc::new(
            TimestampMicrosecondArray::from(
                rows.iter()
                    .map(|r| micros(r.created_at))
                    .collect::<Vec<_>>(),
            )
            .with_timezone("UTC"),
        ),
        text(&|r| r.comment.clone()),
        text(&|r| Some(r.id.clone())),
    ];
    RecordBatch::try_new(schema(), columns).map_err(|e| engine_error(e.into()))
}

/// `LIST` columns.
fn files_batch(files: &[StagedFile]) -> Result<RecordBatch> {
    let micros = |t: Option<SystemTime>| {
        t.and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
            .map(|d| d.as_micros() as i64)
    };
    let schema = Arc::new(Schema::new(vec![
        Field::new("name", DataType::Utf8, false),
        Field::new("size", DataType::Int64, false),
        Field::new(
            "last_modified",
            DataType::Timestamp(TimeUnit::Microsecond, Some("UTC".into())),
            true,
        ),
        Field::new("etag", DataType::Utf8, true),
    ]));
    RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(
                files.iter().map(|f| f.path.clone()).collect::<Vec<_>>(),
            )),
            Arc::new(Int64Array::from(
                files.iter().map(|f| f.size as i64).collect::<Vec<_>>(),
            )),
            Arc::new(
                TimestampMicrosecondArray::from(
                    files
                        .iter()
                        .map(|f| micros(f.last_modified))
                        .collect::<Vec<_>>(),
                )
                .with_timezone("UTC"),
            ),
            Arc::new(StringArray::from(
                files.iter().map(|f| f.etag.clone()).collect::<Vec<_>>(),
            )),
        ],
    )
    .map_err(|e| engine_error(e.into()))
}

/// Keeps the rows whose `key` matches the SQL `LIKE` `pattern` (case
/// insensitive), as `SHOW ... LIKE` does.
fn like<T>(rows: &mut Vec<T>, pattern: &str, key: impl Fn(&T) -> String) -> Result<()> {
    let names = StringArray::from(rows.iter().map(&key).collect::<Vec<_>>());
    let matched =
        arrow::compute::kernels::comparison::ilike(&names, &StringArray::new_scalar(pattern))
            .map_err(|e| engine_error(e.into()))?;
    let mut i = 0;
    rows.retain(|_| {
        let keep = matched.is_valid(i) && matched.value(i);
        i += 1;
        keep
    });
    Ok(())
}

impl LakeSpaceSession {
    pub(super) fn stage_catalog(&self) -> Result<Arc<dyn StageCatalog>> {
        self.stages
            .clone()
            .ok_or_else(|| unsupported("STAGE on this gateway"))
    }

    /// The live stage `name`, if any.
    async fn find_stage(&self, name: &TableReference) -> Result<Option<StageInfo>> {
        let catalog = self.stage_catalog()?;
        let database = name.catalog().unwrap_or_default();
        Ok(catalog
            .stages(database, Some(name))
            .await?
            .into_iter()
            .find(|s| &s.name == name))
    }

    /// Whether the active role holds `privilege` on `stage`, or owns it.
    async fn authorize_stage(&self, privilege: policy::Privilege, stage: &StageInfo) -> Result<()> {
        if self.policy.as_ref().and_then(|p| p.owners()).is_none()
            && self.role.is_some()
            && stage.owner_role == self.role
        {
            return Ok(());
        }
        self.authorize(privilege, &policy::Securable::Stage(stage.name.clone()))
            .await
    }

    /// Whether the active role may see `stage`: `USAGE`, `READ` or `WRITE`
    /// on it, or its ownership.
    async fn may_see_stage(&self, stage: &StageInfo) -> Result<bool> {
        for privilege in [
            policy::Privilege::Usage,
            policy::Privilege::Read,
            policy::Privilege::Write,
        ] {
            match self.authorize_stage(privilege, stage).await {
                Ok(()) => return Ok(true),
                Err(e) if e.code == ErrorCode::PermissionDenied => {}
                Err(e) => return Err(e),
            }
        }
        Ok(false)
    }

    /// The stage `name` for a change that needs `privilege` on it. A stage
    /// the role may not see is reported as missing.
    async fn stage_for(
        &self,
        name: &TableReference,
        privilege: policy::Privilege,
    ) -> Result<Option<StageInfo>> {
        let Some(stage) = self.find_stage(name).await? else {
            return Ok(None);
        };
        if !self.may_see_stage(&stage).await? {
            return Ok(None);
        }
        self.authorize_stage(privilege, &stage).await?;
        Ok(Some(stage))
    }

    /// Resolves `stage` for `access` by the active role: `READ` for
    /// [`StageAccess::Read`], `WRITE` for [`StageAccess::Write`], or the
    /// stage's ownership. A stage the role may not see is
    /// `LAKESPACE_OBJECT_NOT_FOUND`; one it sees without the privilege is
    /// `LAKESPACE_PERMISSION_DENIED`. Nothing is resolved without a stage
    /// catalog.
    pub async fn resolve_stage(
        &self,
        stage: &StageRef,
        access: StageAccess,
    ) -> Result<ResolvedStage> {
        let name = self.full_name(&stage.stage)?;
        let privilege = match access {
            StageAccess::Read => policy::Privilege::Read,
            StageAccess::Write => policy::Privilege::Write,
        };
        let found = self
            .stage_for(&name, privilege)
            .await?
            .ok_or_else(|| not_found(&name))?;
        let path = match &stage.path {
            Some(p) => stage_path(p)?,
            None => found.path.clone(),
        };
        let location = match found.location {
            StageLocation::External { connection, .. } => {
                if access == StageAccess::Write {
                    return Err(LakeSpaceError::new(
                        ErrorCode::FeatureUnsupported,
                        format!("stage {name} is an external stage, which is read-only"),
                    ));
                }
                let url = self.external_location(&name, &connection).await?;
                StageLocation::External {
                    connection,
                    url: Some(url),
                }
            }
            internal => internal,
        };
        Ok(ResolvedStage {
            name,
            id: found.id,
            revision: found.revision,
            location,
            path,
            format: found.format,
            access,
        })
    }

    /// The location of external stage `stage` on `connection`, read from
    /// the connection as it is now. The stage's privilege was checked; the
    /// connection is the stage owner's choice, so the reader needs no
    /// privilege on it.
    async fn external_location(&self, stage: &TableReference, connection: &str) -> Result<String> {
        let found = self
            .connection_catalog()?
            .connections(Some(connection))
            .await?
            .into_iter()
            .next()
            .ok_or_else(|| {
                LakeSpaceError::new(
                    ErrorCode::ObjectNotFound,
                    format!("the connection of stage {stage} no longer exists"),
                )
            })?;
        if found.connector_type != EXTERNAL_STAGE_CONNECTOR {
            return Err(LakeSpaceError::new(
                ErrorCode::InvalidProperty,
                format!("the connection of stage {stage} is not an S3 connection"),
            ));
        }
        external_url(&found.endpoint)
    }

    /// `Ok` when `stage` is still the live stage of its name at the
    /// revision it was resolved at; `LAKESPACE_CATALOG_CONFLICT` when it was
    /// altered, replaced or dropped since (run the statement again).
    pub async fn check_stage(&self, stage: &ResolvedStage) -> Result<()> {
        still_current(self.stage_catalog()?.as_ref(), stage).await
    }

    /// The files of `stage`, through the session's stage storage.
    pub async fn stage_files(&self, stage: &ResolvedStage) -> Result<Vec<StagedFile>> {
        let storage = self
            .stage_storage
            .clone()
            .ok_or_else(|| unsupported("reading the files of a stage"))?;
        storage.list(stage).await
    }

    /// The store `stage`'s files are read from, through the session's stage
    /// storage.
    pub async fn stage_store(&self, stage: &ResolvedStage) -> Result<StageStore> {
        let storage = self
            .stage_storage
            .clone()
            .ok_or_else(|| unsupported("reading the files of a stage"))?;
        storage.store(stage).await
    }

    fn stage_properties(
        props: &[Property],
        new: &mut NewStage,
        change: Option<&mut StageChange>,
    ) -> Result<()> {
        let mut change = change;
        for p in props {
            match (p.key.as_str(), &p.value) {
                ("CONNECTION", PropertyValue::Name(n)) if change.is_none() => {
                    new.connection = Some(super::connections::connection_name(n)?);
                }
                ("CONNECTION", _) if change.is_some() => {
                    return Err(LakeSpaceError::new(
                        ErrorCode::InvalidProperty,
                        "a stage's CONNECTION is fixed when it is created",
                    ));
                }
                ("PATH", PropertyValue::String(s)) => {
                    let path = stage_path(s)?;
                    match change.as_deref_mut() {
                        Some(c) => c.path = Some(path),
                        None => new.path = path,
                    }
                }
                ("FORMAT", PropertyValue::Nested(f)) => {
                    let format = file_format(f)?;
                    match change.as_deref_mut() {
                        Some(c) => c.format = Some(Some(format)),
                        None => new.format = Some(format),
                    }
                }
                ("COMMENT", PropertyValue::String(s)) => match change.as_deref_mut() {
                    Some(c) => c.comment = Some(Some(s.clone())),
                    None => new.comment = Some(s.clone()),
                },
                ("COMMENT", PropertyValue::Null) => match change.as_deref_mut() {
                    Some(c) => c.comment = Some(None),
                    None => new.comment = None,
                },
                (key, _) => {
                    return Err(LakeSpaceError::new(
                        ErrorCode::InvalidProperty,
                        format!("{key} is not a stage property here"),
                    ));
                }
            }
        }
        Ok(())
    }

    /// `CREATE [OR REPLACE] STAGE [IF NOT EXISTS] s [CONNECTION = c]
    /// [PATH = '...'] [FORMAT = (...)] [COMMENT = '...']`.
    pub(crate) async fn create_stage(&self, c: &Create) -> Result<()> {
        let CreateBody::Stage { properties } = &c.body else {
            return Err(LakeSpaceError::new(ErrorCode::Internal, "not a stage"));
        };
        if c.or_replace && c.if_not_exists {
            return Err(LakeSpaceError::new(
                ErrorCode::PropertyConflict,
                "OR REPLACE and IF NOT EXISTS cannot be combined",
            ));
        }
        let name = self.full_name(&c.name)?;
        self.authorize(
            policy::Privilege::CreateStage,
            &policy::Securable::Schema {
                database: name.catalog().unwrap_or_default().to_owned(),
                schema: name.schema().unwrap_or_default().to_owned(),
            },
        )
        .await?;
        let mut new = NewStage {
            connection: None,
            path: None,
            format: None,
            owner_role: self.role.clone(),
            comment: None,
        };
        Self::stage_properties(properties, &mut new, None)?;
        if let Some(connection) = &new.connection {
            // USAGE on the connection: one the role may not use does not
            // exist for it.
            let catalog = self.connection_catalog()?;
            let found = self
                .visible_connection(catalog.as_ref(), connection)
                .await?
                .ok_or_else(|| {
                    LakeSpaceError::new(
                        ErrorCode::ObjectNotFound,
                        format!("connection {connection} does not exist"),
                    )
                })?;
            if found.connector_type != EXTERNAL_STAGE_CONNECTOR {
                return Err(LakeSpaceError::new(
                    ErrorCode::InvalidProperty,
                    format!(
                        "an external stage needs an S3 connection; {connection} is {}",
                        found.connector_type
                    ),
                ));
            }
            external_url(&found.endpoint)?;
        }
        let catalog = self.stage_catalog()?;
        let replace = if c.or_replace {
            self.stage_for(&name, policy::Privilege::Ownership).await?
        } else {
            None
        };
        match catalog.create_stage(&name, &new, replace.as_ref()).await {
            Err(e) if e.code == ErrorCode::ObjectExists && c.if_not_exists => {
                self.leave_notice(format!("stage {name} already exists; nothing was created"));
                Ok(())
            }
            other => other,
        }
    }

    /// `ALTER STAGE [IF EXISTS] s SET PATH | FORMAT | COMMENT` and `UNSET
    /// PATH | FORMAT | COMMENT`.
    pub(crate) async fn alter_stage(&self, a: &Alter) -> Result<()> {
        let name = self.full_name(&a.name)?;
        let mut change = StageChange::default();
        match &a.action {
            AlterAction::Set(props) => {
                let mut unused = NewStage {
                    connection: None,
                    path: None,
                    format: None,
                    owner_role: None,
                    comment: None,
                };
                Self::stage_properties(props, &mut unused, Some(&mut change))?;
            }
            AlterAction::Unset(keys) => {
                for k in keys {
                    match k.as_str() {
                        "PATH" => change.path = Some(None),
                        "FORMAT" => change.format = Some(None),
                        "COMMENT" => change.comment = Some(None),
                        other => {
                            return Err(LakeSpaceError::new(
                                ErrorCode::InvalidProperty,
                                format!("{other} cannot be unset on a stage"),
                            ));
                        }
                    }
                }
            }
            _ => return Err(unsupported("this ALTER STAGE action")),
        }
        let Some(stage) = self.stage_for(&name, policy::Privilege::Alter).await? else {
            if a.if_exists {
                self.leave_notice(format!("stage {name} does not exist; nothing was altered"));
                return Ok(());
            }
            return Err(not_found(&name));
        };
        self.stage_catalog()?.alter_stage(&stage, &change).await
    }

    /// `DROP STAGE [IF EXISTS] s`.
    pub(crate) async fn drop_stage(&self, d: &Drop) -> Result<()> {
        let name = self.full_name(&d.name)?;
        let Some(stage) = self.stage_for(&name, policy::Privilege::Drop).await? else {
            if d.if_exists {
                self.leave_notice(format!("stage {name} does not exist; nothing was dropped"));
                return Ok(());
            }
            return Err(not_found(&name));
        };
        self.stage_catalog()?.drop_stage(&stage).await
    }

    /// `SHOW STAGES [LIKE '...'] [IN ACCOUNT | DATABASE d | SCHEMA s]`.
    pub async fn readable_stage_ids(&self) -> Result<Vec<(String, TableReference)>> {
        let Some(catalog) = &self.stages else {
            return Ok(vec![]);
        };
        let mut visible = Vec::new();
        for database in self
            .ctx
            .catalog_names()
            .into_iter()
            .filter(|d| !d.starts_with("lakespace$"))
        {
            for stage in catalog.stages(&database, None).await? {
                match self.authorize_stage(policy::Privilege::Read, &stage).await {
                    Ok(()) => visible.push((stage.id, stage.name)),
                    Err(error) if error.code == ErrorCode::PermissionDenied => {}
                    Err(error) => return Err(error),
                }
            }
        }
        Ok(visible)
    }

    pub(crate) async fn show_stages(&self, show: &Show) -> Result<RecordBatch> {
        let (database, schema) = self.current();
        let within = super::discovery::object_scope(show, (&database, &schema))?;
        let catalog = self.stage_catalog()?;
        let databases: Vec<String> = match &within {
            Within::Account => {
                let mut d = self.ctx.catalog_names();
                d.retain(|d| !d.starts_with("lakespace$"));
                d.sort();
                d
            }
            Within::Database(d) | Within::Schema(d, _) | Within::Table(d, _, _) => vec![d.clone()],
        };
        let mut rows = vec![];
        for database in databases {
            for s in catalog.stages(&database, None).await? {
                if let Within::Schema(_, schema) = &within
                    && s.name.schema() != Some(schema.as_str())
                {
                    continue;
                }
                if self.may_see_stage(&s).await? {
                    rows.push(s);
                }
            }
        }
        if let Some(pattern) = &show.like {
            like(&mut rows, pattern, |r| r.name.table().to_owned())?;
        }
        super::discovery::limited(batch(&rows)?, show.limit, self.show_limit)
    }

    /// `DESCRIBE STAGE s`: one row per property. The location is not
    /// one of them: users name files through `@stage`.
    pub(crate) async fn describe_stage(&self, name: &ObjectName) -> Result<RecordBatch> {
        let name = self.full_name(name)?;
        let found = match self.find_stage(&name).await? {
            Some(s) if self.may_see_stage(&s).await? => s,
            _ => return Err(not_found(&name)),
        };
        super::discovery::properties(&batch(&[found])?, GIVEN)
    }

    /// `LIST @s[/path] [LIKE '...']`: the files the role may read.
    pub(crate) async fn list_stage(&self, files: &StageFiles) -> Result<RecordBatch> {
        let stage = self.resolve_stage(&files.stage, StageAccess::Read).await?;
        let mut listed = self.stage_files(&stage).await?;
        if let Some(pattern) = &files.like {
            like(&mut listed, pattern, |f| f.path.clone())?;
        }
        files_batch(&listed)
    }

    /// `GET @s/path`: one file's bytes, with `READ` on the stage, as one
    /// row of `path` (below the stage), `size` and `content`. A role without
    /// `READ` is told the stage does not exist, as for `LIST`. The path is a
    /// file below the stage (`.`, `..` and empty parts are refused), never a
    /// folder or a prefix of another file's name. A file larger than the
    /// session's limit is refused before it is read.
    pub(crate) async fn get_stage_file(&self, stage: &StageRef) -> Result<RecordBatch> {
        let resolved = self.resolve_stage(stage, StageAccess::Read).await?;
        let Some(path) = resolved.path.clone().filter(|_| stage.path.is_some()) else {
            return Err(LakeSpaceError::new(
                ErrorCode::InvalidProperty,
                "GET reads one file of a stage: write GET @stage/path/to/file",
            ));
        };
        let storage = self
            .stage_storage
            .clone()
            .ok_or_else(|| unsupported("reading the files of a stage"))?;
        // A store lists what is below a folder, so the file is found in its
        // own folder, and read with credentials for that folder.
        let folder = ResolvedStage {
            path: path.rsplit_once('/').map(|(dir, _)| dir.to_owned()),
            ..resolved.clone()
        };
        let file = storage
            .list(&folder)
            .await?
            .into_iter()
            .find(|f| f.path == path)
            .ok_or_else(|| {
                LakeSpaceError::new(
                    ErrorCode::ObjectNotFound,
                    format!("file {path} does not exist in stage {}", resolved.name),
                )
            })?;
        if file.size > self.stage_get_max_bytes {
            return Err(LakeSpaceError::new(
                ErrorCode::InvalidProperty,
                format!(
                    "file {path} is {} bytes; GET returns files of at most {} bytes",
                    file.size, self.stage_get_max_bytes
                ),
            ));
        }
        let content = if file.size == 0 {
            Vec::new()
        } else {
            let store = storage.store(&folder).await?;
            let location =
                datafusion::object_store::path::Path::from(format!("{}/{}", store.root, file.path));
            let options = datafusion::object_store::GetOptions {
                range: Some((0..file.size).into()),
                ..Default::default()
            };
            let read = async {
                store
                    .store
                    .get_opts(&location, options)
                    .await?
                    .bytes()
                    .await
            };
            let bytes = read.await.map_err(|e| {
                LakeSpaceError::new(
                    ErrorCode::StorageUnavailable,
                    format!("file {path} of stage {} cannot be read: {e}", resolved.name),
                )
            })?;
            if bytes.len() as u64 != file.size {
                return Err(LakeSpaceError::new(
                    ErrorCode::CatalogConflict,
                    format!("file {path} changed while it was read"),
                )
                .with_hint("run the statement again"));
            }
            bytes.to_vec()
        };
        RecordBatch::try_new(
            Arc::new(Schema::new(vec![
                Field::new("path", DataType::Utf8, false),
                Field::new("size", DataType::Int64, false),
                Field::new("content", DataType::Binary, false),
            ])),
            vec![
                Arc::new(StringArray::from(vec![file.path.clone()])),
                Arc::new(Int64Array::from(vec![file.size as i64])),
                Arc::new(arrow::array::BinaryArray::from(vec![content.as_slice()])),
            ],
        )
        .map_err(|e| engine_error(e.into()))
    }

    /// `PUT 'file://<name>' @s[/path] [OVERWRITE = TRUE|FALSE]`: writes the
    /// file the client sent with the statement ([`LakeSpaceSession::set_upload`])
    /// to `path/<name>` below an internal stage, with `WRITE` on the stage.
    /// An external stage is read-only, and a role that cannot see the stage
    /// is told it does not exist, as for `REMOVE`. A file larger than the
    /// session's limit (the one `GET` reads up to) is refused before
    /// anything is written; so is a file of the same name unless `OVERWRITE
    /// = TRUE`. Two `PUT`s of one name at the same moment may both pass that
    /// check: the later write wins. Returns one row: `source`, `target`
    /// (the path below the stage), `size` and `status` (`UPLOADED`).
    pub(crate) async fn put_stage_file(&self, put: &StagePut) -> Result<RecordBatch> {
        let content = self.take_upload().ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::InvalidProperty,
                "PUT writes the file the client sends with the statement, and none was sent",
            )
            .with_hint("upload the file from the stage's page, or from a client that sends it")
        })?;
        let resolved = self.resolve_stage(&put.stage, StageAccess::Write).await?;
        let size = content.len() as u64;
        if size > self.stage_get_max_bytes {
            return Err(LakeSpaceError::new(
                ErrorCode::InvalidProperty,
                format!(
                    "file {} is {size} bytes; PUT accepts files of at most {} bytes",
                    put.file, self.stage_get_max_bytes
                ),
            ));
        }
        let storage = self
            .stage_storage
            .clone()
            .ok_or_else(|| unsupported("writing the files of a stage"))?;
        let target = match &resolved.path {
            Some(folder) => format!("{folder}/{}", put.file),
            None => put.file.clone(),
        };
        let target = stage_path(&target)?
            .ok_or_else(|| LakeSpaceError::new(ErrorCode::InvalidProperty, "PUT names one file"))?;
        let exists = storage
            .list(&resolved)
            .await?
            .into_iter()
            .any(|f| f.path == target);
        if exists && !put.overwrite {
            return Err(LakeSpaceError::new(
                ErrorCode::ObjectExists,
                format!("file {target} already exists in stage {}", resolved.name),
            )
            .with_hint("PUT ... OVERWRITE = TRUE replaces it"));
        }
        self.check_stage(&resolved).await?;
        let store = storage.store(&resolved).await?;
        let location =
            datafusion::object_store::path::Path::from(format!("{}/{}", store.root, target));
        store
            .store
            .put_opts(
                &location,
                datafusion::object_store::PutPayload::from(content),
                datafusion::object_store::PutOptions::default(),
            )
            .await
            .map_err(|_| {
                LakeSpaceError::new(
                    ErrorCode::StorageUnavailable,
                    format!("file {target} cannot be written to stage {}", resolved.name),
                )
                .with_hint("run the statement again")
            })?;
        RecordBatch::try_new(
            Arc::new(Schema::new(vec![
                Field::new("source", DataType::Utf8, false),
                Field::new("target", DataType::Utf8, false),
                Field::new("size", DataType::Int64, false),
                Field::new("status", DataType::Utf8, false),
            ])),
            vec![
                Arc::new(StringArray::from(vec![put.file.clone()])),
                Arc::new(StringArray::from(vec![target])),
                Arc::new(Int64Array::from(vec![size as i64])),
                Arc::new(StringArray::from(vec!["UPLOADED"])),
            ],
        )
        .map_err(|e| engine_error(e.into()))
    }

    /// `REMOVE @s[/path] [LIKE '...']`: removes the files, with `WRITE`.
    /// The path names a folder or, when no file is below it, one file
    /// (`REMOVE @s/2026/a.csv`). The destructive-action confirmation is the
    /// client's, as for `DELETE`. Returns one row: the number of files
    /// removed.
    pub(crate) async fn remove_stage_files(&self, files: &StageFiles) -> Result<RecordBatch> {
        let stage = self.resolve_stage(&files.stage, StageAccess::Write).await?;
        let storage = self
            .stage_storage
            .clone()
            .ok_or_else(|| unsupported("removing the files of a stage"))?;
        let mut listed = storage.list(&stage).await?;
        if listed.is_empty()
            && let Some(file) = &stage.path
        {
            let whole = ResolvedStage {
                path: None,
                ..stage.clone()
            };
            listed = storage
                .list(&whole)
                .await?
                .into_iter()
                .filter(|f| f.path == *file)
                .collect();
        }
        if let Some(pattern) = &files.like {
            like(&mut listed, pattern, |f| f.path.clone())?;
        }
        let paths: Vec<String> = listed.into_iter().map(|f| f.path).collect();
        let removed = if paths.is_empty() {
            0
        } else {
            self.check_stage(&stage).await?;
            storage.remove(&stage, &paths).await?
        };
        RecordBatch::try_new(
            Arc::new(Schema::new(vec![Field::new(
                "files_removed",
                DataType::Int64,
                false,
            )])),
            vec![Arc::new(Int64Array::from(vec![removed as i64]))],
        )
        .map_err(|e| engine_error(e.into()))
    }
}
