//! Writing and reading the files a transaction touches.

use std::collections::HashMap;
use std::sync::Arc;

use datafusion::arrow::array::{ArrayRef, Int64Array, StringArray, new_null_array};
use datafusion::arrow::compute::{CastOptions, cast_with_options};
use datafusion::arrow::datatypes::{Schema as ArrowSchema, SchemaRef as ArrowSchemaRef};
use datafusion::arrow::record_batch::RecordBatch;
use futures::{TryStreamExt, stream};
use iceberg::arrow::{ArrowReaderBuilder, schema_to_arrow_schema};
use iceberg::io::FileIO;
use iceberg::metadata_columns::RESERVED_FIELD_ID_DELETE_FILE_PATH;
use iceberg::metadata_columns::{
    RESERVED_COL_NAME_LAST_UPDATED_SEQUENCE_NUMBER, RESERVED_COL_NAME_POS,
    RESERVED_COL_NAME_ROW_ID, last_updated_sequence_number_field, row_id_field,
};
use iceberg::scan::FileScanTask;
use iceberg::spec::{
    DataContentType, DataFile, DataFileFormat, FormatVersion, PrimitiveLiteral, Schema, SchemaRef,
    TableMetadata, deserialize_data_file_from_json, serialize_data_file_to_json,
};
use iceberg::table::Table;
use iceberg::writer::base_writer::data_file_writer::DataFileWriterBuilder;
use iceberg::writer::base_writer::position_delete_writer::{
    PositionDeleteFileWriterBuilder, position_delete_schema,
};
use iceberg::writer::file_writer::ParquetWriterBuilder;
use iceberg::writer::file_writer::location_generator::{
    DefaultFileNameGenerator, DefaultLocationGenerator,
};
use iceberg::writer::file_writer::rolling_writer::RollingFileWriterBuilder;
use iceberg::writer::{IcebergWriter, IcebergWriterBuilder};
use iceberg::{Error, ErrorKind, Result, Runtime};
use parquet::basic::{Compression, ZstdLevel};
use parquet::file::properties::WriterProperties;
use roaring::RoaringTreemap;
use serde::{Deserialize, Serialize};

use crate::producer::{Change, SpecFile};

pub fn err(e: impl std::fmt::Display) -> Error {
    Error::new(ErrorKind::Unexpected, e.to_string())
}

/// Iceberg's defaults: zstd and 512 MiB target files.
const DEFAULT_TARGET_FILE_SIZE: usize = 512 * 1024 * 1024;

/// How data and delete files are written, from the table's `write.*`
/// properties (Iceberg defaults when absent).
#[derive(Debug, Clone)]
pub struct WriteOptions {
    pub compression: Compression,
    pub target_file_size: usize,
}

impl Default for WriteOptions {
    fn default() -> Self {
        Self {
            compression: Compression::ZSTD(ZstdLevel::default()),
            target_file_size: DEFAULT_TARGET_FILE_SIZE,
        }
    }
}

impl WriteOptions {
    pub fn from_properties(props: &HashMap<String, String>) -> Result<Self> {
        let mut o = Self::default();
        if let Some(codec) = props.get("write.parquet.compression-codec") {
            o.compression = match codec.to_ascii_lowercase().as_str() {
                "zstd" => Compression::ZSTD(ZstdLevel::default()),
                "snappy" => Compression::SNAPPY,
                "uncompressed" | "none" => Compression::UNCOMPRESSED,
                other => {
                    return Err(Error::new(
                        ErrorKind::FeatureUnsupported,
                        format!("Nova writer: compression codec {other} is not supported"),
                    ));
                }
            };
        }
        if let Some(size) = props.get("write.target-file-size-bytes") {
            o.target_file_size = size
                .parse()
                .map_err(|e| err(format!("write.target-file-size-bytes: {e}")))?;
        }
        Ok(o)
    }

    pub fn from_table(metadata: &TableMetadata) -> Result<Self> {
        Self::from_properties(metadata.properties())
    }

