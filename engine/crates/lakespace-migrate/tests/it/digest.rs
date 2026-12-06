use std::sync::Arc;

use datafusion::arrow::array::{
    ArrayRef, Int32Array, Int64Array, StringArray, TimestampMicrosecondArray,
    TimestampNanosecondArray,
};
use datafusion::arrow::datatypes::{DataType, TimeUnit};
use lakespace_migrate::digest::{ColumnError, Digester, TableDigest, exact_cast};
use lakespace_sql::plan::ddl::NewColumn;
use lakespace_sql::types::LakeSpaceType;

fn column(name: &str, t: LakeSpaceType, nullable: bool) -> NewColumn {
    NewColumn {
        name: name.into(),
        data_type: t,
        nullable,
        comment: None,
        default: None,
    }
}

fn columns() -> Vec<NewColumn> {
    vec![
        column("id", LakeSpaceType::BigInt, false),
        column("name", LakeSpaceType::Varchar(None), true),
    ]
}

/// Digests `batches` of (id, name) rows.
fn digest(batches: &[Vec<(i64, Option<&str>)>]) -> TableDigest {
    let mut d = Digester::new(&columns()).unwrap();
    for rows in batches {
        let ids: ArrayRef = Arc::new(Int64Array::from_iter_values(rows.iter().map(|r| r.0)));
        let names: ArrayRef = Arc::new(StringArray::from_iter(rows.iter().map(|r| r.1)));
        let conformed = vec![d.conform(0, &ids).unwrap(), d.conform(1, &names).unwrap()];
        d.update(&conformed).unwrap();
    }
    d.finish()
}

#[test]
fn the_digest_ignores_order_and_batching_and_counts_duplicates() {
    let a = digest(&[vec![(1, Some("x")), (2, None), (3, Some("z"))]]);
    let b = digest(&[vec![(3, Some("z"))], vec![(1, Some("x")), (2, None)]]);
    assert_eq!(a, b);
    assert_eq!(a.rows, 3);

    // The same distinct rows with another multiplicity differ: a sum, not
    // an XOR, of row hashes.
    let twice_x = digest(&[vec![(1, Some("x")), (1, Some("x")), (2, None)]]);
    let twice_null = digest(&[vec![(1, Some("x")), (2, None), (2, None)]]);
    assert_ne!(twice_x.content, twice_null.content);

    // A NULL is not an empty string, and a changed value shows in its column
    // only.
    let empty = digest(&[vec![(1, Some("x")), (2, Some("")), (3, Some("z"))]]);
    assert_ne!(a.content, empty.content);
    assert_eq!(a.columns[0], empty.columns[0]);
    assert_ne!(a.columns[1], empty.columns[1]);

    // Values moved between rows keep each column's digest, not the rows'.
    let swapped = digest(&[vec![(1, Some("z")), (2, None), (3, Some("x"))]]);
    assert_ne!(a.content, swapped.content);
    assert_eq!(a.columns, swapped.columns);
}

#[test]
fn conversions_must_be_exact_and_of_the_same_kind() {
    let wide: ArrayRef = Arc::new(Int64Array::from(vec![1, i64::from(i32::MAX) + 1]));
    assert_eq!(
        exact_cast(&wide, &DataType::Int32).unwrap_err(),
        ColumnError::Inexact
    );
    let fits: ArrayRef = Arc::new(Int64Array::from(vec![1, -5]));
    let narrowed = exact_cast(&fits, &DataType::Int32).unwrap();
    assert_eq!(
        narrowed.as_ref(),
        &Int32Array::from(vec![1, -5]) as &dyn datafusion::arrow::array::Array
    );

    let micros = DataType::Timestamp(TimeUnit::Microsecond, None);
    let whole: ArrayRef = Arc::new(TimestampNanosecondArray::from(vec![1_000, 2_000_000]));
    let got = exact_cast(&whole, &micros).unwrap();
    assert_eq!(
        got.as_ref(),
        &TimestampMicrosecondArray::from(vec![1, 2_000]) as &dyn datafusion::arrow::array::Array
    );
    let fraction: ArrayRef = Arc::new(TimestampNanosecondArray::from(vec![1_500]));
    assert_eq!(
        exact_cast(&fraction, &micros).unwrap_err(),
        ColumnError::Inexact
    );
    let zoned: ArrayRef = Arc::new(TimestampMicrosecondArray::from(vec![1]).with_timezone("UTC"));
    assert!(matches!(
        exact_cast(&zoned, &micros),
        Err(ColumnError::Incompatible { .. })
    ));

    // Text never becomes a number, even when it would parse.
    let text: ArrayRef = Arc::new(StringArray::from(vec!["12"]));
    assert!(matches!(
        exact_cast(&text, &DataType::Int64),
        Err(ColumnError::Incompatible { .. })
    ));
    assert!(exact_cast(&text, &DataType::Utf8View).is_ok());
}

