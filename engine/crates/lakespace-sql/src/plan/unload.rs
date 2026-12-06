//! `COPY INTO @stage[/path] FROM (table | (query)) property*`: unloading
//! (grammar/pipelines.md §2, NSQL-STG-006).
//!
//! - **Privileges.** `WRITE` on the stage (or its ownership), checked
//!   before the query runs; a stage the role may not see is
//!   `LAKESPACE_OBJECT_NOT_FOUND`. The query reads as the role's `SELECT`
//!   would: its privileges, row filters and masks apply. A query that reads
//!   a stream is refused.
//! - **Files.** New files below the reference's path, named
//!   `data_<statement>_<n>.<csv|json|parquet>`, where `<statement>` is new
//!   for each statement. A file is written only where none exists, so an
//!   unload never replaces a file. A file closes once it holds
//!   `MAX_FILE_SIZE` bytes (default [`DEFAULT_FILE_SIZE`], at most
//!   [`LARGEST_FILE_SIZE`]); it can pass that by part of a batch of rows.
//!   A query without rows writes no file.
//! - **Format.** The statement's `FORMAT`, else the stage's. CSV (`HEADER`,
//!   `DELIMITER`, `QUOTE`, and `NULL_IF`, whose first value is written for
//!   `NULL`), JSON (one object per line) and Parquet are written.
//! - **All or nothing.** When the query or a write fails, or the stage
//!   changed while the files were written, the files the statement wrote
//!   are removed and the statement fails.
//! - The result has one row per file: `file` (its path below the stage),
//!   `rows_unloaded` and `bytes`.

use std::sync::Arc;

use arrow::array::{ArrayRef, Int64Array, RecordBatch, StringArray};
use arrow::datatypes::{DataType, Field, Schema};
use datafusion::object_store::path::Path;
use datafusion::object_store::{ObjectStoreExt, PutMode, PutOptions, PutPayload};
use datafusion::parquet::arrow::ArrowWriter;
use futures::StreamExt;

use crate::ast::{Copy, ParsedStatement, Property, PropertyValue, Statement, UnloadSource};
use crate::error::{ErrorCode, LakeSpaceError, Result};

use super::stages::{self, FileFormat, FormatType, StageAccess, StageStore};
use super::{LakeSpaceParser, LakeSpaceSession, Parameters, engine_error};

/// The size a file closes at when the statement gives no `MAX_FILE_SIZE`.
const DEFAULT_FILE_SIZE: u64 = 16 << 20;
/// The largest `MAX_FILE_SIZE`: a file is held in memory until it closes.
const LARGEST_FILE_SIZE: u64 = 256 << 20;
/// Rows are written in slices of at most this many, so a file passes its
/// size by at most one slice.
const SLICE_ROWS: usize = 4096;

fn unsupported(what: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!("{what} is not served yet"),
    )
}

fn invalid(message: impl Into<String>) -> LakeSpaceError {
    LakeSpaceError::new(ErrorCode::InvalidProperty, message)
}

/// The properties of a `COPY INTO` stage.
struct Options {
    format: Option<FileFormat>,
    max_file_size: u64,
}

fn options(properties: &[Property]) -> Result<Options> {
    let mut o = Options {
        format: None,
        max_file_size: DEFAULT_FILE_SIZE,
    };
    for p in properties {
        match (p.key.as_str(), &p.value) {
            ("FORMAT", PropertyValue::Nested(f)) => o.format = Some(stages::file_format(f)?),
            ("MAX_FILE_SIZE", PropertyValue::Number(n)) => {
                o.max_file_size = n
                    .parse::<u64>()
                    .ok()
                    .filter(|n| (1..=LARGEST_FILE_SIZE).contains(n))
                    .ok_or_else(|| {
                        invalid(format!(
                            "MAX_FILE_SIZE is a number of bytes from 1 to {LARGEST_FILE_SIZE}"
                        ))
                    })?;
            }
            ("MAX_FILE_SIZE", _) => {
                return Err(invalid("MAX_FILE_SIZE is a number of bytes"));
            }
            ("PATTERN" | "ON_ERROR" | "MATCH_BY_NAME" | "FORCE", _) => {
                return Err(invalid(format!("{} applies to loading only", p.key)));
            }
            (key, _) => return Err(invalid(format!("{key} is not a COPY INTO option here"))),
        }
    }
    Ok(o)
}