    fn parquet(&self) -> WriterProperties {
        WriterProperties::builder()
            .set_compression(self.compression)
            .build()
    }
}

/// The schema data files are written with: the table schema, plus the v3
/// row-lineage columns when rows carry lineage from a rewrite.
pub fn write_schema(table: &Schema, with_lineage: bool) -> Result<SchemaRef> {
    if !with_lineage {
        return Ok(Arc::new(table.clone()));
    }
    let mut fields: Vec<_> = table.as_struct().fields().to_vec();
    fields.push(row_id_field().clone());
    fields.push(last_updated_sequence_number_field().clone());
    Ok(Arc::new(
        Schema::builder()
            .with_schema_id(table.schema_id())
            .with_identifier_field_ids(table.identifier_field_ids())
            .with_fields(fields)
            .build()?,
    ))
}

/// Projects and casts `batch` to `target` by column name. Missing nullable
/// columns (for example lineage of new rows) become nulls.
pub fn conform(batch: &RecordBatch, target: &ArrowSchemaRef) -> Result<RecordBatch> {
    let opts = CastOptions {
        safe: false,
        ..Default::default()
    };
    let cols = target
        .fields()
        .iter()
        .map(|f| match batch.column_by_name(f.name()) {
            Some(c) if c.data_type() == f.data_type() => Ok(c.clone()),
            Some(c) => cast_with_options(c, f.data_type(), &opts).map_err(err),
            None if f.is_nullable() => Ok(new_null_array(f.data_type(), batch.num_rows())),
            None => Err(err(format!("input has no column '{}'", f.name()))),
        })
        .collect::<Result<Vec<ArrayRef>>>()?;
    RecordBatch::try_new(target.clone(), cols).map_err(err)
}

/// Arrow schema (with Iceberg field ids) for an Iceberg write schema.
pub fn arrow_schema(schema: &Schema) -> Result<ArrowSchemaRef> {
    Ok(Arc::new(schema_to_arrow_schema(schema)?))
}

type Inner = iceberg::writer::base_writer::data_file_writer::DataFileWriter<
    ParquetWriterBuilder,
    DefaultLocationGenerator,
    DefaultFileNameGenerator,
>;

/// A streaming Parquet data-file writer (rolling at the default target size).
/// Only unpartitioned specs are supported so far.
pub struct DataWriter {
    inner: Inner,
    target: ArrowSchemaRef,
    pub rows: u64,
}

impl DataWriter {
    pub async fn new(file_io: &FileIO, schema: SchemaRef, dir: &str, name: &str) -> Result<Self> {
        Self::with_options(file_io, schema, dir, name, &WriteOptions::default()).await
    }

    pub async fn with_options(
        file_io: &FileIO,
        schema: SchemaRef,
        dir: &str,
        name: &str,
        opts: &WriteOptions,
    ) -> Result<Self> {
        let target = arrow_schema(&schema)?;
        let rolling = RollingFileWriterBuilder::new(
            ParquetWriterBuilder::new(opts.parquet(), schema),
            opts.target_file_size,
            file_io.clone(),
            DefaultLocationGenerator::with_data_location(dir.trim_end_matches('/').to_string()),
            DefaultFileNameGenerator::new(name.to_string(), None, DataFileFormat::Parquet),
        );
        Ok(Self {
            inner: DataFileWriterBuilder::new(rolling).build(None).await?,
            target,
            rows: 0,
        })
    }

    pub async fn write(&mut self, batch: &RecordBatch) -> Result<()> {
        if batch.num_rows() > 0 {
            self.rows += batch.num_rows() as u64;
            self.inner.write(conform(batch, &self.target)?).await?;
        }
        Ok(())
    }

    pub async fn close(mut self) -> Result<Vec<DataFile>> {
        self.inner.close().await
    }
}

/// Writes `batches` as Parquet data files under `dir`, named `{name}-*.parquet`.
pub async fn write_data_files(
    file_io: &FileIO,
    schema: SchemaRef,
    dir: &str,
    name: &str,
    opts: &WriteOptions,
    batches: impl IntoIterator<Item = RecordBatch>,
) -> Result<Vec<DataFile>> {
    let mut w = DataWriter::with_options(file_io, schema, dir, name, opts).await?;
    for b in batches {
        w.write(&b).await?;
    }
    w.close().await
}

