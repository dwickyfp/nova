//! The Parquet writer of LakeSpace data files.
//!
//! iceberg-rust's `ParquetWriter` writes every Iceberg type but `variant`: it
//! refuses one when it builds the file's column statistics. [`ParquetFiles`]
//! keeps that writer for every other schema and writes a schema that holds a
//! variant itself:
//!
//! - Arrow writes the variant column as a group of `metadata` and `value`
//!   binaries with the Parquet `VARIANT` annotation, unshredded, as the
//!   Iceberg v3 spec stores it. SQL `NULL` is a null group; a variant null is
//!   a group whose `value` encodes null.
//! - The statistics come from the Parquet footer by field id. The variant's
//!   own columns carry no field id and get none; every other column gets
//!   sizes, value and null counts, and bounds where Parquet's are exact.

use std::collections::HashMap;

use bytes::Bytes;
use datafusion::arrow::datatypes::SchemaRef as ArrowSchemaRef;
use datafusion::arrow::record_batch::RecordBatch;
use futures::future::BoxFuture;
use iceberg::io::{FileWrite, OutputFile};
use iceberg::spec::{
    DataContentType, DataFileBuilder, DataFileFormat, Datum, PrimitiveType, Schema, SchemaRef,
    Struct, Type,
};
use iceberg::writer::CurrentFileStatus;
use iceberg::writer::file_writer::{
    FileWriter, FileWriterBuilder, ParquetWriter, ParquetWriterBuilder,
};
use iceberg::{Error, ErrorKind, Result};
use parquet::arrow::AsyncArrowWriter;
use parquet::arrow::async_writer::AsyncFileWriter;
use parquet::file::metadata::ParquetMetaData;
use parquet::file::properties::WriterProperties;
use parquet::file::statistics::Statistics;

use crate::files::{arrow_schema, err};

/// Builds the Parquet writer of each data file of a schema.
#[derive(Clone)]
pub struct ParquetFiles {
    props: WriterProperties,
    schema: SchemaRef,
    variant: bool,
    iceberg: ParquetWriterBuilder,
}

impl ParquetFiles {
    pub fn new(props: WriterProperties, schema: SchemaRef) -> Self {
        Self {
            iceberg: ParquetWriterBuilder::new(props.clone(), schema.clone()),
            variant: schema
                .as_struct()
                .fields()
                .iter()
                .any(|f| holds_variant(&f.field_type)),
            props,
            schema,
        }
    }
}

/// Whether `t` is a variant or nests one.
fn holds_variant(t: &Type) -> bool {
    match t {
        Type::Variant(_) => true,
        Type::Primitive(_) => false,
        Type::Struct(s) => s.fields().iter().any(|f| holds_variant(&f.field_type)),
        Type::List(l) => holds_variant(&l.element_field.field_type),
        Type::Map(m) => {
            holds_variant(&m.key_field.field_type) || holds_variant(&m.value_field.field_type)
        }
    }
}

impl FileWriterBuilder for ParquetFiles {
    type R = ParquetFile;

    async fn build(&self, output: OutputFile) -> Result<ParquetFile> {
        if !self.variant {
            return Ok(ParquetFile::Iceberg(self.iceberg.build(output).await?));
        }
        Ok(ParquetFile::Variant(VariantFile {
            arrow: arrow_schema(&self.schema)?,
            schema: self.schema.clone(),
            props: self.props.clone(),
            output,
            writer: None,
            rows: 0,
        }))
    }
}

/// One Parquet data file being written.
pub enum ParquetFile {
    /// iceberg-rust's writer, for a schema without a variant.
    Iceberg(ParquetWriter),
    /// LakeSpace's writer, for a schema with a variant.
    Variant(VariantFile),
}

impl FileWriter for ParquetFile {
    async fn write(&mut self, batch: &RecordBatch) -> Result<()> {
        match self {
            ParquetFile::Iceberg(w) => w.write(batch).await,
            ParquetFile::Variant(w) => w.write(batch).await,
        }
    }

    async fn close(self) -> Result<Vec<DataFileBuilder>> {
        match self {
            ParquetFile::Iceberg(w) => w.close().await,
            ParquetFile::Variant(w) => w.close().await,
        }
    }
}

