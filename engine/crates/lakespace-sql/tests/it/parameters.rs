//! Statement parameters: `?` and `$n` values, `IDENTIFIER(:name)` names.

use std::sync::Arc;

use arrow::array::{Int32Array, RecordBatch, StringArray};
use arrow::datatypes::{DataType, Field, Schema};
use arrow::util::display::{ArrayFormatter, FormatOptions};
use datafusion::catalog::SchemaProvider;
use datafusion::catalog::{CatalogProvider, MemoryCatalogProvider, MemorySchemaProvider};
use datafusion::common::ScalarValue;
use datafusion::datasource::MemTable;
use lakespace_sql::ErrorCode;
use lakespace_sql::parser::LakeSpaceParser;
use lakespace_sql::plan::{LakeSpaceSession, Parameters};

/// `t(v, s)` = (1, 'a'), (2, 'b'), (3, 'c'), and `sales.q1.t(v, s)` = (30, 'q').
fn session() -> LakeSpaceSession {
    let table = |rows: Vec<(i32, &str)>| {
        let schema = Arc::new(Schema::new(vec![
            Field::new("v", DataType::Int32, true),
            Field::new("s", DataType::Utf8, true),
        ]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(Int32Array::from(
                    rows.iter().map(|r| r.0).collect::<Vec<_>>(),
                )),
                Arc::new(StringArray::from(
                    rows.iter().map(|r| r.1).collect::<Vec<_>>(),
                )),
            ],
        )
        .unwrap();
        Arc::new(MemTable::try_new(schema, vec![vec![batch]]).unwrap())
    };
    let s = LakeSpaceSession::new();
    s.context()
        .register_table("t", table(vec![(1, "a"), (2, "b"), (3, "c")]))
        .unwrap();
    let sales = MemoryCatalogProvider::new();
    let q1 = MemorySchemaProvider::new();
    q1.register_table("t".into(), table(vec![(30, "q")]))
        .unwrap();
    sales.register_schema("q1", Arc::new(q1)).unwrap();
    s.context().register_catalog("sales", Arc::new(sales));
    s
}

fn rows(batches: &[RecordBatch]) -> Vec<String> {
    let options = FormatOptions::default().with_null("NULL");
    let mut out = vec![];
    for b in batches {
        let fmts: Vec<_> = b
            .columns()
            .iter()
            .map(|c| ArrayFormatter::try_new(c.as_ref(), &options).unwrap())
            .collect();
        for r in 0..b.num_rows() {
            out.push(
                fmts.iter()
                    .map(|f| f.value(r).to_string())
                    .collect::<Vec<_>>()
                    .join("|"),
            );
        }
    }
    out
}

/// Runs a statement with parameters on a fresh session. An error is its
/// code and message.
fn run(sql: &str, params: Parameters) -> Result<Vec<String>, (ErrorCode, String)> {
    let sql = sql.to_owned();
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .build()
                .unwrap();
            let mut s = session();
            rt.block_on(s.execute_with(&sql, &params))
                .map(|b| rows(&b))
                .map_err(|e| (e.code, e.to_string()))
        })
        .unwrap()
        .join()
        .unwrap()
}

fn int(v: i32) -> ScalarValue {
    ScalarValue::Int32(Some(v))
}

fn text(v: &str) -> ScalarValue {
    ScalarValue::Utf8(Some(v.into()))
}