/// Writes a v2 position-delete file for `positions` of `data_file`. The file
/// holds one data file's positions only, so its `file_path` bounds are equal
/// and readers scope it to that file (see [`scoped_data_file`]).
pub async fn write_position_deletes(
    file_io: &FileIO,
    dir: &str,
    name: &str,
    data_file: &str,
    positions: &RoaringTreemap,
    opts: &WriteOptions,
) -> Result<Vec<DataFile>> {
    let schema = position_delete_schema();
    let arrow = Arc::new(schema_to_arrow_schema(&schema)?);
    // Full-length statistics: truncated path bounds would not scope the file.
    let props = WriterProperties::builder()
        .set_compression(opts.compression)
        .set_statistics_truncate_length(None)
        .set_column_index_truncate_length(None)
        .build();
    let rolling = RollingFileWriterBuilder::new(
        ParquetWriterBuilder::new(props, schema),
        usize::MAX,
        file_io.clone(),
        DefaultLocationGenerator::with_data_location(dir.trim_end_matches('/').to_string()),
        DefaultFileNameGenerator::new(name.to_string(), None, DataFileFormat::Parquet),
    );
    let mut w = PositionDeleteFileWriterBuilder::new(rolling)
        .build(None)
        .await?;
    // Positions come sorted from the bitmap, as the spec requires.
    let all: Vec<i64> = positions.iter().map(|p| p as i64).collect();
    for chunk in all.chunks(1 << 20) {
        let batch = RecordBatch::try_new(
            arrow.clone(),
            vec![
                Arc::new(StringArray::from_iter_values(std::iter::repeat_n(
                    data_file,
                    chunk.len(),
                ))),
                Arc::new(Int64Array::from(chunk.to_vec())),
            ],
        )
        .map_err(err)?;
        w.write(batch).await?;
    }
    let files = w.close().await?;
    for f in &files {
        if scoped_data_file(f).as_deref() != Some(data_file) {
            return Err(err(format!(
                "position-delete file {} is not scoped to {data_file}",
                f.file_path()
            )));
        }
    }
    Ok(files)
}

/// The single data file a delete file applies to: a v3 DV's referenced file,
/// or a position-delete file whose `file_path` lower and upper bounds match.
pub fn scoped_data_file(f: &DataFile) -> Option<String> {
    if let Some(r) = f.referenced_data_file() {
        return Some(r);
    }
    if f.content_type() != DataContentType::PositionDeletes {
        return None;
    }
    let id = RESERVED_FIELD_ID_DELETE_FILE_PATH;
    let (lo, hi) = (f.lower_bounds().get(&id)?, f.upper_bounds().get(&id)?);
    match (lo.literal(), hi.literal()) {
        (PrimitiveLiteral::String(a), PrimitiveLiteral::String(b)) if a == b => Some(a.clone()),
        _ => None,
    }
}

/// Rows of one live data file, after its current deletes, with their file
/// position (`_pos`) and effective lineage (v3).
pub async fn read_live_rows(table: &Table, data_file: &str) -> Result<Vec<RecordBatch>> {
    let metadata = table.metadata();
    let mut columns: Vec<String> = metadata
        .current_schema()
        .as_struct()
        .fields()
        .iter()
        .map(|f| f.name.clone())
        .collect();
    columns.push(RESERVED_COL_NAME_POS.into());
    if metadata.format_version() >= FormatVersion::V3 {
        columns.push(RESERVED_COL_NAME_ROW_ID.into());
        columns.push(RESERVED_COL_NAME_LAST_UPDATED_SEQUENCE_NUMBER.into());
    }
    let tasks: Vec<FileScanTask> = table
        .scan()
        .select(columns)
        .build()?
        .plan_files()
        .await?
        .try_filter(|t| futures::future::ready(t.data_file_path() == data_file))
        .try_collect()
        .await?;
    if tasks.len() != 1 {
        return Err(err(format!(
            "{data_file}: expected one scan task, got {}",
            tasks.len()
        )));
    }
    let reader = ArrowReaderBuilder::new(table.file_io().clone(), Runtime::try_current()?).build();
    reader
        .read(Box::pin(stream::iter(tasks.into_iter().map(Ok))))?
        .stream()
        .try_collect()
        .await
}

