use std::sync::Arc;

use super::row_change::error_code;
use super::transactions::client;
use super::*;
use arrow::array::{ArrayRef, Int32Array, Int64Array, MapArray, StructArray};
use arrow::buffer::OffsetBuffer;
use datafusion::parquet::file::properties::WriterProperties;
use iceberg::spec::{DataFileFormat, NestedField, Schema as IcebergSchema, StructType, Type};
use iceberg::transaction::{ApplyTransactionAction, Transaction};
use iceberg::writer::base_writer::data_file_writer::DataFileWriterBuilder;
use iceberg::writer::file_writer::ParquetWriterBuilder;
use iceberg::writer::file_writer::location_generator::{
    DefaultFileNameGenerator, DefaultLocationGenerator,
};
use iceberg::writer::file_writer::rolling_writer::RollingFileWriterBuilder;
use iceberg::writer::{IcebergWriter, IcebergWriterBuilder};
use iceberg::{Catalog, NamespaceIdent, TableIdent, TableRequirement, TableUpdate};
use lakespace_iceberg::StorageProfiles;
use lakespace_iceberg_write::files;
use lakespace_iceberg_write::intent::IntentStore;
use lakespace_iceberg_write::rest::{CommitPort, RestCommitPort};
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_sql::ErrorCode;
use lakespace_testkit::catalog_stack::{CatalogStack, PLANNER, WRITER};
use lakespace_testkit::write_support::WRITE_NS;
use serde_json::json;

const NS: &str = "2026-01-02 03:04:05.123456789";
const ID: &str = "0190a4f3-1b2c-7d4e-8f90-123456789abc";

/// The Iceberg type of each column of `table`, in order.
async fn column_types(catalog: &impl Catalog, table: &TableIdent) -> Vec<String> {
    let t = catalog.load_table(table).await.unwrap();
    t.metadata()
        .current_schema()
        .as_struct()
        .fields()
        .iter()
        .map(|f| f.field_type.to_string())
        .collect()
}

/// The LakeSpace code of a statement that fails.
async fn refused(c: &mut FlightSqlServiceClient<Channel>, sql: &str) -> (ErrorCode, String) {
    match c.execute(sql.to_string(), None).await {
        Err(arrow_flight::error::FlightError::Tonic(status)) => {
            (error_code(&status), status.message().to_string())
        }
        other => panic!("{sql}: expected a LakeSpace error, got {other:?}"),
    }
}

/// Rows of `table` written by another engine: `(id, map)` with the given
/// keys, all valued 1, straight to the catalog, without LakeSpace's checks.
async fn foreign_maps(
    c: &Coordinator,
    catalog: &impl Catalog,
    ident: &TableIdent,
    rows: &[(i64, &[&str])],
) {
    let table = c.load(ident).await.unwrap();
    let schema = table.metadata().current_schema().clone();
    let target = files::arrow_schema(&schema).unwrap();
    let DataType::Map(entries, sorted) = target.field(1).data_type().clone() else {
        panic!("column m is not a map")
    };
    let DataType::Struct(kv) = entries.data_type().clone() else {
        panic!("map entries are not a struct")
    };
    let keys: Vec<&str> = rows.iter().flat_map(|(_, k)| k.iter().copied()).collect();
    let values: ArrayRef = Arc::new(Int32Array::from(vec![1; keys.len()]));
    let keys: ArrayRef = Arc::new(StringArray::from(keys));
    let offsets = OffsetBuffer::from_lengths(rows.iter().map(|(_, k)| k.len()));
    let map = MapArray::try_new(
        entries,
        offsets,
        StructArray::try_new(kv, vec![keys, values], None).unwrap(),
        None,
        sorted,
    )
    .unwrap();
    let ids: ArrayRef = Arc::new(Int64Array::from(
        rows.iter().map(|(id, _)| *id).collect::<Vec<_>>(),
    ));
    let batch = RecordBatch::try_new(target, vec![ids, Arc::new(map)]).unwrap();
    let dir = format!(
        "{}/data/ext-{}",
        table.metadata().location().trim_end_matches('/'),
        uuid::Uuid::now_v7().simple()
    );
    let io = c.file_io(&ident.to_string(), &dir).await.unwrap();
    let rolling = RollingFileWriterBuilder::new(
        ParquetWriterBuilder::new(WriterProperties::builder().build(), schema),
        128 << 20,
        io,
        DefaultLocationGenerator::with_data_location(dir),
        DefaultFileNameGenerator::new("ext".into(), None, DataFileFormat::Parquet),
    );
    let mut w = DataFileWriterBuilder::new(rolling)
        .build(None)
        .await
        .unwrap();
    w.write(batch).await.unwrap();
    let written = w.close().await.unwrap();
    let tx = Transaction::new(&table);
    let tx = tx.fast_append().add_data_files(written).apply(tx).unwrap();
    tx.commit(catalog).await.unwrap();
}

