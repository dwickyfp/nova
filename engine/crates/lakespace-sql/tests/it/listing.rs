//! Catalog listings show what the active role may read, nothing more, and
//! fail closed.

use std::sync::Arc;

use arrow::array::{ArrayRef, Int32Array, StringArray};
use arrow::datatypes::{DataType, Field, Schema};
use arrow::record_batch::RecordBatch;
use datafusion::common::{ScalarValue, TableReference};
use datafusion::datasource::MemTable;
use datafusion::prelude::lit;
use lakespace_sql::plan::LakeSpaceSession;
use lakespace_sql::plan::policy::{PolicyProvider, TablePolicy};
use lakespace_sql::{ErrorCode, LakeSpaceError};

/// `analyst` reads `lakespace.public.emp` with `salary` masked and nothing else;
/// `admin` reads everything; `broken` cannot reach the store.
#[derive(Debug)]
struct Grants;

impl PolicyProvider for Grants {
    fn table_policy(
        &self,
        table: &TableReference,
        role: &str,
    ) -> lakespace_sql::error::Result<TablePolicy> {
        match (role, table.to_string().as_str()) {
            ("admin", _) => Ok(TablePolicy::default()),
            ("analyst", "lakespace.public.emp") => Ok(TablePolicy {
                row_filter: None,
                column_masks: vec![("salary".into(), lit(ScalarValue::Null))],
                bound: vec![],
            }),
            ("broken", _) => Err(LakeSpaceError::new(
                ErrorCode::StorageUnavailable,
                "the policy store cannot be reached",
            )),
            _ => Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                format!("role {role} cannot read table {table}"),
            )),
        }
    }

    fn may_activate(&self, _user: &str, _role: &str) -> lakespace_sql::error::Result<bool> {
        Ok(false)
    }

    fn revision(&self) -> lakespace_sql::error::Result<String> {
        Ok("r1".into())
    }
}

fn table() -> Arc<MemTable> {
    let schema = Arc::new(Schema::new(vec![
        Field::new("name", DataType::Utf8, false),
        Field::new("salary", DataType::Int32, false),
    ]));
    let cols: Vec<ArrayRef> = vec![
        Arc::new(StringArray::from(vec!["ana"])),
        Arc::new(Int32Array::from(vec![300])),
    ];
    let batch = RecordBatch::try_new(schema.clone(), cols).unwrap();
    Arc::new(MemTable::try_new(schema, vec![vec![batch]]).unwrap())
}

/// `lakespace.public.emp`, `lakespace.hr.pay` and `other.public.secret`.
async fn session(role: Option<&str>) -> LakeSpaceSession {
    let mut s = LakeSpaceSession::new();
    let ctx = s.context();
    for (database, schema, name) in [
        ("lakespace", "public", "emp"),
        ("lakespace", "hr", "pay"),
        ("other", "public", "secret"),
    ] {
        let catalog = match ctx.catalog(database) {
            Some(c) => c,
            None => {
                ctx.register_catalog(
                    database,
                    Arc::new(datafusion::catalog::MemoryCatalogProvider::new()),
                );
                ctx.catalog(database).unwrap()
            }
        };
        if catalog.schema(schema).is_none() {
            catalog
                .register_schema(
                    schema,
                    Arc::new(datafusion::catalog::MemorySchemaProvider::new()),
                )
                .unwrap();
        }
        catalog
            .schema(schema)
            .unwrap()
            .register_table(name.into(), table())
            .unwrap();
    }
    s.set_policy_provider(Arc::new(Grants));
    if let Some(role) = role {
        s.set_role(role);
    }
    s
}

fn names(s: &[lakespace_sql::plan::ListedTable]) -> Vec<String> {
    s.iter()
        .map(|t| format!("{}.{}.{} {}", t.database, t.schema, t.name, t.table_type))
        .collect()
}

#[tokio::test]
async fn a_role_lists_only_what_it_may_read_with_the_schema_it_reads() {
    let listed = session(Some("analyst"))
        .await
        .readable_tables()
        .await
        .unwrap();
    assert_eq!(names(&listed), ["lakespace.public.emp TABLE"]);
    // The masked column reads as NULL, so it lists as nullable.
    let columns = &listed[0].columns;
    assert_eq!(
        columns
            .fields()
            .iter()
            .map(|f| (f.name().as_str(), f.data_type().clone(), f.is_nullable()))
            .collect::<Vec<_>>(),
        [
            ("name", DataType::Utf8, false),
            ("salary", DataType::Int32, true)
        ]
    );

    let all = session(Some("admin"))
        .await
        .readable_tables()
        .await
        .unwrap();
    assert!(
        names(&all).contains(&"other.public.secret TABLE".to_owned()),
        "{:?}",
        names(&all)
    );
    assert!(names(&all).contains(&"lakespace.hr.pay TABLE".to_owned()));

    // A role with no grant sees nothing.
    let none = session(Some("reader"))
        .await
        .readable_tables()
        .await
        .unwrap();
    assert!(none.is_empty(), "{:?}", names(&none));
}

#[tokio::test]
async fn a_listing_fails_closed() {
    let e = session(Some("broken"))
        .await
        .readable_tables()
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::StorageUnavailable);
    let e = session(None).await.readable_tables().await.unwrap_err();
    assert_eq!(e.code, ErrorCode::PermissionDenied);
}
