//! Read-only DataFusion scans of a relation in a linked PostgreSQL database.

use std::fmt;
use std::sync::Arc;

use arrow::array::{
    ArrayRef, BinaryArray, BooleanArray, Float32Array, Float64Array, Int16Array, Int32Array,
    Int64Array, StringArray,
};
use arrow::datatypes::{DataType, Field, Schema, SchemaRef};
use arrow::record_batch::{RecordBatch, RecordBatchOptions};
use async_trait::async_trait;
use datafusion::catalog::{Session, TableProvider};
use datafusion::common::{DataFusionError, Result, ScalarValue};
use datafusion::execution::TaskContext;
use datafusion::logical_expr::{Expr, Operator, TableProviderFilterPushDown, TableType};
use datafusion::physical_plan::stream::RecordBatchStreamAdapter;
use datafusion::physical_plan::streaming::{PartitionStream, StreamingTableExec};
use datafusion::physical_plan::{ExecutionPlan, SendableRecordBatchStream};
use futures::{StreamExt, TryStreamExt};
use tokio_postgres::{Client, Row};

fn source_error() -> DataFusionError {
    DataFusionError::Execution("the linked PostgreSQL relation could not be read".into())
}

fn identifier(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// A connection opened under an already authorized source account, for this query.
pub struct PostgresTable {
    client: Arc<Client>,
    relation: String,
    schema: SchemaRef,
}

impl fmt::Debug for PostgresTable {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("PostgresTable")
    }
}

impl PostgresTable {
    pub async fn open(client: Arc<Client>, namespace: &str, name: &str) -> Result<Self> {
        let relation = format!("{}.{}", identifier(namespace), identifier(name));
        // Preparing the SELECT obtains the type of every output column without fetching any rows.
        let statement = client
            .prepare(&format!("SELECT * FROM {relation}"))
            .await
            .map_err(|_| source_error())?;
        let mut fields = Vec::new();
        for col in statement.columns() {
            let ty = match *col.type_() {
                tokio_postgres::types::Type::BOOL => DataType::Boolean,
                tokio_postgres::types::Type::INT2 => DataType::Int16,
                tokio_postgres::types::Type::INT4 => DataType::Int32,
                tokio_postgres::types::Type::INT8 => DataType::Int64,
                tokio_postgres::types::Type::FLOAT4 => DataType::Float32,
                tokio_postgres::types::Type::FLOAT8 => DataType::Float64,
                tokio_postgres::types::Type::TEXT | tokio_postgres::types::Type::VARCHAR => {
                    DataType::Utf8
                }
                tokio_postgres::types::Type::BYTEA => DataType::Binary,
                _ => {
                    return Err(DataFusionError::NotImplemented(
                        "the linked table has an unsupported PostgreSQL column type".into(),
                    ));
                }
            };
            fields.push(Field::new(col.name(), ty, true));
        }
        Ok(Self {
            client,
            relation,
            schema: Arc::new(Schema::new(fields)),
        })
    }

    fn predicate(&self, expr: &Expr) -> Option<String> {
        // Integer comparisons have identical ordering and NULL behavior in both engines.
        // Other filters, including collation-sensitive text comparisons, stay in DataFusion.
        match expr {
            Expr::IsNull(col) | Expr::IsNotNull(col) => {
                let Expr::Column(col) = col.as_ref() else {
                    return None;
                };
                self.schema.field_with_name(&col.name).ok()?;
                let test = if matches!(expr, Expr::IsNull(_)) {
                    "IS NULL"
                } else {
                    "IS NOT NULL"
                };
                Some(format!("{} {test}", identifier(&col.name)))
            }
            Expr::BinaryExpr(binary) => {
                let Expr::Column(col) = binary.left.as_ref() else {
                    return None;
                };
                if !matches!(
                    self.schema.field_with_name(&col.name).ok()?.data_type(),
                    DataType::Int16 | DataType::Int32 | DataType::Int64
                ) {
                    return None;
                }
                let Expr::Literal(literal, _) = binary.right.as_ref() else {
                    return None;
                };
                let value = match literal {
                    ScalarValue::Int16(Some(n)) => i64::from(*n),
                    ScalarValue::Int32(Some(n)) => i64::from(*n),
                    ScalarValue::Int64(Some(n)) => *n,
                    _ => return None,
                };
                let op = match binary.op {
                    Operator::Eq => "=",
                    Operator::NotEq => "<>",
                    Operator::Lt => "<",
                    Operator::LtEq => "<=",
                    Operator::Gt => ">",
                    Operator::GtEq => ">=",
                    _ => return None,
                };
                Some(format!("{} {op} {value}", identifier(&col.name)))
            }
            _ => None,
        }
    }
}