/// Renames the nested field `parent.from` to `to` as another engine does:
/// a new schema with the same field IDs.
async fn rename_nested(
    port: &RestCommitPort,
    c: &Coordinator,
    ident: &TableIdent,
    parent: &str,
    from: &str,
    to: &str,
) {
    let table = c.load(ident).await.unwrap();
    let md = table.metadata();
    let current = md.current_schema();
    let fields = current
        .as_struct()
        .fields()
        .iter()
        .map(|f| {
            if f.name != parent {
                return f.clone();
            }
            let Type::Struct(inner) = f.field_type.as_ref() else {
                panic!("{parent} is not a struct")
            };
            let renamed = inner
                .fields()
                .iter()
                .map(|n| {
                    let mut n = n.as_ref().clone();
                    if n.name == from {
                        n.name = to.into();
                    }
                    Arc::new(n)
                })
                .collect::<Vec<_>>();
            let mut f = f.as_ref().clone();
            f.field_type = Box::new(Type::Struct(StructType::new(renamed)));
            Arc::new(f)
        })
        .collect::<Vec<Arc<NestedField>>>();
    let schema = IcebergSchema::builder()
        .with_schema_id(md.schemas_iter().map(|s| s.schema_id()).max().unwrap_or(0) + 1)
        .with_fields(fields)
        .build()
        .unwrap();
    port.commit(
        ident,
        vec![TableRequirement::CurrentSchemaIdMatch {
            current_schema_id: md.current_schema_id(),
        }],
        vec![
            TableUpdate::AddSchema { schema },
            TableUpdate::SetCurrentSchema { schema_id: -1 },
        ],
    )
    .await
    .unwrap();
}

// NSQL-TYPE-001: the scalar columns and a nested SMALLINT list, through
// CREATE, INSERT, an Iceberg scan and Flight IPC. The same stack test
// exercises UUID, nanosecond timestamps, STRUCT, MAP and VARIANT below.
async fn scalar_round_trip(alice: &mut FlightSqlServiceClient<Channel>, table: &str) {
    let columns = [
        ("BOOLEAN", "TRUE"),
        ("SMALLINT", "-32768"),
        ("INT", "2147483647"),
        ("BIGINT", "9007199254740993"),
        ("DECIMAL(24,6)", "'12345678901234567.123456'"),
        ("REAL", "0.125"),
        ("DOUBLE", "-123456.125"),
        ("VARCHAR", "'café'"),
        ("VARCHAR(3)", "'éèê'"),
        ("BINARY", "'bytes'"),
        ("DATE", "'2024-02-29'"),
        ("TIME", "'19:23:45.123456'"),
        ("TIMESTAMP", "'2024-02-29 19:23:45.123456'"),
        ("TIMESTAMPTZ", "'2024-02-29 19:23:45.123456 +00:00'"),
    ];
    let definitions = columns
        .iter()
        .enumerate()
        .map(|(i, (ty, _))| format!("c{i} {ty}"))
        .chain(["items ARRAY(SMALLINT)".to_owned()])
        .collect::<Vec<_>>()
        .join(", ");
    let source = columns
        .iter()
        .map(|(ty, value)| format!("CAST({value} AS {ty})"))
        .chain(["ARRAY_CONSTRUCT(CAST(17 AS SMALLINT), CAST(NULL AS SMALLINT))".to_owned()])
        .collect::<Vec<_>>()
        .join(", ");
    query(alice, &format!("CREATE TABLE {table} ({definitions})"))
        .await
        .unwrap();
    let expected = query(alice, &format!("SELECT {source}")).await.unwrap();
    query(alice, &format!("INSERT INTO {table} SELECT {source}"))
        .await
        .unwrap();
    let info = alice
        .execute(format!("SELECT * FROM {table}"), None)
        .await
        .unwrap();
    let batches: Vec<RecordBatch> = alice
        .do_get(info.endpoint[0].ticket.clone().unwrap())
        .await
        .unwrap()
        .try_collect()
        .await
        .unwrap();
    assert_eq!(rows(&batches), expected);
    let schema = batches[0].schema();
    let types = schema
        .fields()
        .iter()
        .map(|f| lakespace_sql::plan::types::type_name(f))
        .collect::<Vec<_>>();
    assert_eq!(
        types,
        columns
            .iter()
            .map(|(ty, _)| *ty)
            .chain(["ARRAY(SMALLINT)"])
            .collect::<Vec<_>>()
    );
    assert_eq!(schema.field(1).data_type(), &DataType::Int16);
}

