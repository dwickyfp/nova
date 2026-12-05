//! Result batches as `ExecutePlanResponse.ArrowBatch` payloads.
//!
//! Each payload is a whole Arrow IPC stream (schema, one batch, end), the
//! form the client opens per response. A batch larger than
//! [`MAX_BATCH_BYTES`] is split by rows, so no response is larger than the
//! client takes; an empty result is one batch of no rows, which still
//! carries the schema.

use arrow::array::RecordBatch;
use arrow::ipc::writer::StreamWriter;
use lakespace_sql::error::{ErrorCode, LakeSpaceError};

/// The most Arrow bytes one response carries, before IPC framing (Spark's
/// default `spark.connect.grpc.arrow.maxBatchSize`).
pub const MAX_BATCH_BYTES: usize = 4 << 20;

/// One response's payload: its row count and IPC stream bytes.
#[derive(Debug, Clone, PartialEq)]
pub struct Payload {
    pub rows: i64,
    pub data: Vec<u8>,
}

fn ipc(batch: &RecordBatch) -> Result<Vec<u8>, LakeSpaceError> {
    let internal = |e: arrow::error::ArrowError| {
        LakeSpaceError::new(ErrorCode::Internal, format!("encoding a result batch: {e}"))
    };
    let mut out = Vec::new();
    {
        let mut w = StreamWriter::try_new(&mut out, &batch.schema()).map_err(internal)?;
        w.write(batch).map_err(internal)?;
        w.finish().map_err(internal)?;
    }
    Ok(out)
}

/// The payloads of one batch, each at most about `max_bytes` of Arrow
/// data (a single row larger than that goes alone).
pub fn payloads(batch: &RecordBatch, max_bytes: usize) -> Result<Vec<Payload>, LakeSpaceError> {
    let rows = batch.num_rows();
    let size = batch.get_array_memory_size();
    let per_chunk = if rows == 0 || size <= max_bytes {
        rows.max(1)
    } else {
        (max_bytes / size.div_ceil(rows)).max(1)
    };
    let mut out = Vec::new();
    let mut offset = 0;
    loop {
        let len = per_chunk.min(rows - offset);
        let slice = batch.slice(offset, len);
        out.push(Payload {
            rows: len as i64,
            data: ipc(&slice)?,
        });
        offset += len;
        if offset >= rows {
            return Ok(out);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use arrow::array::{Int64Array, StringArray};
    use arrow::datatypes::{DataType, Field, Schema};
    use arrow::ipc::reader::StreamReader;
    use std::sync::Arc;

    fn batch(rows: i64) -> RecordBatch {
        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("s", DataType::Utf8, true),
        ]));
        RecordBatch::try_new(
            schema,
            vec![
                Arc::new(Int64Array::from_iter_values(0..rows)),
                Arc::new(StringArray::from_iter_values(
                    (0..rows).map(|i| i.to_string()),
                )),
            ],
        )
        .unwrap()
    }

    fn read(p: &Payload) -> Vec<RecordBatch> {
        StreamReader::try_new(std::io::Cursor::new(&p.data), None)
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    }

    #[test]
    fn a_large_batch_is_split_and_every_row_is_kept() {
        let b = batch(10_000);
        let parts = payloads(&b, 16 << 10).unwrap();
        assert!(parts.len() > 1, "{}", parts.len());
        let mut ids = vec![];
        for p in &parts {
            let batches = read(p);
            let rows: usize = batches.iter().map(|b| b.num_rows()).sum();
            assert_eq!(rows as i64, p.rows);
            for b in batches {
                let c = b.column(0).as_any().downcast_ref::<Int64Array>().unwrap();
                ids.extend(c.values().iter().copied());
            }
        }
        assert_eq!(ids, (0..10_000).collect::<Vec<_>>());
    }

    #[test]
    fn an_empty_result_still_carries_its_schema() {
        let parts = payloads(&batch(0), MAX_BATCH_BYTES).unwrap();
        assert_eq!(parts.len(), 1);
        assert_eq!(parts[0].rows, 0);
        let reader = StreamReader::try_new(std::io::Cursor::new(&parts[0].data), None).unwrap();
        assert_eq!(reader.schema().field(1).name(), "s");
    }
}
