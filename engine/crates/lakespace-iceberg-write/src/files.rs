//! Writing and reading the files a transaction touches.

use std::collections::HashMap;
use std::sync::Arc;

use datafusion::arrow::array::{ArrayRef, Int64Array, StringArray, new_null_array};
use datafusion::arrow::compute::{CastOptions, cast_with_options};
use datafusion::arrow::datatypes::{Schema as ArrowSchema, SchemaRef as ArrowSchemaRef};
use datafusion::arrow::record_batch::RecordBatch;
use futures::{TryStreamExt, stream};
use iceberg::arrow::{ArrowReaderBuilder, RecordBatchPartitionSplitter, schema_to_arrow_schema};
use iceberg::io::FileIO;
use iceberg::metadata_columns::RESERVED_FIELD_ID_DELETE_FILE_PATH;
use iceberg::metadata_columns::{
    RESERVED_COL_NAME_LAST_UPDATED_SEQUENCE_NUMBER, RESERVED_COL_NAME_POS,
    RESERVED_COL_NAME_ROW_ID, last_updated_sequence_number_field, row_id_field,
};
use iceberg::scan::FileScanTask;
use iceberg::spec::{
    DataContentType, DataFile, DataFileFormat, FormatVersion, PartitionKey, PartitionSpecRef,
    PrimitiveLiteral, Schema, SchemaRef, Struct, TableMetadata, deserialize_data_file_from_json,
    serialize_data_file_to_json,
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
    /// Declared types narrower than their Iceberg type, checked on every
    /// write ([`crate::values`]).
    pub declared: crate::values::DeclaredTypes,
}

impl Default for WriteOptions {
    fn default() -> Self {
        Self {
            compression: Compression::ZSTD(ZstdLevel::default()),
            target_file_size: DEFAULT_TARGET_FILE_SIZE,
            declared: crate::values::DeclaredTypes::new(),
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
                        format!("LakeSpace writer: compression codec {other} is not supported"),
                    ));
                }
            };
        }
        if let Some(size) = props.get("write.target-file-size-bytes") {
            o.target_file_size = size
                .parse()
                .map_err(|e| err(format!("write.target-file-size-bytes: {e}")))?;
        }
        o.declared = crate::values::declared_types(props)?;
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

/// Error code of a write whose input has columns the table does not have.
pub const UNKNOWN_COLUMN: &str = "LAKESPACE_UNKNOWN_COLUMN";

fn field_id(f: &datafusion::arrow::datatypes::Field) -> Option<i32> {
    f.metadata()
        .get(parquet::arrow::PARQUET_FIELD_ID_META_KEY)
        .and_then(|v| v.parse().ok())
}

/// Iceberg's reserved metadata columns (`_pos`, `_file`, `_row_id`, ...):
/// readers add them, and a write drops those its target does not hold.
fn metadata_column(f: &datafusion::arrow::datatypes::Field) -> bool {
    // Reserved field ids count down from i32::MAX.
    field_id(f).is_some_and(|id| id > i32::MAX - 1000)
        || iceberg::metadata_columns::is_metadata_column_name(f.name())
}