/// Types on Iceberg v3 tables through Flight SQL:
///
/// - NSQL-TYPE-006: `TIMESTAMP(9)` and `TIMESTAMPTZ(9)` are stored as
///   `timestamp_ns` and `timestamptz_ns` and keep every nanosecond;
/// - NSQL-TYPE-013: `UUID` is stored as `uuid`, reads back as the same
///   value and reaches the client as Arrow `arrow.uuid`;
/// - NSQL-TYPE-014: after another engine renames a nested struct field, the
///   rows written before and after read under the new name by field ID;
/// - NSQL-TYPE-010: a `MAP` with a duplicate key, written by another
///   engine, is readable but refused when a statement writes it, and
///   nothing is committed. No Arrow map holds a `NULL` key, so a `NULL` key
///   never reaches a write.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn types_keep_their_values_and_writes_refuse_what_the_type_refuses() {
    let stack = CatalogStack::load();
    let read = stack.catalog_config(PLANNER);
    let write = stack.catalog_config(WRITER);
    let catalog = lakespace_iceberg::catalog::connect(&write).await.unwrap();
    let ns = NamespaceIdent::new(WRITE_NS.into());
    if !catalog.namespace_exists(&ns).await.unwrap() {
        catalog
            .create_namespace(&ns, Default::default())
            .await
            .unwrap();
    }
    let port = RestCommitPort::connect(&write).await.unwrap();
    let c = Coordinator {
        port: Arc::new(RestCommitPort::connect(&write).await.unwrap()),
        store: IntentStore::postgres(&stack.engine_db_config())
            .await
            .unwrap(),
        profiles: StorageProfiles::new()
            .with_profile("lake_write", stack.vended_profile(WRITER, None)),
        profile: "lake_write".into(),
    };
    let suffix = uuid::Uuid::now_v7().simple();
    let db = format!("types_{suffix}");
    let schema = format!("{db}.{WRITE_NS}");
    let [times, nested, maps, copy, variants, scalars] =
        ["times", "nested", "maps", "copy", "variants", "scalars"].map(|t| format!("{t}_{suffix}"));
    let full = |t: &str| format!("{schema}.{t}");
    let ident = |t: &str| TableIdent::new(ns.clone(), t.to_string());
    let tables: Vec<String> = [&times, &nested, &maps, &copy, &variants, &scalars]
        .map(|t| full(t))
        .to_vec();
    let dir = dir();
    let settings = json!({
        "listen":"127.0.0.1:0",
        "coordinator":{"db":stack.engine_db_config(),"name":format!("ty_{suffix}"),"heartbeat_secs":1},
        "databases":[{"name":db,"iceberg":{"uri":read.uri,"warehouse":read.warehouse,"credential":read.credential,"scope":read.scope,"lake_root":stack.lake_root(),"storage":{"s3.region":"us-east-1","s3.path-style-access":"true"},"ddl_credential":write.credential,"engine_db":stack.engine_db_config()}}],
        "users":[{"name":"alice","salt":"0a0b","password_sha256":password_hash("0a0b","pw"),"default_role":"builder","roles":["builder"]}],
        "roles":[{"name":"builder",
            "grants":tables.iter().map(|t| json!({"table":t})).collect::<Vec<_>>(),
            "privileges":std::iter::once(json!({"privilege":"create","on":schema}))
                .chain(tables.iter().map(|t| json!({"privilege":"ownership","on":t})))
                .collect::<Vec<_>>()}]
    });
    let path = dir.join("gateway.json");
    std::fs::write(&path, settings.to_string()).unwrap();
    let (_gateway, address) = start(&path);
    let mut alice = client(&address).await;
    alice.handshake("alice", "pw").await.unwrap();

    scalar_round_trip(&mut alice, &full(&scalars)).await;

    // NSQL-TYPE-006 and NSQL-TYPE-013.
    let t = full(&times);
    query(
        &mut alice,
        &format!("CREATE TABLE {t} (ts TIMESTAMP(9), tz TIMESTAMPTZ(9), u UUID)"),
    )
    .await
    .unwrap();
    assert_eq!(
        column_types(catalog.as_ref(), &ident(&times)).await,
        ["timestamp_ns", "timestamptz_ns", "uuid"]
    );
    query(
        &mut alice,
        &format!(
            "INSERT INTO {t} VALUES (CAST('{NS}' AS TIMESTAMP(9)), \
             CAST('{NS} +00:00' AS TIMESTAMPTZ(9)), CAST('{ID}' AS UUID))"
        ),
    )
    .await
    .unwrap();
    let count = |filter: String| format!("SELECT count(*) FROM {t} WHERE {filter}");
    assert_eq!(
        query(
            &mut alice,
            &count(format!(
                "ts = CAST('{NS}' AS TIMESTAMP(9)) AND tz = CAST('{NS} +00:00' AS TIMESTAMPTZ(9)) \
                 AND u = CAST('{ID}' AS UUID)"
            ))
        )
        .await
        .unwrap(),
        ["1"]
    );
    // The nanoseconds are stored, not rounded to microseconds.
    assert_eq!(
        query(
            &mut alice,
            &count("ts = CAST('2026-01-02 03:04:05.123457' AS TIMESTAMP(9))".into())
        )
        .await
        .unwrap(),
        ["0"]
    );
    assert_eq!(
        query(&mut alice, &format!("SELECT CAST(u AS VARCHAR) FROM {t}"))
            .await
            .unwrap(),
        [ID]
    );
    let info = alice
        .execute(format!("SELECT u FROM {t}"), None)
        .await
        .unwrap();
    let returned = info.try_decode_schema().unwrap();
    let u = returned.field(0);
    assert_eq!(u.data_type(), &DataType::FixedSizeBinary(16));
    assert_eq!(
        u.metadata().get("ARROW:extension:name").map(String::as_str),
        Some("arrow.uuid")
    );

    // NSQL-TYPE-014.
    let n = full(&nested);
    query(
        &mut alice,
        &format!("CREATE TABLE {n} (id BIGINT NOT NULL, s STRUCT(a INT, b VARCHAR))"),
    )
    .await
    .unwrap();
    query(
        &mut alice,
        &format!("INSERT INTO {n} SELECT 1, STRUCT_CONSTRUCT(a => 10, b => 'x')"),
    )
    .await
    .unwrap();
    rename_nested(&port, &c, &ident(&nested), "s", "b", "note").await;
    query(
        &mut alice,
        &format!("INSERT INTO {n} SELECT 2, STRUCT_CONSTRUCT(a => 20, note => 'y')"),
    )
    .await
    .unwrap();
    assert_eq!(
        query(
            &mut alice,
            &format!("SELECT id, t.s.a, t.s.note FROM {n} t ORDER BY id")
        )
        .await
        .unwrap(),
        ["1|10|x", "2|20|y"]
    );

    // NSQL-TYPE-010.
    let (m, m2) = (full(&maps), full(&copy));
    for table in [&m, &m2] {
        query(
            &mut alice,
            &format!("CREATE TABLE {table} (id BIGINT NOT NULL, m MAP(VARCHAR, INT))"),
        )
        .await
        .unwrap();
    }
    foreign_maps(
        &c,
        catalog.as_ref(),
        &ident(&maps),
        &[(1, &["a", "b"]), (2, &["k", "k"])],
    )
    .await;
    assert_eq!(
        query(&mut alice, &format!("SELECT count(*) FROM {m}"))
            .await
            .unwrap(),
        ["2"]
    );
    query(
        &mut alice,
        &format!("INSERT INTO {m2} SELECT * FROM {m} WHERE id = 1"),
    )
    .await
    .unwrap();
    let info = alice
        .execute(format!("SELECT m FROM {m2}"), None)
        .await
        .unwrap();
    let batches: Vec<RecordBatch> = alice
        .do_get(info.endpoint[0].ticket.clone().unwrap())
        .await
        .unwrap()
        .try_collect()
        .await
        .unwrap();
    let map = batches[0]
        .column(0)
        .as_any()
        .downcast_ref::<MapArray>()
        .unwrap();
    let options = FormatOptions::default();
    let keys = ArrayFormatter::try_new(map.keys().as_ref(), &options).unwrap();
    assert_eq!(
        [keys.value(0).to_string(), keys.value(1).to_string()],
        ["a", "b"]
    );
    assert_eq!(
        map.values()
            .as_any()
            .downcast_ref::<Int32Array>()
            .unwrap()
            .values()
            .as_ref(),
        &[1, 1]
    );
    let (code, message) = refused(&mut alice, &format!("INSERT INTO {m2} SELECT * FROM {m}")).await;
    assert_eq!(code, ErrorCode::ConstraintViolation, "{message}");
    assert!(
        message.contains("column m: a MAP has a duplicate key"),
        "{message}"
    );
    assert_eq!(
        query(&mut alice, &format!("SELECT id FROM {m2}"))
            .await
            .unwrap(),
        ["1"]
    );

    // NSQL-TYPE-009: VARIANT is stored as Iceberg v3 `variant`; a JSON null
    // stays a variant null and SQL NULL stays NULL.
    let v = full(&variants);
    query(
        &mut alice,
        &format!("CREATE TABLE {v} (id BIGINT NOT NULL, v VARIANT)"),
    )
    .await
    .unwrap();
    assert_eq!(
        column_types(catalog.as_ref(), &ident(&variants)).await,
        ["long", "variant"]
    );
    for values in [
        r#"(1, PARSE_JSON('{"a":[1,true,null],"b":{"c":"x"}}')), (2, PARSE_JSON('null'))"#,
        "(3, NULL)",
        "(4, 'text')",
    ] {
        query(&mut alice, &format!("INSERT INTO {v} VALUES {values}"))
            .await
            .unwrap();
    }
    assert_eq!(
        query(
            &mut alice,
            &format!("SELECT id, TO_JSON(v), v IS NULL FROM {v} ORDER BY id")
        )
        .await
        .unwrap(),
        [
            r#"1|{"a":[1,true,null],"b":{"c":"x"}}|false"#,
            "2|null|false",
            "3|NULL|true",
            r#"4|"text"|false"#,
        ]
    );
    assert_eq!(
        query(
            &mut alice,
            &format!("SELECT CAST(v:a[0] AS INT), CAST(v:b.c AS VARCHAR) FROM {v} WHERE id = 1")
        )
        .await
        .unwrap(),
        ["1|x"]
    );
    // A variant read from the table writes back unchanged.
    query(
        &mut alice,
        &format!("INSERT INTO {v} SELECT id + 10, v FROM {v} WHERE id <= 2"),
    )
    .await
    .unwrap();
    assert_eq!(
        query(
            &mut alice,
            &format!("SELECT id, TO_JSON(v) FROM {v} WHERE id > 10 ORDER BY id")
        )
        .await
        .unwrap(),
        [r#"11|{"a":[1,true,null],"b":{"c":"x"}}"#, "12|null"]
    );
    std::fs::remove_dir_all(&dir).ok();
}