/// Refuses the format options the writer does not serve.
fn writable(f: &FileFormat) -> Result<()> {
    match f.format_type {
        FormatType::Avro | FormatType::Orc => {
            return Err(unsupported(&format!(
                "unloading TYPE = {}",
                f.format_type.as_str()
            )));
        }
        FormatType::Csv | FormatType::Json | FormatType::Parquet => {}
    }
    if f.skip_rows.is_some_and(|n| n > 0) {
        return Err(invalid("SKIP_ROWS applies to loading only"));
    }
    if f.strip_outer_array == Some(true) {
        return Err(invalid("STRIP_OUTER_ARRAY applies to loading only"));
    }
    if f.encoding
        .as_deref()
        .is_some_and(|e| !matches!(e.to_ascii_uppercase().as_str(), "UTF8" | "UTF-8"))
    {
        return Err(unsupported("an ENCODING other than UTF8"));
    }
    for (name, value) in [("DELIMITER", &f.delimiter), ("QUOTE", &f.quote)] {
        if value.as_ref().is_some_and(|v| v.len() != 1) {
            return Err(invalid(format!("{name} is one single-byte character")));
        }
    }
    Ok(())
}

/// The file being written.
enum Encoder {
    /// CSV and JSON lines: the bytes so far.
    Text(Vec<u8>),
    Parquet(Box<ArrowWriter<Vec<u8>>>),
}

impl Encoder {
    fn new(format: &FileFormat, schema: &Arc<Schema>) -> Result<Self> {
        Ok(match format.format_type {
            FormatType::Parquet => Encoder::Parquet(Box::new(
                ArrowWriter::try_new(Vec::new(), schema.clone(), None)
                    .map_err(|e| engine_error(e.into()))?,
            )),
            _ => Encoder::Text(Vec::new()),
        })
    }

    fn write(&mut self, format: &FileFormat, rows: &RecordBatch) -> Result<()> {
        let arrow = |e: arrow::error::ArrowError| engine_error(e.into());
        match self {
            Encoder::Text(buf) if format.format_type == FormatType::Csv => {
                let byte = |s: &Option<String>, d: u8| s.as_ref().map_or(d, |s| s.as_bytes()[0]);
                let null = format
                    .null_if
                    .as_ref()
                    .and_then(|v| v.first().cloned())
                    .unwrap_or_default();
                // The header leads the file only.
                let header = format.header.unwrap_or(false) && buf.is_empty();
                arrow::csv::WriterBuilder::new()
                    .with_header(header)
                    .with_delimiter(byte(&format.delimiter, b','))
                    .with_quote(byte(&format.quote, b'"'))
                    .with_null(null)
                    .build(&mut *buf)
                    .write(rows)
                    .map_err(arrow)
            }
            Encoder::Text(buf) => {
                let mut w = arrow::json::LineDelimitedWriter::new(&mut *buf);
                w.write(rows).map_err(arrow)?;
                w.finish().map_err(arrow)
            }
            Encoder::Parquet(w) => w.write(rows).map_err(|e| engine_error(e.into())),
        }
    }

    /// The bytes the file holds so far, or about that for Parquet.
    fn size(&self) -> u64 {
        match self {
            Encoder::Text(buf) => buf.len() as u64,
            Encoder::Parquet(w) => (w.bytes_written() + w.in_progress_size()) as u64,
        }
    }

    fn finish(self) -> Result<Vec<u8>> {
        match self {
            Encoder::Text(buf) => Ok(buf),
            Encoder::Parquet(w) => w.into_inner().map_err(|e| engine_error(e.into())),
        }
    }
}

fn extension(format: FormatType) -> &'static str {
    match format {
        FormatType::Csv => "csv",
        FormatType::Json => "json",
        _ => "parquet",
    }
}

/// One file written.
struct Written {
    path: String,
    location: Path,
    rows: u64,
    bytes: u64,
}

/// The files an unload writes, removed again unless it completes.
struct Files<'a> {
    store: &'a StageStore,
    folder: Option<&'a str>,
    statement: String,
    format: &'a FileFormat,
    written: Vec<Written>,
}

impl Files<'_> {
    /// Writes `encoder`'s file, which holds `rows` rows, as a new object.
    async fn put(&mut self, encoder: Encoder, rows: u64) -> Result<()> {
        let bytes = encoder.finish()?;
        let name = format!(
            "data_{}_{}.{}",
            self.statement,
            self.written.len(),
            extension(self.format.format_type)
        );
        let path = match self.folder {
            Some(folder) => format!("{folder}/{name}"),
            None => name,
        };
        let location = Path::from(format!("{}/{path}", self.store.root));
        let size = bytes.len() as u64;
        self.store
            .store
            .put_opts(
                &location,
                PutPayload::from(bytes),
                PutOptions::from(PutMode::Create),
            )
            .await
            .map_err(|e| {
                LakeSpaceError::new(
                    ErrorCode::StorageUnavailable,
                    format!("file {path} could not be written to the stage: {e}"),
                )
            })?;
        self.written.push(Written {
            path,
            location,
            rows,
            bytes: size,
        });
        Ok(())
    }

    /// Removes the files written; a file that cannot be removed stays.
    async fn remove(&self) {
        for w in &self.written {
            let _ = self.store.store.delete(&w.location).await;
        }
    }
}