#[test]
fn a_null_in_a_not_null_column_is_refused() {
    let d = Digester::new(&columns()).unwrap();
    let ids: ArrayRef = Arc::new(Int64Array::from(vec![Some(1), None]));
    assert_eq!(d.conform(0, &ids).unwrap_err(), ColumnError::NullInNotNull);
    let names: ArrayRef = Arc::new(StringArray::from(vec![Some("a"), None]));
    assert!(d.conform(1, &names).is_ok());
}

#[test]
fn nested_values_convert_whatever_their_field_names() {
    use datafusion::arrow::array::{Int64Builder, MapBuilder, MapFieldNames, StringBuilder};

    // Iceberg names map entries `key_value`; LakeSpace's runtime type `entries`.
    let names = MapFieldNames {
        entry: "key_value".into(),
        key: "key".into(),
        value: "value".into(),
    };
    let mut b = MapBuilder::new(Some(names), StringBuilder::new(), Int64Builder::new());
    b.keys().append_value("a");
    b.values().append_value(1);
    b.append(true).unwrap();
    b.append(false).unwrap();
    let map: ArrayRef = Arc::new(b.finish());
    let lakespace = lakespace_sql::plan::types::arrow_field(
        "m",
        &LakeSpaceType::Map(
            Box::new(LakeSpaceType::Varchar(None)),
            Box::new(LakeSpaceType::BigInt),
        ),
    );
    let got = exact_cast(&map, lakespace.data_type()).unwrap();
    assert_eq!(got.data_type(), lakespace.data_type());
    assert_eq!(got.null_count(), 1);
}

#[test]
fn json_converts_exactly_or_is_refused() {
    use lakespace_migrate::digest::json_exact;
    for exact in [
        r#"{"a":1,"b":[true,null,"x"],"c":{"d":-2.5}}"#,
        "1.10",
        "0.1",
        "-0",
        "9223372036854775807",
        "1e300",
        r#""a string with \" and \\ and , : { }""#,
        r#"{"a":{"k":1},"b":{"k":2}}"#,
        "[]",
        "null",
    ] {
        assert!(json_exact(exact), "{exact}");
    }
    for inexact in [
        // More digits than a double keeps.
        r#"{"n":3.141592653589793238}"#,
        // An integer beyond 64 bits.
        "[12345678901234567890123]",
        "18446744073709551616",
        // A repeated key, also when written with an escape.
        r#"{"a":1,"a":2}"#,
        r#"{"a":1,"a":2}"#,
        // Not JSON.
        "{",
        "nope",
    ] {
        assert!(!json_exact(inexact), "{inexact}");
    }
}

/// A `VARIANT` column reads JSON text, nested in an array too; SQL `NULL`
/// stays `NULL`, and a document that does not convert exactly is refused.
#[test]
fn json_text_becomes_a_variant() {
    use datafusion::arrow::array::{Array, ListArray};
    use datafusion::arrow::datatypes::Int32Type;

    let cols = vec![
        column("doc", LakeSpaceType::Variant, true),
        column(
            "docs",
            LakeSpaceType::Array(Box::new(LakeSpaceType::Variant)),
            true,
        ),
    ];
    let d = Digester::new(&cols).unwrap();
    let text: ArrayRef = Arc::new(StringArray::from(vec![
        Some(r#"{"a":1}"#),
        None,
        Some("null"),
    ]));
    let v = d.conform(0, &text).unwrap();
    assert_eq!(
        v.data_type(),
        lakespace_sql::plan::types::arrow_field("doc", &LakeSpaceType::Variant).data_type()
    );
    // SQL NULL is null; a JSON null is a value.
    assert_eq!((v.is_null(1), v.is_null(2)), (true, false));

    let docs: ArrayRef = Arc::new(ListArray::from_iter_primitive::<Int32Type, _, _>(vec![
        Some(vec![Some(1)]),
    ]));
    // Not text inside: another kind of type.
    assert!(matches!(
        d.conform(1, &docs),
        Err(ColumnError::Incompatible { .. })
    ));
    let values: ArrayRef = Arc::new(StringArray::from(vec!["1", r#"{"b":[2]}"#]));
    let list: ArrayRef = Arc::new(ListArray::new(
        Arc::new(datafusion::arrow::datatypes::Field::new(
            "item",
            DataType::Utf8,
            true,
        )),
        datafusion::arrow::buffer::OffsetBuffer::from_lengths([2]),
        values,
        None,
    ));
    let docs = d.conform(1, &list).unwrap();
    assert_eq!(
        docs.data_type(),
        lakespace_sql::plan::types::arrow_field("docs", &cols[1].data_type).data_type()
    );

    let lossy: ArrayRef = Arc::new(StringArray::from(vec![r#"{"n":0.1000000000000000055511}"#]));
    assert!(matches!(d.conform(0, &lossy), Err(ColumnError::Inexact)));
}