/// The declared types of `table`, from its table property.
async fn declared(catalog: &impl Catalog, table: &TableIdent) -> Option<String> {
    let t = catalog.load_table(table).await.unwrap();
    t.metadata()
        .properties()
        .get(lakespace_iceberg_write::values::DECLARED_TYPES)
        .cloned()
}

/// Declared types narrower than their Iceberg type, through Flight SQL:
///
/// - NSQL-TYPE-003: a `SMALLINT` column is stored as Iceberg `int`, and a
///   write of a value outside -32768..32767 fails with
///   `LAKESPACE_NUMERIC_OUT_OF_RANGE`;
/// - NSQL-TYPE-011: a `VARCHAR(n)` column is stored as `string`, and a
///   write of a value longer than `n` characters fails with
///   `LAKESPACE_VALUE_TOO_LONG`.
///
/// Inserts and updates are refused whole. The declared type follows the
/// column by field ID through a rename, `ADD COLUMN` declares one in the
/// same commit, and `SET DATA TYPE INT` widens the column.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn declared_types_refuse_values_beyond_them() {
    let stack = CatalogStack::load();
    let read = stack.catalog_config(PLANNER);
    let write = stack.catalog_config(WRITER);
    let catalog = lakespace_iceberg::catalog::connect(&write).await.unwrap();
    let ns = NamespaceIdent::new(WRITE_NS.into());
    if !catalog.namespace_exists(&ns).await.unwrap() {
        catalog
            .create_namespace(&ns, Default::default())
            .await
            .unwrap();
    }
    let suffix = uuid::Uuid::now_v7().simple();
    let db = format!("declared_{suffix}");
    let schema = format!("{db}.{WRITE_NS}");
    let name = format!("narrow_{suffix}");
    let t = format!("{schema}.{name}");
    let ident = TableIdent::new(ns.clone(), name.clone());
    let dir = dir();
    let settings = json!({
        "listen":"127.0.0.1:0",
        "coordinator":{"db":stack.engine_db_config(),"name":format!("dt_{suffix}"),"heartbeat_secs":1},
        "databases":[{"name":db,"iceberg":{"uri":read.uri,"warehouse":read.warehouse,"credential":read.credential,"scope":read.scope,"lake_root":stack.lake_root(),"storage":{"s3.region":"us-east-1","s3.path-style-access":"true"},"ddl_credential":write.credential,"engine_db":stack.engine_db_config()}}],
        "users":[{"name":"alice","salt":"0a0b","password_sha256":password_hash("0a0b","pw"),"default_role":"builder","roles":["builder"]}],
        "roles":[{"name":"builder",
            "grants":[{"table":t}],
            "privileges":[{"privilege":"create","on":schema},{"privilege":"ownership","on":t}]}]
    });
    let path = dir.join("gateway.json");
    std::fs::write(&path, settings.to_string()).unwrap();
    let (_gateway, address) = start(&path);
    let mut alice = client(&address).await;
    alice.handshake("alice", "pw").await.unwrap();

    query(
        &mut alice,
        &format!("CREATE TABLE {t} (id BIGINT NOT NULL, n SMALLINT, s VARCHAR(3))"),
    )
    .await
    .unwrap();
    assert_eq!(
        column_types(catalog.as_ref(), &ident).await,
        ["long", "int", "string"]
    );
    assert_eq!(
        declared(catalog.as_ref(), &ident).await.as_deref(),
        Some(r#"{"2":"SMALLINT","3":"VARCHAR(3)"}"#)
    );
    assert_eq!(
        query(&mut alice, &format!("DESCRIBE TABLE {t}"))
            .await
            .unwrap(),
        [
            "id|BIGINT|false|NULL",
            "n|SMALLINT|true|NULL",
            "s|VARCHAR(3)|true|NULL"
        ]
    );
    // The limits fit; `s` counts characters, not bytes.
    query(
        &mut alice,
        &format!("INSERT INTO {t} VALUES (1, -32768, 'éèê'), (2, 32767, NULL), (3, NULL, 'abc')"),
    )
    .await
    .unwrap();
    let all = format!("SELECT id, n, s FROM {t} ORDER BY id");
    let before = ["1|-32768|éèê", "2|32767|NULL", "3|NULL|abc"];
    assert_eq!(query(&mut alice, &all).await.unwrap(), before);
    for (sql, code, rule) in [
        (
            format!("INSERT INTO {t} VALUES (4, 1, 'ok'), (5, 32768, 'ok')"),
            ErrorCode::NumericOutOfRange,
            "column n: a value is out of range for SMALLINT",
        ),
        (
            format!("INSERT INTO {t} VALUES (4, -32769, NULL)"),
            ErrorCode::NumericOutOfRange,
            "column n: a value is out of range for SMALLINT",
        ),
        (
            format!("INSERT INTO {t} VALUES (4, 1, 'abcd')"),
            ErrorCode::ValueTooLong,
            "column s: a value is longer than VARCHAR(3)",
        ),
        (
            format!("UPDATE {t} SET n = n + 1 WHERE id = 2"),
            ErrorCode::NumericOutOfRange,
            "column n: a value is out of range for SMALLINT",
        ),
        (
            format!("UPDATE {t} SET s = s || 'd' WHERE id = 3"),
            ErrorCode::ValueTooLong,
            "column s: a value is longer than VARCHAR(3)",
        ),
    ] {
        let (got, message) = refused(&mut alice, &sql).await;
        assert_eq!(got, code, "{sql}: {message}");
        assert!(message.contains(rule), "{sql}: {message}");
        // The value is never quoted.
        assert!(
            !message.contains("32768") && !message.contains("abcd"),
            "{message}"
        );
    }
    assert_eq!(query(&mut alice, &all).await.unwrap(), before);

    query(&mut alice, "BEGIN").await.unwrap();
    query(
        &mut alice,
        &format!("UPDATE {t} SET n = n + 1 WHERE id = 1"),
    )
    .await
    .unwrap();
    assert_eq!(
        query(&mut alice, &format!("SELECT n FROM {t} WHERE id = 1"))
            .await
            .unwrap(),
        ["-32767"]
    );
    let (code, _) = refused(
        &mut alice,
        &format!("UPDATE {t} SET n = n + 1 WHERE id = 2"),
    )
    .await;
    assert_eq!(code, ErrorCode::NumericOutOfRange);
    query(&mut alice, "ROLLBACK").await.unwrap();
    assert_eq!(query(&mut alice, &all).await.unwrap(), before);

    // The declaration follows the field ID through a rename.
    query(
        &mut alice,
        &format!("ALTER TABLE {t} RENAME COLUMN s TO label"),
    )
    .await
    .unwrap();
    let (code, _) = refused(
        &mut alice,
        &format!("INSERT INTO {t} VALUES (4, 1, 'long')"),
    )
    .await;
    assert_eq!(code, ErrorCode::ValueTooLong);
    // ADD COLUMN declares in the same commit as the new field.
    query(
        &mut alice,
        &format!("ALTER TABLE {t} ADD COLUMN code VARCHAR(2)"),
    )
    .await
    .unwrap();
    assert_eq!(
        declared(catalog.as_ref(), &ident).await.as_deref(),
        Some(r#"{"2":"SMALLINT","3":"VARCHAR(3)","4":"VARCHAR(2)"}"#)
    );
    let (code, message) = refused(
        &mut alice,
        &format!("INSERT INTO {t} VALUES (4, 1, 'a', 'xyz')"),
    )
    .await;
    assert_eq!(code, ErrorCode::ValueTooLong, "{message}");
    assert!(message.contains("column code"), "{message}");
    query(
        &mut alice,
        &format!("ALTER TABLE {t} ALTER COLUMN n SET DATA TYPE SMALLINT"),
    )
    .await
    .unwrap();
    assert_eq!(
        declared(catalog.as_ref(), &ident).await.as_deref(),
        Some(r#"{"2":"SMALLINT","3":"VARCHAR(3)","4":"VARCHAR(2)"}"#)
    );
    // SET DATA TYPE INT widens n: its declaration goes, the field stays.
    query(
        &mut alice,
        &format!("ALTER TABLE {t} ALTER COLUMN n SET DATA TYPE INT"),
    )
    .await
    .unwrap();
    assert_eq!(
        declared(catalog.as_ref(), &ident).await.as_deref(),
        Some(r#"{"3":"VARCHAR(3)","4":"VARCHAR(2)"}"#)
    );
    query(
        &mut alice,
        &format!("INSERT INTO {t} VALUES (4, 40000, 'a', 'xy')"),
    )
    .await
    .unwrap();
    assert_eq!(
        query(&mut alice, &format!("SELECT n FROM {t} WHERE id = 4"))
            .await
            .unwrap(),
        ["40000"]
    );
    std::fs::remove_dir_all(&dir).ok();
}