/// A file as stored in an intent (Iceberg's DataFile JSON plus its spec id).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredFile {
    pub spec_id: i32,
    pub json: String,
}

fn partition_type(metadata: &TableMetadata, spec_id: i32) -> Result<iceberg::spec::StructType> {
    metadata
        .partition_spec_by_id(spec_id)
        .ok_or_else(|| err(format!("no partition spec {spec_id}")))?
        .partition_type(metadata.current_schema())
}

pub fn store(file: &SpecFile, metadata: &TableMetadata) -> Result<StoredFile> {
    store_with(
        file,
        &partition_type(metadata, file.spec_id)?,
        metadata.format_version(),
    )
}

pub fn store_with(
    file: &SpecFile,
    partition_type: &iceberg::spec::StructType,
    format_version: FormatVersion,
) -> Result<StoredFile> {
    Ok(StoredFile {
        spec_id: file.spec_id,
        json: serialize_data_file_to_json(file.file.clone(), partition_type, format_version)?,
    })
}

pub fn load(file: &StoredFile, metadata: &TableMetadata) -> Result<SpecFile> {
    Ok(SpecFile {
        file: deserialize_data_file_from_json(
            &file.json,
            file.spec_id,
            &partition_type(metadata, file.spec_id)?,
            metadata.current_schema(),
        )?,
        spec_id: file.spec_id,
    })
}

/// A [`Change`] in durable form.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredChange {
    pub operation: Option<String>,
    pub added_data: Vec<StoredFile>,
    pub removed_data: Vec<String>,
    pub added_deletes: Vec<StoredFile>,
    pub removed_deletes: Vec<String>,
    #[serde(default)]
    pub validate_deletes_after: Option<i64>,
}

impl StoredChange {
    pub fn from_change(change: &Change, metadata: &TableMetadata) -> Result<Self> {
        Ok(Self {
            operation: change.operation.as_ref().map(|o| o.as_str().to_string()),
            added_data: change
                .added_data
                .iter()
                .map(|f| store(f, metadata))
                .collect::<Result<_>>()?,
            removed_data: change.removed_data.iter().cloned().collect(),
            added_deletes: change
                .added_deletes
                .iter()
                .map(|f| store(f, metadata))
                .collect::<Result<_>>()?,
            removed_deletes: change.removed_deletes.iter().cloned().collect(),
            validate_deletes_after: change.validate_deletes_after,
        })
    }

    pub fn to_change(&self, metadata: &TableMetadata) -> Result<Change> {
        let operation = self
            .operation
            .as_ref()
            .map(|o| serde_json::from_value(serde_json::Value::String(o.clone())).map_err(err))
            .transpose()?;
        Ok(Change {
            operation,
            added_data: self
                .added_data
                .iter()
                .map(|f| load(f, metadata))
                .collect::<Result<_>>()?,
            removed_data: self.removed_data.iter().cloned().collect(),
            added_deletes: self
                .added_deletes
                .iter()
                .map(|f| load(f, metadata))
                .collect::<Result<_>>()?,
            removed_deletes: self.removed_deletes.iter().cloned().collect(),
            validate_deletes_after: self.validate_deletes_after,
        })
    }
}

/// An Arrow schema with only the named columns, for tests and readers.
pub fn project(schema: &ArrowSchema, names: &[&str]) -> Result<ArrowSchemaRef> {
    let idx = names
        .iter()
        .map(|n| schema.index_of(n).map_err(err))
        .collect::<Result<Vec<_>>>()?;
    Ok(Arc::new(schema.project(&idx).map_err(err)?))
}