#[async_trait]
impl TableProvider for PostgresTable {
    fn schema(&self) -> SchemaRef {
        self.schema.clone()
    }
    fn table_type(&self) -> TableType {
        TableType::Base
    }

    fn supports_filters_pushdown(
        &self,
        filters: &[&Expr],
    ) -> Result<Vec<TableProviderFilterPushDown>> {
        Ok(filters
            .iter()
            .map(|e| {
                if self.predicate(e).is_some() {
                    TableProviderFilterPushDown::Exact
                } else {
                    TableProviderFilterPushDown::Unsupported
                }
            })
            .collect())
    }

    async fn scan(
        &self,
        _state: &dyn Session,
        projection: Option<&[usize]>,
        filters: &[Expr],
        limit: Option<usize>,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        let schema = match projection {
            Some(indices) => Arc::new(self.schema.project(indices)?),
            None => self.schema.clone(),
        };
        let mut columns = schema
            .fields()
            .iter()
            .map(|f| identifier(f.name()))
            .collect::<Vec<_>>()
            .join(", ");
        if columns.is_empty() {
            columns = "1".into(); // COUNT(*) still needs the number of rows.
        }
        let mut sql = format!("SELECT {columns} FROM {}", self.relation);
        if !filters.is_empty() {
            let predicates = filters
                .iter()
                .map(|f| self.predicate(f))
                .collect::<Option<Vec<_>>>()
                .ok_or_else(source_error)?;
            sql.push_str(" WHERE ");
            sql.push_str(&predicates.join(" AND "));
        }
        if let Some(limit) = limit {
            sql.push_str(&format!(" LIMIT {limit}"));
        }
        let partition = PgScan {
            client: self.client.clone(),
            schema: schema.clone(),
            sql,
        };
        Ok(Arc::new(StreamingTableExec::try_new(
            schema,
            vec![Arc::new(partition)],
            None,
            [],
            false,
            limit,
        )?))
    }
}

struct PgScan {
    client: Arc<Client>,
    schema: SchemaRef,
    sql: String,
}

impl fmt::Debug for PgScan {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("PostgresScan")
    }
}

impl PartitionStream for PgScan {
    fn schema(&self) -> &SchemaRef {
        &self.schema
    }
    fn execute(&self, _context: Arc<TaskContext>) -> SendableRecordBatchStream {
        let schema = self.schema.clone();
        let client = self.client.clone();
        let sql = self.sql.clone();
        let stream = futures::stream::once(async move {
            let rows = client
                .query_raw(&sql, std::iter::empty::<&str>())
                .await
                .map_err(|_| source_error())?;
            Ok::<_, DataFusionError>(rows.try_chunks(512).map(move |chunk| {
                let rows = chunk.map_err(|_| source_error())?;
                batch(&schema, &rows)
            }))
        })
        .try_flatten();
        Box::pin(RecordBatchStreamAdapter::new(self.schema.clone(), stream))
    }
}

fn batch(schema: &SchemaRef, rows: &[Row]) -> Result<RecordBatch> {
    let mut columns: Vec<ArrayRef> = Vec::new();
    for (i, field) in schema.fields().iter().enumerate() {
        macro_rules! values {
            ($ty:ty) => {
                rows.iter()
                    .map(|row| row.try_get::<_, Option<$ty>>(i))
                    .collect::<std::result::Result<Vec<_>, _>>()
                    .map_err(|_| source_error())?
            };
        }
        let column: ArrayRef = match field.data_type() {
            DataType::Boolean => Arc::new(BooleanArray::from(values!(bool))),
            DataType::Int16 => Arc::new(Int16Array::from(values!(i16))),
            DataType::Int32 => Arc::new(Int32Array::from(values!(i32))),
            DataType::Int64 => Arc::new(Int64Array::from(values!(i64))),
            DataType::Float32 => Arc::new(Float32Array::from(values!(f32))),
            DataType::Float64 => Arc::new(Float64Array::from(values!(f64))),
            DataType::Utf8 => Arc::new(StringArray::from(values!(&str))),
            DataType::Binary => Arc::new(BinaryArray::from(values!(&[u8]))),
            _ => return Err(source_error()),
        };
        columns.push(column);
    }
    let options = RecordBatchOptions::new().with_row_count(Some(rows.len()));
    Ok(RecordBatch::try_new_with_options(
        schema.clone(),
        columns,
        &options,
    )?)
}
