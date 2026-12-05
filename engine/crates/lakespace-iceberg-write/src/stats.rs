//! Table statistics refresh (M4-008).
//!
//! [`refresh_statistics`] computes, for the current snapshot, a number of
//! distinct values (NDV) per column and registers them as the table's
//! statistics file: a Puffin file with one `apache-datasketches-theta-v1`
//! blob per column, each with an `ndv` property, as Iceberg Java and Spark
//! write them. A column's sketch is updated with each non-null value's
//! Iceberg single-value binary form (little-endian numbers, UTF-8 strings,
//! big-endian decimal unscaled values), hashed as raw bytes with the default
//! seed, so other engines can merge and read the sketches. Nested columns
//! and types without a single-value form are skipped.
//!
//! The file is written under the table's `metadata/` directory and set with
//! `SetStatistics` for that snapshot, replacing earlier statistics for it.
//! Statistics carry no data change, so concurrent commits do not conflict;
//! the orphan sweep keeps every registered statistics file, and snapshot
//! expiry drops the statistics of expired snapshots.
//!
//! Every run is recorded in the maintenance audit (`REFRESH_STATISTICS`).

use std::collections::HashMap;

use datafusion::arrow::array::{
    ArrayRef, AsArray, BinaryArray, BooleanArray, Decimal128Array, FixedSizeBinaryArray,
    LargeBinaryArray, LargeStringArray, StringArray, StringViewArray,
};
use datafusion::arrow::datatypes::{
    DataType, Date32Type, Float32Type, Float64Type, Int32Type, Int64Type, Time64MicrosecondType,
    TimeUnit, TimestampMicrosecondType, TimestampNanosecondType,
};
use datasketches::hash::value::raw_bytes;
use datasketches::theta::{ThetaSketch, ThetaSketchBuilder};
use futures::TryStreamExt;
use iceberg::puffin::{Blob, CompressionCodec, PuffinWriter};
use iceberg::spec::{BlobMetadata, PrimitiveType, StatisticsFile, Type};
use iceberg::table::Table;
use iceberg::{Error, ErrorKind, Result, TableRequirement, TableUpdate};
use serde_json::json;

use crate::intent::MaintenanceRun;
use crate::rest::CommitOutcome;
use crate::txn::{Coordinator, parse_ident};

/// The Puffin blob type of a theta sketch (Iceberg's name).
pub const THETA_BLOB: &str = "apache-datasketches-theta-v1";
/// The blob property holding the NDV estimate.
pub const NDV_PROPERTY: &str = "ndv";