/// Projects and casts `batch` to `target`.
///
/// Each input column resolves to a target column by name, or else by the
/// Iceberg field id it carries (so a column renamed since the batch was
/// read still lands in its column). An input column that resolves to nothing fails with
/// [`UNKNOWN_COLUMN`] naming it, never written as nulls; so do two input
/// columns for one target column. Iceberg metadata columns the target does
/// not hold are dropped. Target columns the input lacks become nulls when
/// nullable (for example lineage of new rows), else fail.
pub fn conform(batch: &RecordBatch, target: &ArrowSchemaRef) -> Result<RecordBatch> {
    let opts = CastOptions {
        safe: false,
        ..Default::default()
    };
    let by_id: HashMap<i32, usize> = target
        .fields()
        .iter()
        .enumerate()
        .filter_map(|(i, f)| field_id(f).map(|id| (id, i)))
        .collect();
    let mut source: Vec<Option<usize>> = vec![None; target.fields().len()];
    let mut unknown = Vec::new();
    for (j, f) in batch.schema().fields().iter().enumerate() {
        // By name first: batches of a SQL plan can carry another table's
        // field ids. The id resolves a column the target names differently
        // (a rename since the batch was read).
        let resolved = target
            .index_of(f.name())
            .ok()
            .or_else(|| field_id(f).and_then(|id| by_id.get(&id).copied()));
        match resolved {
            Some(i) if source[i].is_some() => {
                return Err(Error::new(
                    ErrorKind::DataInvalid,
                    format!(
                        "{UNKNOWN_COLUMN}: input columns '{}' and '{}' both resolve to column '{}'",
                        batch.schema().field(source[i].unwrap()).name(),
                        f.name(),
                        target.field(i).name()
                    ),
                ));
            }
            Some(i) => source[i] = Some(j),
            None if metadata_column(f) => {}
            None => unknown.push(f.name().clone()),
        }
    }
    if !unknown.is_empty() {
        return Err(Error::new(
            ErrorKind::DataInvalid,
            format!(
                "{UNKNOWN_COLUMN}: the table has no column {}",
                unknown
                    .iter()
                    .map(|n| format!("'{n}'"))
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
        ));
    }
    let cols = target
        .fields()
        .iter()
        .zip(&source)
        .map(|(f, j)| match j.map(|j| batch.column(j)) {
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
    crate::parquet_files::ParquetFiles,
    DefaultLocationGenerator,
    DefaultFileNameGenerator,
>;

/// A streaming Parquet data-file writer for one partition (or an
/// unpartitioned table), rolling at the target file size.
pub struct DataWriter {
    inner: Inner,
    target: ArrowSchemaRef,
    declared: crate::values::DeclaredTypes,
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
        Self::for_partition(file_io, schema, dir, name, opts, None).await
    }

    /// A writer whose files all belong to `partition`. Files go under the
    /// partition's path below `dir` and carry its partition values.
    pub async fn for_partition(
        file_io: &FileIO,
        schema: SchemaRef,
        dir: &str,
        name: &str,
        opts: &WriteOptions,
        partition: Option<PartitionKey>,
    ) -> Result<Self> {
        let target = arrow_schema(&schema)?;
        let rolling = RollingFileWriterBuilder::new(
            crate::parquet_files::ParquetFiles::new(opts.parquet(), schema),
            opts.target_file_size,
            file_io.clone(),
            DefaultLocationGenerator::with_data_location(dir.trim_end_matches('/').to_string()),
            DefaultFileNameGenerator::new(name.to_string(), None, DataFileFormat::Parquet),
        );
        Ok(Self {
            inner: DataFileWriterBuilder::new(rolling).build(partition).await?,
            target,
            declared: opts.declared.clone(),
            rows: 0,
        })
    }

    /// Writes `batch` conformed to the file's schema. A value its column's
    /// type refuses fails the write ([`crate::values`]).
    pub async fn write(&mut self, batch: &RecordBatch) -> Result<()> {
        if batch.num_rows() > 0 {
            let batch = conform(batch, &self.target)?;
            crate::values::check(&batch, &self.declared)?;
            self.rows += batch.num_rows() as u64;
            self.inner.write(batch).await?;
        }
        Ok(())
    }

    pub async fn close(mut self) -> Result<Vec<DataFile>> {
        self.inner.close().await
    }
}

/// Open partition writers a [`TableWriter`] keeps before it closes the
/// oldest one. Each open writer buffers a Parquet row group, so this bounds
/// the memory of a write that touches many partitions.
pub const DEFAULT_MAX_OPEN_PARTITIONS: usize = 32;

/// Writes rows into a table's partition spec: each batch is split by the
/// spec's transforms (identity, bucket, truncate, year, month, day, hour) and
/// every partition gets its own rolling writer. An unpartitioned spec uses
/// one writer. When more than `max_open` partitions are open, the oldest is
/// closed; a later row of that partition opens a new file.
pub struct TableWriter {
    file_io: FileIO,
    schema: SchemaRef,
    spec: PartitionSpecRef,
    dir: String,
    name: String,
    opts: WriteOptions,
    target: ArrowSchemaRef,
    splitter: Option<RecordBatchPartitionSplitter>,
    /// Open partition writers, oldest first.
    open: Vec<(Struct, DataWriter)>,
    max_open: usize,
    /// Writers opened so far; numbers file names so a reopened partition
    /// never reuses a name.
    opened: usize,
    written: Vec<DataFile>,
    pub rows: u64,
}

impl TableWriter {
    /// A writer for `spec`, with data files named `{name}-w<n>-*.parquet`
    /// under `dir` (and the partition path for a partitioned spec).
    pub fn new(
        file_io: &FileIO,
        schema: SchemaRef,
        spec: PartitionSpecRef,
        dir: &str,
        name: &str,
        opts: &WriteOptions,
    ) -> Result<Self> {
        let splitter = if spec.is_unpartitioned() {
            None
        } else {
            Some(RecordBatchPartitionSplitter::try_new_with_computed_values(
                schema.clone(),
                spec.clone(),
            )?)
        };
        Ok(Self {
            file_io: file_io.clone(),
            target: arrow_schema(&schema)?,
            schema,
            spec,
            dir: dir.to_string(),
            name: name.to_string(),
            opts: opts.clone(),
            splitter,
            open: Vec::new(),
            max_open: DEFAULT_MAX_OPEN_PARTITIONS,
            opened: 0,
            written: Vec::new(),
            rows: 0,
        })
    }

    /// Caps the open partition writers (at least one).
    pub fn with_max_open(mut self, max_open: usize) -> Self {
        self.max_open = max_open.max(1);
        self
    }

    /// The spec id every written file belongs to.
    pub fn spec_id(&self) -> i32 {
        self.spec.spec_id()
    }

    pub async fn write(&mut self, batch: &RecordBatch) -> Result<()> {
        if batch.num_rows() == 0 {
            return Ok(());
        }
        let batch = conform(batch, &self.target)?;
        self.rows += batch.num_rows() as u64;
        let parts = match &self.splitter {
            None => vec![(Struct::empty(), None, batch)],
            Some(s) => s
                .split(&batch)?
                .into_iter()
                .map(|(key, b)| (key.data().clone(), Some(key), b))
                .collect(),
        };
        for (data, key, part) in parts {
            let found = self.open.iter().position(|(d, _)| *d == data);
            let i = match found {
                Some(i) => i,
                None => {
                    if self.open.len() >= self.max_open {
                        let (_, oldest) = self.open.remove(0);
                        self.written.extend(oldest.close().await?);
                    }
                    let name = format!("{}-w{}", self.name, self.opened);
                    self.opened += 1;
                    let w = DataWriter::for_partition(
                        &self.file_io,
                        self.schema.clone(),
                        &self.dir,
                        &name,
                        &self.opts,
                        key,
                    )
                    .await?;
                    self.open.push((data, w));
                    self.open.len() - 1
                }
            };
            self.open[i].1.write(&part).await?;
        }
        Ok(())
    }

    /// Closes every open writer and returns all files written.
    pub async fn close(mut self) -> Result<Vec<DataFile>> {
        for (_, w) in self.open.drain(..) {
            self.written.extend(w.close().await?);
        }
        Ok(self.written)
    }
}

/// Writes `batches` into `spec` as Parquet data files under `dir`, named
/// `{name}-*.parquet`.
pub async fn write_data_files(
    file_io: &FileIO,
    schema: SchemaRef,
    spec: PartitionSpecRef,
    dir: &str,
    name: &str,
    opts: &WriteOptions,
    batches: impl IntoIterator<Item = RecordBatch>,
) -> Result<Vec<DataFile>> {
    let mut w = TableWriter::new(file_io, schema, spec, dir, name, opts)?;
    for b in batches {
        w.write(&b).await?;
    }
    w.close().await
}

/// Writes a v2 position-delete file for `positions` of `data_file`. The file
/// holds one data file's positions only, so its `file_path` bounds are equal
/// and readers scope it to that file (see [`scoped_data_file`]).
/// `partition` is the data file's partition: the delete file lives in it.
pub async fn write_position_deletes(
    file_io: &FileIO,
    dir: &str,
    name: &str,
    data_file: &str,
    partition: Option<PartitionKey>,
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
        .build(partition)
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

/// File positions of the live rows of one live data file, after every delete
/// that applies to it now (position, equality or deletion vector).
pub async fn live_positions(table: &Table, data_file: &str) -> Result<RoaringTreemap> {
    let tasks: Vec<FileScanTask> = table
        .scan()
        .select([RESERVED_COL_NAME_POS])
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
    let batches: Vec<RecordBatch> = reader
        .read(Box::pin(stream::iter(tasks.into_iter().map(Ok))))?
        .stream()
        .try_collect()
        .await?;
    let mut out = RoaringTreemap::new();
    for b in &batches {
        let pos = b
            .column_by_name(RESERVED_COL_NAME_POS)
            .and_then(|c| c.as_any().downcast_ref::<Int64Array>())
            .ok_or_else(|| err(format!("{data_file}: no {RESERVED_COL_NAME_POS} column")))?;
        for p in pos.iter().flatten() {
            out.insert(p as u64);
        }
    }
    Ok(out)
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
    #[serde(
        default,
        rename = "refresh_base",
        skip_serializing_if = "Option::is_none"
    )]
    pub write_base: Option<crate::producer::WriteBase>,
    #[serde(default)]
    pub rewrite_manifests: Option<crate::producer::ManifestRewrite>,
    #[serde(default)]
    pub summary: std::collections::BTreeMap<String, String>,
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
            write_base: change.write_base.clone(),
            rewrite_manifests: change.rewrite_manifests.clone(),
            summary: change.summary.clone(),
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
            write_base: self.write_base.clone(),
            rewrite_manifests: self.rewrite_manifests.clone(),
            summary: self.summary.clone(),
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

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use datafusion::arrow::array::{Int64Array, StringArray, TimestampMicrosecondArray};
    use iceberg::io::{FileIOBuilder, LocalFsStorageFactory};
    use iceberg::spec::{NestedField, PartitionSpec, PrimitiveType, Transform, Type};
    use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;

    use super::*;

    const DAY_US: i64 = 86_400_000_000;

    fn table() -> (SchemaRef, PartitionSpecRef) {
        let schema = Schema::builder()
            .with_fields(vec![
                NestedField::required(1, "id", Type::Primitive(PrimitiveType::Long)).into(),
                NestedField::optional(2, "region", Type::Primitive(PrimitiveType::String)).into(),
                NestedField::required(3, "ts", Type::Primitive(PrimitiveType::Timestamp)).into(),
            ])
            .build()
            .unwrap();
        let spec = PartitionSpec::builder(schema.clone())
            .with_spec_id(0)
            .add_partition_field("region", "region", Transform::Identity)
            .unwrap()
            .add_partition_field("ts", "ts_day", Transform::Day)
            .unwrap()
            .add_partition_field("id", "id_bucket", Transform::Bucket(4))
            .unwrap()
            .build()
            .unwrap();
        (Arc::new(schema), Arc::new(spec))
    }

    /// Rows `from..to`: three regions (one null), five days 40 days apart
    /// (two years, five months), ids spread over the buckets.
    fn rows(schema: &Schema, from: i64, to: i64) -> RecordBatch {
        let ids: Vec<i64> = (from..to).collect();
        let regions: Vec<Option<&str>> = ids
            .iter()
            .map(|i| [Some("eu"), Some("us"), None][(i % 3) as usize])
            .collect();
        let ts: Vec<i64> = ids
            .iter()
            .map(|i| 1_700_000_000_000_000 + (i % 5) * 40 * DAY_US)
            .collect();
        RecordBatch::try_new(
            arrow_schema(schema).unwrap(),
            vec![
                Arc::new(Int64Array::from(ids)),
                Arc::new(StringArray::from(regions)),
                Arc::new(TimestampMicrosecondArray::from(ts)),
            ],
        )
        .unwrap()
    }

    fn read(path: &str) -> Vec<RecordBatch> {
        let f = std::fs::File::open(path).unwrap();
        ParquetRecordBatchReaderBuilder::try_new(f)
            .unwrap()
            .build()
            .unwrap()
            .collect::<std::result::Result<_, _>>()
            .unwrap()
    }

    #[tokio::test]
    async fn partitioned_writes_keep_each_file_in_one_partition() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        let io = FileIOBuilder::new(Arc::new(LocalFsStorageFactory)).build();
        let (schema, spec) = table();
        // Two open writers for 60 partitions: most partitions are closed and
        // reopened, so a partition ends up in several files.
        let mut w = TableWriter::new(
            &io,
            schema.clone(),
            spec.clone(),
            root,
            "t",
            &WriteOptions::default(),
        )
        .unwrap()
        .with_max_open(2);
        for k in 0..6 {
            w.write(&rows(&schema, k * 100, (k + 1) * 100))
                .await
                .unwrap();
        }
        assert_eq!(w.rows, 600);
        let files = w.close().await.unwrap();

        let splitter = RecordBatchPartitionSplitter::try_new_with_computed_values(
            schema.clone(),
            spec.clone(),
        )
        .unwrap();
        let mut paths = HashSet::new();
        let mut partitions = HashSet::new();
        let mut ids = Vec::new();
        for f in &files {
            assert!(
                paths.insert(f.file_path().to_string()),
                "duplicate {}",
                f.file_path()
            );
            assert!(f.file_path().contains("/region="), "{}", f.file_path());
            let batches = read(f.file_path());
            let n: usize = batches.iter().map(|b| b.num_rows()).sum();
            assert_eq!(n as u64, f.record_count());
            for b in &batches {
                // Every row of the file maps to the file's partition.
                for (key, part) in splitter.split(b).unwrap() {
                    assert_eq!(key.data(), f.partition(), "{}", f.file_path());
                    let col = part
                        .column(0)
                        .as_any()
                        .downcast_ref::<Int64Array>()
                        .unwrap();
                    ids.extend(col.values().iter().copied());
                }
            }
            partitions.insert(f.partition().clone());
        }
        ids.sort_unstable();
        assert_eq!(ids, (0..600).collect::<Vec<_>>());
        assert!(partitions.len() > 2, "{} partitions", partitions.len());
        assert!(
            files.len() > partitions.len(),
            "eviction reopened no partition"
        );
    }

    /// Every transform, one at a time: each file's rows belong to its partition.
    #[tokio::test]
    async fn every_transform_writes_rows_into_their_partition() {
        let (schema, _) = table();
        let cases = [
            ("region", Transform::Identity),
            ("region", Transform::Truncate(1)),
            ("id", Transform::Bucket(8)),
            ("id", Transform::Truncate(100)),
            ("ts", Transform::Year),
            ("ts", Transform::Month),
            ("ts", Transform::Day),
            ("ts", Transform::Hour),
        ];
        for (column, transform) in cases {
            let spec = Arc::new(
                PartitionSpec::builder(schema.clone())
                    .with_spec_id(0)
                    .add_partition_field(column, "p", transform)
                    .unwrap()
                    .build()
                    .unwrap(),
            );
            let dir = tempfile::tempdir().unwrap();
            let io = FileIOBuilder::new(Arc::new(LocalFsStorageFactory)).build();
            let files = write_data_files(
                &io,
                schema.clone(),
                spec.clone(),
                dir.path().to_str().unwrap(),
                "t",
                &WriteOptions::default(),
                [rows(&schema, 0, 300)],
            )
            .await
            .unwrap();
            let splitter = RecordBatchPartitionSplitter::try_new_with_computed_values(
                schema.clone(),
                spec.clone(),
            )
            .unwrap();
            let mut n = 0;
            for f in &files {
                assert!(
                    f.file_path().contains("/p="),
                    "{transform}: {}",
                    f.file_path()
                );
                for b in read(f.file_path()) {
                    n += b.num_rows();
                    for (key, _) in splitter.split(&b).unwrap() {
                        assert_eq!(key.data(), f.partition(), "{transform}: {}", f.file_path());
                    }
                }
            }
            assert_eq!(n, 300, "{transform}");
            assert!(files.len() > 1, "{transform}: one partition only");
        }
    }

    #[tokio::test]
    async fn unpartitioned_writes_use_one_writer() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        let io = FileIOBuilder::new(Arc::new(LocalFsStorageFactory)).build();
        let (schema, _) = table();
        let spec = Arc::new(PartitionSpec::unpartition_spec());
        let files = write_data_files(
            &io,
            schema.clone(),
            spec,
            root,
            "t",
            &WriteOptions::default(),
            (0..3).map(|k| rows(&schema, k * 10, (k + 1) * 10)),
        )
        .await
        .unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].record_count(), 30);
        assert!(files[0].partition().fields().is_empty());
    }
}

