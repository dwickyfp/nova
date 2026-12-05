//! NSQL-EXPR-003: `TRY_CAST` turns only conversion failures into `NULL`.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use arrow::array::{RecordBatch, StringArray};
use arrow::datatypes::{DataType, Field, Schema};
use datafusion::parquet::arrow::ArrowWriter;
use datafusion::prelude::ParquetReadOptions;
use lakespace_sql::ErrorCode;
use lakespace_sql::plan::LakeSpaceSession;

fn dir() -> PathBuf {
    let d = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../target/test-evidence/lakespace-sql-try-cast")
        .join(uuid::Uuid::new_v4().simple().to_string());
    std::fs::create_dir_all(&d).unwrap();
    d.canonicalize().unwrap()
}

fn write(path: &Path) {
    let schema = Arc::new(Schema::new(vec![Field::new("s", DataType::Utf8, true)]));
    let batch = RecordBatch::try_new(
        schema.clone(),
        vec![Arc::new(StringArray::from(vec!["1", "x"]))],
    )
    .unwrap();
    let mut w = ArrowWriter::try_new(std::fs::File::create(path).unwrap(), schema, None).unwrap();
    w.write(&batch).unwrap();
    w.close().unwrap();
}

fn run<F, Fut>(body: F)
where
    F: FnOnce() -> Fut + Send + 'static,
    Fut: Future<Output = ()>,
{
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(body())
        })
        .unwrap()
        .join()
        .unwrap();
}

#[test]
fn nsql_expr_003_try_cast_still_fails_on_storage_errors() {
    run(|| async {
        let d = dir();
        let file = d.join("t.parquet");
        write(&file);
        let mut s = LakeSpaceSession::new();
        s.context()
            .register_parquet("t", d.to_str().unwrap(), ParquetReadOptions::default())
            .await
            .unwrap();
        // A conversion failure is NULL.
        let ok = s.execute("select try_cast(s as int) from t").await.unwrap();
        assert_eq!(ok.iter().map(|b| b.num_rows()).sum::<usize>(), 2);
        // The table's file is gone: a storage error, not NULLs.
        std::fs::remove_file(&file).unwrap();
        let e = s
            .execute("select try_cast(s as int) from t")
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::StorageUnavailable, "{e}");
        // The message names no path.
        assert!(!e.to_string().contains("parquet"), "{e}");
        std::fs::remove_dir_all(&d).ok();
    });
}