impl CurrentFileStatus for ParquetFile {
    fn current_file_path(&self) -> String {
        match self {
            ParquetFile::Iceberg(w) => w.current_file_path(),
            ParquetFile::Variant(w) => w.output.location().to_string(),
        }
    }

    fn current_row_num(&self) -> usize {
        match self {
            ParquetFile::Iceberg(w) => w.current_row_num(),
            ParquetFile::Variant(w) => w.rows,
        }
    }

    fn current_written_size(&self) -> usize {
        match self {
            ParquetFile::Iceberg(w) => w.current_written_size(),
            ParquetFile::Variant(w) => w
                .writer
                .as_ref()
                .map_or(0, |w| w.bytes_written() + w.in_progress_size()),
        }
    }
}

/// A data file whose schema holds a variant. The file is created on its
/// first row, so a writer that receives none leaves no file.
pub struct VariantFile {
    schema: SchemaRef,
    arrow: ArrowSchemaRef,
    props: WriterProperties,
    output: OutputFile,
    writer: Option<AsyncArrowWriter<Output>>,
    rows: usize,
}

impl VariantFile {
    async fn write(&mut self, batch: &RecordBatch) -> Result<()> {
        if batch.num_rows() == 0 {
            return Ok(());
        }
        let writer = match &mut self.writer {
            Some(w) => w,
            None => {
                let file = Output(self.output.writer().await?);
                let w =
                    AsyncArrowWriter::try_new(file, self.arrow.clone(), Some(self.props.clone()))
                        .map_err(err)?;
                self.writer.insert(w)
            }
        };
        writer.write(batch).await.map_err(err)?;
        self.rows += batch.num_rows();
        Ok(())
    }

    async fn close(mut self) -> Result<Vec<DataFileBuilder>> {
        let Some(mut writer) = self.writer.take() else {
            return Ok(vec![]);
        };
        let metadata = writer.finish().await.map_err(err)?;
        let size = writer.bytes_written() as u64;
        Ok(vec![data_file(
            &self.schema,
            &metadata,
            size,
            self.output.location().to_string(),
        )?])
    }
}

/// An Iceberg output file as the sink of Arrow's async Parquet writer.
struct Output(Box<dyn FileWrite>);

impl AsyncFileWriter for Output {
    fn write(&mut self, bs: Bytes) -> BoxFuture<'_, parquet::errors::Result<()>> {
        Box::pin(async move {
            self.0
                .write(bs)
                .await
                .map_err(|e| parquet::errors::ParquetError::External(Box::new(e)))
        })
    }

    fn complete(&mut self) -> BoxFuture<'_, parquet::errors::Result<()>> {
        Box::pin(async move {
            self.0
                .close()
                .await
                .map(|_| ())
                .map_err(|e| parquet::errors::ParquetError::External(Box::new(e)))
        })
    }
}