#[derive(Debug, Clone, Default)]
pub struct StatsOptions {
    /// Columns to compute; default every supported top-level column.
    pub columns: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct StatsReport {
    pub table: String,
    pub snapshot_id: Option<i64>,
    pub statistics_path: Option<String>,
    /// (column, field id, NDV estimate).
    pub columns: Vec<(String, i32, u64)>,
    pub rows: u64,
}

fn invalid(msg: String) -> Error {
    Error::new(ErrorKind::DataInvalid, msg)
}

fn supported(t: &PrimitiveType) -> bool {
    !matches!(
        t,
        PrimitiveType::Geometry { .. } | PrimitiveType::Geography { .. }
    )
}

/// The columns to compute: (name, field id).
fn columns(t: &Table, o: &StatsOptions) -> Result<Vec<(String, i32)>> {
    let schema = t.metadata().current_schema();
    let fields = schema.as_struct().fields();
    let primitive = |f: &iceberg::spec::NestedFieldRef| match f.field_type.as_ref() {
        Type::Primitive(p) => supported(p),
        _ => false,
    };
    match &o.columns {
        None => Ok(fields
            .iter()
            .filter(|f| primitive(f))
            .map(|f| (f.name.clone(), f.id))
            .collect()),
        Some(names) => names
            .iter()
            .map(|n| {
                let f = fields
                    .iter()
                    .find(|f| &f.name == n)
                    .ok_or_else(|| invalid(format!("no column '{n}'")))?;
                if !primitive(f) {
                    return Err(Error::new(
                        ErrorKind::FeatureUnsupported,
                        format!("statistics for column '{n}' of type {}", f.field_type),
                    ));
                }
                Ok((f.name.clone(), f.id))
            })
            .collect(),
    }
}

/// Minimal big-endian two's complement bytes of `v` (Java's
/// `BigInteger.toByteArray`), Iceberg's single-value form of a decimal.
fn decimal_bytes(v: i128) -> Vec<u8> {
    let b = v.to_be_bytes();
    let mut start = 0;
    while start < 15 {
        let (cur, next) = (b[start], b[start + 1]);
        let redundant = (cur == 0x00 && next & 0x80 == 0) || (cur == 0xff && next & 0x80 != 0);
        if !redundant {
            break;
        }
        start += 1;
    }
    b[start..].to_vec()
}

/// Updates `sketch` with the single-value bytes of every non-null value.
fn update(sketch: &mut ThetaSketch, column: &ArrayRef) -> Result<()> {
    let c = column.as_ref();
    macro_rules! le {
        ($t:ty) => {
            for v in c.as_primitive::<$t>().iter().flatten() {
                sketch.update(raw_bytes::from_slice(&v.to_le_bytes()));
            }
        };
    }
    macro_rules! bytes {
        ($t:ty) => {
            // DataSketches Java ignores empty input; so must the sketch.
            for v in c.as_any().downcast_ref::<$t>().unwrap().iter().flatten() {
                let v: &[u8] = v.as_ref();
                if !v.is_empty() {
                    sketch.update(raw_bytes::from_slice(v));
                }
            }
        };
    }
    match c.data_type() {
        DataType::Boolean => {
            let a: &BooleanArray = c.as_boolean();
            for v in a.iter().flatten() {
                sketch.update(raw_bytes::from_slice(&[v as u8]));
            }
        }
        DataType::Int32 => le!(Int32Type),
        DataType::Int64 => le!(Int64Type),
        DataType::Float32 => le!(Float32Type),
        DataType::Float64 => le!(Float64Type),
        DataType::Date32 => le!(Date32Type),
        DataType::Time64(TimeUnit::Microsecond) => le!(Time64MicrosecondType),
        DataType::Timestamp(TimeUnit::Microsecond, _) => le!(TimestampMicrosecondType),
        DataType::Timestamp(TimeUnit::Nanosecond, _) => le!(TimestampNanosecondType),
        DataType::Utf8 => bytes!(StringArray),
        DataType::LargeUtf8 => bytes!(LargeStringArray),
        DataType::Utf8View => bytes!(StringViewArray),
        DataType::Binary => bytes!(BinaryArray),
        DataType::LargeBinary => bytes!(LargeBinaryArray),
        DataType::FixedSizeBinary(_) => bytes!(FixedSizeBinaryArray),
        DataType::Decimal128(_, _) => {
            let a = c.as_any().downcast_ref::<Decimal128Array>().unwrap();
            for v in a.iter().flatten() {
                sketch.update(raw_bytes::from_slice(&decimal_bytes(v)));
            }
        }
        other => {
            return Err(Error::new(
                ErrorKind::FeatureUnsupported,
                format!("statistics for Arrow type {other}"),
            ));
        }
    }
    Ok(())
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default()
}

/// Computes and registers `table`'s statistics for its current snapshot,
/// and records the run in the maintenance audit.
pub async fn refresh_statistics(
    c: &Coordinator,
    table: &str,
    o: &StatsOptions,
) -> Result<StatsReport> {
    let started_at_ms = now_ms();
    let mut report = StatsReport {
        table: table.to_string(),
        ..Default::default()
    };
    let result = run(c, table, o, &mut report).await;
    let (outcome, reason) = match &result {
        Ok(()) => ("DONE", None),
        Err(e) => ("FAILED", Some(e.to_string())),
    };
    c.store
        .record_maintenance(&MaintenanceRun {
            run_id: uuid::Uuid::now_v7().to_string(),
            table: table.to_string(),
            kind: "REFRESH_STATISTICS".into(),
            dry_run: false,
            outcome: outcome.into(),
            reason,
            stats: json!({
                "snapshot_id": report.snapshot_id,
                "statistics_path": report.statistics_path,
                "rows": report.rows,
                "ndv": report.columns.iter().map(|(n, _, v)| (n.clone(), *v)).collect::<HashMap<_, _>>(),
            }),
            started_at_ms,
        })
        .await?;
    result.map(|()| report)
}

async fn run(
    c: &Coordinator,
    table: &str,
    o: &StatsOptions,
    report: &mut StatsReport,
) -> Result<()> {
    let ident = parse_ident(table)?;
    let t = c.load(&ident).await?;
    let md = t.metadata();
    let Some(snapshot) = md.current_snapshot() else {
        return Ok(());
    };
    let (snapshot_id, sequence_number) = (snapshot.snapshot_id(), snapshot.sequence_number());
    report.snapshot_id = Some(snapshot_id);
    let cols = columns(&t, o)?;
    if cols.is_empty() {
        return Ok(());
    }

    // One pass over the snapshot's live rows.
    let mut sketches: Vec<ThetaSketch> = cols
        .iter()
        .map(|_| ThetaSketchBuilder::default().build())
        .collect::<std::result::Result<_, _>>()
        .map_err(|e| invalid(format!("theta sketch: {e}")))?;
    let mut stream = t
        .scan()
        .snapshot_id(snapshot_id)
        .select(cols.iter().map(|(n, _)| n.clone()))
        .build()?
        .to_arrow(iceberg::arrow::ArrowReaderOptions::builder().build())
        .await?;
    while let Some(batch) = stream.try_next().await? {
        report.rows += batch.num_rows() as u64;
        for ((name, _), sketch) in cols.iter().zip(sketches.iter_mut()) {
            let column = batch
                .column_by_name(name)
                .ok_or_else(|| invalid(format!("the scan returned no column '{name}'")))?;
            update(sketch, column)?;
        }
    }

    // The Puffin file, one blob per column.
    let location = format!(
        "{}/metadata/{snapshot_id}-{}.stats",
        md.location().trim_end_matches('/'),
        uuid::Uuid::now_v7()
    );
    let io = c.file_io(table, &location).await?;
    let output = io.new_output(&location)?;
    let mut writer = PuffinWriter::new(
        &output,
        HashMap::from([("created-by".to_string(), "LakeSpace engine".to_string())]),
        false,
    )
    .await?;
    let mut blobs = Vec::new();
    let mut blob_bytes = 0_i64;
    for ((name, id), sketch) in cols.iter().zip(&sketches) {
        // Iceberg Java writes the estimate truncated.
        let ndv = sketch.estimate() as u64;
        let data = sketch.compact(true).serialize();
        blob_bytes += data.len() as i64;
        let properties = HashMap::from([(NDV_PROPERTY.to_string(), ndv.to_string())]);
        writer
            .add(
                Blob::builder()
                    .r#type(THETA_BLOB.to_string())
                    .fields(vec![*id])
                    .snapshot_id(snapshot_id)
                    .sequence_number(sequence_number)
                    .data(data)
                    .properties(properties.clone())
                    .build(),
                CompressionCodec::None,
            )
            .await?;
        blobs.push(BlobMetadata {
            r#type: THETA_BLOB.to_string(),
            snapshot_id,
            sequence_number,
            fields: vec![*id],
            properties,
        });
        report.columns.push((name.clone(), *id, ndv));
    }
    let file_size = writer.close().await?.size as i64;
    // Header magic (4 bytes), then the blobs, then the footer.
    let statistics = StatisticsFile {
        snapshot_id,
        statistics_path: location.clone(),
        file_size_in_bytes: file_size,
        file_footer_size_in_bytes: file_size - 4 - blob_bytes,
        key_metadata: None,
        blob_metadata: blobs,
    };

    // Register it; an unknown outcome is resolved by reading the table.
    for _ in 0..4 {
        let requirements = vec![TableRequirement::UuidMatch { uuid: md.uuid() }];
        let updates = vec![TableUpdate::SetStatistics {
            statistics: statistics.clone(),
        }];
        match c.port.commit(&ident, requirements, updates).await? {
            CommitOutcome::Committed => {
                report.statistics_path = Some(location);
                return Ok(());
            }
            CommitOutcome::Conflict(m) => {
                return Err(invalid(format!("statistics of {table} not set: {m}")));
            }
            CommitOutcome::Unknown(m) => {
                let now = c.load(&ident).await?;
                if now
                    .metadata()
                    .statistics_for_snapshot(snapshot_id)
                    .is_some_and(|s| s.statistics_path == location)
                {
                    report.statistics_path = Some(location);
                    return Ok(());
                }
                log::warn!("statistics of {table}: outcome unknown ({m}); sending again");
            }
        }
    }
    Err(Error::new(
        ErrorKind::Unexpected,
        format!("statistics of {table}: outcome unknown after 4 sends"),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decimal_bytes_match_java_big_integer() {
        assert_eq!(decimal_bytes(0), vec![0x00]);
        assert_eq!(decimal_bytes(1), vec![0x01]);
        assert_eq!(decimal_bytes(127), vec![0x7f]);
        assert_eq!(decimal_bytes(128), vec![0x00, 0x80]);
        assert_eq!(decimal_bytes(-1), vec![0xff]);
        assert_eq!(decimal_bytes(-128), vec![0x80]);
        assert_eq!(decimal_bytes(-129), vec![0xff, 0x7f]);
        assert_eq!(decimal_bytes(1234567), vec![0x12, 0xd6, 0x87]);
    }
}