#[cfg(test)]
mod conform_tests {
    use std::collections::HashMap;

    use datafusion::arrow::array::{Array, AsArray, Int64Array, StringArray};
    use datafusion::arrow::datatypes::{DataType, Field, Int64Type};
    use iceberg::spec::{NestedField, PrimitiveType, Type};
    use parquet::arrow::PARQUET_FIELD_ID_META_KEY;

    use super::*;

    /// `(id long, area string)`: `region` (field 2) renamed to `area`.
    fn target() -> ArrowSchemaRef {
        let schema = Schema::builder()
            .with_fields(vec![
                NestedField::required(1, "id", Type::Primitive(PrimitiveType::Long)).into(),
                NestedField::optional(2, "area", Type::Primitive(PrimitiveType::String)).into(),
            ])
            .build()
            .unwrap();
        arrow_schema(&schema).unwrap()
    }

    fn field(name: &str, t: DataType, id: Option<i32>) -> Field {
        let f = Field::new(name, t, true);
        match id {
            Some(id) => f.with_metadata(HashMap::from([(
                PARQUET_FIELD_ID_META_KEY.to_string(),
                id.to_string(),
            )])),
            None => f,
        }
    }

    fn batch(fields: Vec<Field>) -> RecordBatch {
        let cols: Vec<ArrayRef> = fields
            .iter()
            .map(|f| -> ArrayRef {
                match f.data_type() {
                    DataType::Int64 => Arc::new(Int64Array::from(vec![1, 2])),
                    _ => Arc::new(StringArray::from(vec!["n", "s"])),
                }
            })
            .collect();
        RecordBatch::try_new(Arc::new(ArrowSchema::new(fields)), cols).unwrap()
    }