/// The data file of a written Parquet file: its metrics by field id, from the
/// footer.
fn data_file(
    schema: &Schema,
    metadata: &ParquetMetaData,
    size: u64,
    path: String,
) -> Result<DataFileBuilder> {
    let mut sizes: HashMap<i32, u64> = HashMap::new();
    let mut values: HashMap<i32, u64> = HashMap::new();
    let mut nulls: HashMap<i32, u64> = HashMap::new();
    let mut lower: HashMap<i32, Datum> = HashMap::new();
    let mut upper: HashMap<i32, Datum> = HashMap::new();
    for group in metadata.row_groups() {
        for column in group.columns() {
            let leaf = column.column_descr().self_type().get_basic_info();
            // A variant's `metadata` and `value` have no field id.
            if !leaf.has_id() {
                continue;
            }
            let id = leaf.id();
            *sizes.entry(id).or_default() += column.compressed_size() as u64;
            *values.entry(id).or_default() += column.num_values() as u64;
            let Some(stats) = column.statistics() else {
                continue;
            };
            if let Some(n) = stats.null_count_opt() {
                *nulls.entry(id).or_default() += n;
            }
            let Some(Type::Primitive(ty)) = schema.field_by_id(id).map(|f| f.field_type.as_ref())
            else {
                continue;
            };
            if stats.min_is_exact()
                && let Some(min) = bound(ty, stats, true)?
            {
                lower
                    .entry(id)
                    .and_modify(|b| {
                        if min < *b {
                            *b = min.clone()
                        }
                    })
                    .or_insert(min);
            }
            if stats.max_is_exact()
                && let Some(max) = bound(ty, stats, false)?
            {
                upper
                    .entry(id)
                    .and_modify(|b| {
                        if max > *b {
                            *b = max.clone()
                        }
                    })
                    .or_insert(max);
            }
        }
    }
    let mut builder = DataFileBuilder::default();
    builder
        .content(DataContentType::Data)
        .file_path(path)
        .file_format(DataFileFormat::Parquet)
        .partition(Struct::empty())
        .record_count(metadata.file_metadata().num_rows() as u64)
        .file_size_in_bytes(size)
        .column_sizes(sizes)
        .value_counts(values)
        .null_value_counts(nulls)
        .lower_bounds(lower)
        .upper_bounds(upper)
        .split_offsets(Some(
            metadata
                .row_groups()
                .iter()
                .filter_map(|g| g.file_offset())
                .collect(),
        ));
    Ok(builder)
}