fn result(written: &[Written]) -> Result<RecordBatch> {
    let schema = Schema::new(vec![
        Field::new("file", DataType::Utf8, false),
        Field::new("rows_unloaded", DataType::Int64, false),
        Field::new("bytes", DataType::Int64, false),
    ]);
    let columns: Vec<ArrayRef> = vec![
        Arc::new(StringArray::from(
            written.iter().map(|w| w.path.clone()).collect::<Vec<_>>(),
        )),
        Arc::new(Int64Array::from(
            written.iter().map(|w| w.rows as i64).collect::<Vec<_>>(),
        )),
        Arc::new(Int64Array::from(
            written.iter().map(|w| w.bytes as i64).collect::<Vec<_>>(),
        )),
    ];
    RecordBatch::try_new(Arc::new(schema), columns).map_err(|e| engine_error(e.into()))
}

/// The query a `COPY INTO` stage unloads, as a statement of its own.
fn source_query(stmt: &ParsedStatement, from: &UnloadSource) -> Result<ParsedStatement> {
    let query = match from {
        UnloadSource::Query(q) => q.clone(),
        UnloadSource::Table(name) => {
            match LakeSpaceParser::new()
                .parse_one(&format!("SELECT * FROM {name}"))?
                .statement
            {
                Statement::Query(q) => q,
                _ => {
                    return Err(LakeSpaceError::new(
                        ErrorCode::Internal,
                        "the table of a COPY INTO stage did not read as a query",
                    ));
                }
            }
        }
    };
    Ok(ParsedStatement {
        statement: Statement::Query(query),
        ..stmt.clone()
    })
}

impl LakeSpaceSession {
    /// Runs `COPY INTO` a stage and returns one row per file written.
    pub(super) async fn unload(
        &self,
        stmt: &ParsedStatement,
        copy: &Copy,
        params: &Parameters,
    ) -> Result<RecordBatch> {
        let Copy::Unload {
            stage: stage_ref,
            from,
            properties,
        } = copy
        else {
            return Err(LakeSpaceError::new(
                ErrorCode::Internal,
                "a COPY INTO table reached the unload",
            ));
        };
        let o = options(properties)?;
        let stage = self.resolve_stage(stage_ref, StageAccess::Write).await?;
        let format = o
            .format
            .or_else(|| stage.format.clone())
            .ok_or_else(|| invalid("COPY INTO needs a FORMAT, from the statement or the stage"))?;
        writable(&format)?;

        let (plan, consumes, access) = self
            .plan_consuming(&source_query(stmt, from)?, params)
            .await?;
        if !consumes.is_empty() {
            return Err(unsupported("COPY INTO a stage from a stream")
                .with_hint("INSERT the stream's rows into a table, then unload the table"));
        }
        let mut rows = self
            .ctx
            .execute_logical_plan(self.pin_read_inputs(plan)?)
            .await
            .map_err(engine_error)?
            .execute_stream()
            .await
            .map_err(engine_error)?;
        let schema = rows.schema();
        let store = self.stage_store(&stage).await?;
        let mut files = Files {
            store: &store,
            folder: stage.path.as_deref(),
            statement: uuid::Uuid::now_v7().simple().to_string(),
            format: &format,
            written: vec![],
        };
        let unloaded = async {
            let mut history = self.query_history.as_ref();
            let mut open: Option<(Encoder, u64)> = None;
            while let Some(batch) = rows.next().await {
                if let Some(access) = &access {
                    access.check()?;
                }
                let batch = batch.map_err(engine_error)?;
                if batch.num_rows() > 0
                    && let Some(history) = history.take()
                {
                    history.copy_to_stage(&stage.id).await?;
                }
                let mut offset = 0;
                while offset < batch.num_rows() {
                    let len = SLICE_ROWS.min(batch.num_rows() - offset);
                    let slice = batch.slice(offset, len);
                    offset += len;
                    let (encoder, count) = match open.as_mut() {
                        Some(file) => file,
                        None => open.insert((Encoder::new(&format, &schema)?, 0)),
                    };
                    encoder.write(&format, &slice)?;
                    *count += len as u64;
                    if encoder.size() >= o.max_file_size
                        && let Some((encoder, count)) = open.take()
                    {
                        files.put(encoder, count).await?;
                    }
                }
            }
            if let Some((encoder, count)) = open.take() {
                files.put(encoder, count).await?;
            }
            if !files.written.is_empty() {
                self.check_stage(&stage).await?;
            }
            Ok::<_, LakeSpaceError>(())
        };
        if let Err(e) = unloaded.await {
            files.remove().await;
            return Err(e);
        }
        result(&files.written)
    }
}