    #[test]
    fn an_unknown_name_fails_instead_of_writing_nulls() {
        let b = batch(vec![
            field("id", DataType::Int64, None),
            field("region", DataType::Utf8, None),
            field("pos", DataType::Int64, None),
        ]);
        let e = conform(&b, &target()).unwrap_err().to_string();
        assert!(e.contains(UNKNOWN_COLUMN), "{e}");
        assert!(e.contains("'region', 'pos'"), "{e}");
    }

    #[test]
    fn a_field_id_resolves_a_renamed_column() {
        let b = batch(vec![
            field("id", DataType::Int64, Some(1)),
            field("region", DataType::Utf8, Some(2)),
        ]);
        let out = conform(&b, &target()).unwrap();
        assert_eq!(out.column(1).as_string::<i32>().value(1), "s");
    }

    #[test]
    fn two_inputs_for_one_column_fail() {
        let b = batch(vec![
            field("id", DataType::Int64, None),
            field("area", DataType::Utf8, None),
            field("region", DataType::Utf8, Some(2)),
        ]);
        let e = conform(&b, &target()).unwrap_err().to_string();
        assert!(e.contains("both resolve to column 'area'"), "{e}");
    }

    #[test]
    fn metadata_columns_drop_and_missing_nullable_columns_are_null() {
        let b = batch(vec![
            field("id", DataType::Int64, None),
            field("_pos", DataType::Int64, Some(i32::MAX - 2)),
            field("_row_id", DataType::Int64, None),
        ]);
        let out = conform(&b, &target()).unwrap();
        assert_eq!(out.num_columns(), 2);
        assert_eq!(out.column(0).as_primitive::<Int64Type>().value(0), 1);
        assert_eq!(out.column(1).null_count(), 2);
    }

    #[test]
    fn a_missing_required_column_fails() {
        let b = batch(vec![field("area", DataType::Utf8, None)]);
        let e = conform(&b, &target()).unwrap_err().to_string();
        assert!(e.contains("input has no column 'id'"), "{e}");
    }
}