/// A column chunk's lower (`min`) or upper bound as an Iceberg datum. Parquet
/// keeps a bound in its plain encoding, which is Iceberg's single-value
/// encoding but for a decimal in an `INT32` or `INT64`. Geospatial columns
/// have no scalar bounds, and NaN is never one.
fn bound(ty: &PrimitiveType, stats: &Statistics, min: bool) -> Result<Option<Datum>> {
    let unscaled = match (ty, stats) {
        (PrimitiveType::Geometry(_) | PrimitiveType::Geography(_), _) => return Ok(None),
        (PrimitiveType::Decimal { .. }, Statistics::Int32(s)) => {
            Some(if min { s.min_opt() } else { s.max_opt() }.map(|v| *v as i128))
        }
        (PrimitiveType::Decimal { .. }, Statistics::Int64(s)) => {
            Some(if min { s.min_opt() } else { s.max_opt() }.map(|v| *v as i128))
        }
        _ => None,
    };
    let datum = match unscaled {
        Some(v) => v
            .map(|v| Datum::try_from_bytes(&v.to_be_bytes(), ty.clone()))
            .transpose(),
        None => if min {
            stats.min_bytes_opt()
        } else {
            stats.max_bytes_opt()
        }
        .map(|b| Datum::try_from_bytes(b, ty.clone()))
        .transpose(),
    }
    .map_err(|e| {
        Error::new(
            ErrorKind::DataInvalid,
            format!("a Parquet bound does not fit the column type {ty}"),
        )
        .with_source(e)
    })?;
    Ok(datum.filter(|d| !d.is_nan()))
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use datafusion::arrow::array::{Array, ArrayRef, Int64Array, StringArray, StructArray};
    use datafusion::arrow::datatypes::{DataType, Field, Schema as ArrowSchema};
    use iceberg::io::{FileIOBuilder, LocalFsStorageFactory};
    use iceberg::spec::{NestedField, PartitionSpec, VariantType};
    use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;
    use parquet::basic::LogicalType;
    use parquet_variant_compute::{json_to_variant, variant_to_json};

    use super::*;
    use crate::files::{WriteOptions, write_data_files};

    /// `(id long, v variant)`, rows `{"a":1}`, a variant null and SQL NULL,
    /// as a SQL plan produces them (variant storage of `json_to_variant`).
    #[tokio::test]
    async fn a_variant_column_writes_iceberg_v3_variant() {
        let dir = tempfile::tempdir().unwrap();
        let io = FileIOBuilder::new(Arc::new(LocalFsStorageFactory)).build();
        let schema = Arc::new(
            Schema::builder()
                .with_fields(vec![
                    NestedField::required(1, "id", Type::Primitive(PrimitiveType::Long)).into(),
                    NestedField::optional(2, "v", Type::Variant(VariantType)).into(),
                ])
                .build()
                .unwrap(),
        );
        let json: ArrayRef = Arc::new(StringArray::from(vec![
            Some(r#"{"a":1}"#),
            Some("null"),
            None,
        ]));
        let v: StructArray = json_to_variant(&json).unwrap().into();
        let batch = RecordBatch::try_new(
            Arc::new(ArrowSchema::new(vec![
                Field::new("id", DataType::Int64, false),
                Field::new("v", v.data_type().clone(), true),
            ])),
            vec![Arc::new(Int64Array::from(vec![1, 2, 3])), Arc::new(v)],
        )
        .unwrap();
        let files = write_data_files(
            &io,
            schema,
            Arc::new(PartitionSpec::unpartition_spec()),
            dir.path().to_str().unwrap(),
            "t",
            &WriteOptions::default(),
            [batch],
        )
        .await
        .unwrap();
        assert_eq!(files.len(), 1);
        let file = &files[0];
        assert_eq!(file.record_count(), 3);
        assert_eq!(file.lower_bounds().get(&1), Some(&Datum::long(1)));
        assert_eq!(file.upper_bounds().get(&1), Some(&Datum::long(3)));
        assert_eq!(file.null_value_counts().get(&1), Some(&0));
        // The variant's own columns carry no field id and no metrics.
        assert!(!file.value_counts().contains_key(&2));
        assert!(!file.lower_bounds().contains_key(&2));

        let reader = ParquetRecordBatchReaderBuilder::try_new(
            std::fs::File::open(file.file_path()).unwrap(),
        )
        .unwrap();
        let group = &reader.parquet_schema().root_schema().get_fields()[1];
        assert!(matches!(
            group.get_basic_info().logical_type_ref(),
            Some(LogicalType::Variant { .. })
        ));
        assert_eq!(group.get_basic_info().id(), 2);
        let rows: Vec<RecordBatch> = reader.build().unwrap().map(|b| b.unwrap()).collect();
        let v = rows[0].column(1);
        let text = variant_to_json(v).unwrap();
        assert_eq!(text.value(0), r#"{"a":1}"#);
        // A variant null is a value; SQL NULL is a null group.
        assert!(v.is_valid(1));
        assert_eq!(text.value(1), "null");
        assert!(v.is_null(2));
    }

    #[test]
    fn variants_are_found_where_they_nest() {
        use iceberg::spec::{ListType, NestedField, StructType, VariantType};
        let variant = Type::Variant(VariantType);
        let list = Type::List(ListType::new(
            NestedField::list_element(2, variant.clone(), false).into(),
        ));
        let row = Type::Struct(StructType::new(vec![
            NestedField::optional(3, "v", variant.clone()).into(),
        ]));
        assert!(holds_variant(&variant));
        assert!(holds_variant(&list));
        assert!(holds_variant(&row));
        assert!(!holds_variant(&Type::Primitive(PrimitiveType::Long)));
    }

    #[test]
    fn decimal_bounds_in_integers_take_the_big_endian_form() {
        use parquet::file::statistics::ValueStatistics;
        let ty = PrimitiveType::Decimal {
            precision: 9,
            scale: 2,
        };
        let stats = Statistics::Int32(ValueStatistics::new(
            Some(-1234),
            Some(5678),
            None,
            Some(0),
            false,
        ));
        let min = bound(&ty, &stats, true).ok().flatten();
        let max = bound(&ty, &stats, false).ok().flatten();
        assert_eq!(min.map(|d| d.to_human_string()).as_deref(), Some("-12.34"));
        assert_eq!(max.map(|d| d.to_human_string()).as_deref(), Some("56.78"));
    }

    #[test]
    fn nan_is_never_a_bound() {
        use parquet::file::statistics::ValueStatistics;
        let stats = Statistics::Double(ValueStatistics::new(
            Some(f64::NAN),
            Some(2.5),
            None,
            Some(0),
            false,
        ));
        let ty = PrimitiveType::Double;
        assert!(bound(&ty, &stats, true).ok().flatten().is_none());
        assert_eq!(
            bound(&ty, &stats, false).ok().flatten(),
            Some(Datum::double(2.5))
        );
    }
}