/// NSQL-LEX-008: `?` and `$n` bind values; values never appear in the SQL
/// text, are never parsed as SQL, and errors never quote them.
#[test]
fn nsql_lex_008_parameters_bind_values() {
    let q = |sql: &str, values: Vec<ScalarValue>| run(sql, Parameters::values(values));
    assert_eq!(
        q("select s from t where v = ?", vec![int(2)]),
        Ok(vec!["b".into()])
    );
    assert_eq!(
        q("select s from t where v = $1", vec![int(2)]),
        Ok(vec!["b".into()])
    );
    // `?` placeholders number in order; `$n` can repeat.
    assert_eq!(
        q(
            "select s from t where v >= ? and v <= ? order by v",
            vec![int(2), int(3)]
        ),
        Ok(vec!["b".into(), "c".into()])
    );
    assert_eq!(
        q(
            "select s from t where v = $2 or v = $1 order by v",
            vec![int(1), int(3)]
        ),
        Ok(vec!["a".into(), "c".into()])
    );
    assert_eq!(
        q(
            "select count(*) from t where v = $1 or (s = 'a' and v <> $1)",
            vec![int(2)]
        ),
        Ok(vec!["2".into()])
    );
    // One parameter where two types are expected is ambiguous.
    assert_eq!(
        q(
            "select count(*) from t where v = $1 or v - 1 = $1",
            vec![int(2)]
        )
        .unwrap_err()
        .0,
        ErrorCode::TypeMismatch
    );
    // A value is a value: SQL in it is text to compare, not SQL to run.
    for injected in ["a' or '1'='1", "a or 1=1", "a'; drop table t; --"] {
        assert_eq!(
            q("select count(*) from t where s = ?", vec![text(injected)]),
            Ok(vec!["0".into()]),
            "{injected}"
        );
    }
    // A NULL value binds as NULL.
    assert_eq!(
        q(
            "select count(*) from t where s = ?",
            vec![ScalarValue::Utf8(None)]
        ),
        Ok(vec!["0".into()])
    );
    // A text value that converts to the parameter's type is converted.
    assert_eq!(
        q("select s from t where v = ?", vec![text("3")]),
        Ok(vec!["c".into()])
    );

    // A value that does not fit is a type mismatch that names the
    // parameter, never the value.
    let (code, message) = q("select s from t where v = ?", vec![text("secret-xyz")]).unwrap_err();
    assert_eq!(code, ErrorCode::TypeMismatch);
    assert!(message.contains("$1"), "{message}");
    assert!(!message.contains("secret-xyz"), "{message}");
    // Every placeholder needs a value and every value a placeholder.
    for (sql, values) in [
        ("select s from t where v = ?", vec![]),
        ("select s from t where v = ?", vec![int(1), int(2)]),
        ("select s from t", vec![int(1)]),
        ("select s from t where v = $2", vec![int(1), int(2)]),
    ] {
        let (code, message) = q(sql, values).unwrap_err();
        assert_eq!(code, ErrorCode::SyntaxError, "{sql}");
        assert!(message.contains("hint"), "{sql}: {message}");
    }
    // One style per statement.
    let (code, _) = q(
        "select s from t where v = ? or v = $1",
        vec![int(1), int(2)],
    )
    .unwrap_err();
    assert_eq!(code, ErrorCode::SyntaxError);
}

/// The output schema and parameter types of a statement, without running
/// it: what a client prepares against.
#[test]
fn describe_gives_the_schema_and_parameter_types() {
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(|| {
            let rt = tokio::runtime::Builder::new_current_thread()
                .build()
                .unwrap();
            let s = session();
            let stmt = LakeSpaceParser::new()
                .parse_one("select v, upper(s) as u from t where v > ? and s <> ?")
                .unwrap();
            let (schema, types) = rt
                .block_on(s.describe(&stmt, &Parameters::default()))
                .unwrap();
            let names: Vec<_> = schema.fields().iter().map(|f| f.name().clone()).collect();
            assert_eq!(names, ["v", "u"]);
            assert_eq!(types, [Some(DataType::Int32), Some(DataType::Utf8)]);
        })
        .unwrap()
        .join()
        .unwrap();
}

/// NSQL-NAME-005 (binder half): `IDENTIFIER(:p)` takes its name from a
/// bound parameter and resolves like a name written in the text.
#[test]
fn nsql_name_005_identifier_binds_a_name() {
    let named = |name: &str| Parameters::default().with_name("tbl", name);
    let q = "select v from identifier(:tbl) order by v";
    assert_eq!(
        run(q, named("t")),
        Ok(vec!["1".into(), "2".into(), "3".into()])
    );
    assert_eq!(
        run(q, named("T")),
        Ok(vec!["1".into(), "2".into(), "3".into()])
    );
    assert_eq!(run(q, named("sales.q1.t")), Ok(vec!["30".into()]));
    // A quoted part keeps its case.
    assert_eq!(
        run(q, named("\"T\"")).unwrap_err().0,
        ErrorCode::ObjectNotFound
    );
    // A bound name and a bound value in one statement.
    assert_eq!(
        run(
            "select s from identifier(:tbl) where v = ?",
            Parameters::values([int(2)]).with_name("tbl", "t")
        ),
        Ok(vec!["b".into()])
    );
    // Not a name: rejected without echoing it.
    for bad in ["t; drop table t", "t where 1=1", "a.b.c.d", ""] {
        let (code, message) = run(q, named(bad)).unwrap_err();
        assert_eq!(code, ErrorCode::SyntaxError, "{bad}");
        if !bad.is_empty() {
            assert!(!message.contains(bad), "{message}");
        }
    }
    // An unbound name parameter.
    let (code, message) = run(q, Parameters::default()).unwrap_err();
    assert_eq!(code, ErrorCode::SyntaxError);
    assert!(message.contains(":tbl"), "{message}");
}
