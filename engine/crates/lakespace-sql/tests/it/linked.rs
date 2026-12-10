//! Linked databases in the session (grammar/dml.md §1): NSQL-DML-013, no DML
//! writes a table of a database linked from a connection. `INSERT`,
//! `INSERT ... BY NAME`, `INSERT OVERWRITE`, `UPDATE`, `DELETE` and `MERGE`
//! fail with `LAKESPACE_FEATURE_UNSUPPORTED`, inside a transaction too,
//! without the source table being opened. A role that may not use the
//! database is refused with `LAKESPACE_PERMISSION_DENIED` first. The
//! dynamic-table half of NSQL-DML-013 is tested in the gateway crate.

use std::sync::{Arc, Mutex};

use arrow::array::{Int64Array, RecordBatch, StringArray};
use arrow::datatypes::{DataType, Field, Schema};
use arrow::util::display::{ArrayFormatter, FormatOptions};
use async_trait::async_trait;
use datafusion::catalog::TableProvider;
use datafusion::common::TableReference;
use datafusion::datasource::MemTable;
use lakespace_sql::ErrorCode;
use lakespace_sql::error::{LakeSpaceError, Result};
use lakespace_sql::plan::LakeSpaceSession;
use lakespace_sql::plan::connections::ConnectionInfo;
use lakespace_sql::plan::linked::{LinkedCatalog, LinkedDatabase, Reader};
use lakespace_sql::plan::policy::{PolicyProvider, Privilege, Securable, TablePolicy};

/// `owner` owns the link and its connection; `reader` holds `USAGE` on both;
/// `stranger` holds nothing.
#[derive(Debug)]
struct Grants;

impl PolicyProvider for Grants {
    fn table_policy(&self, _: &TableReference, _: &str) -> Result<TablePolicy> {
        Ok(TablePolicy::default())
    }

    fn may_activate(&self, _: &str, role: &str) -> Result<bool> {
        Ok(role != "stranger")
    }

    fn revision(&self) -> Result<String> {
        Ok("r".into())
    }

    fn may(&self, role: &str, privilege: Privilege, object: &Securable) -> Result<bool> {
        Ok(match (role, privilege, object) {
            ("reader", Privilege::Usage, Securable::Database(d)) => d == "linked",
            ("reader", Privilege::Usage, Securable::Connection(c)) => c == "source",
            _ => false,
        })
    }
}

/// One linked database, `linked`, whose tables are in memory. Each table
/// opened is recorded, so a test can show a write never opened one.
#[derive(Default)]
struct Links {
    opened: Mutex<Vec<String>>,
}

fn connection() -> ConnectionInfo {
    ConnectionInfo {
        id: "00000000-0000-0000-0000-000000000001".into(),
        endpoint_revision: 1,
        name: "source".into(),
        connector_type: "POSTGRES".into(),
        endpoint: "pg.internal:5432/sales".into(),
        secret: "lakespace://source".into(),
        owner_role: Some("owner".into()),
        comment: None,
        created_at: None,
    }
}

#[async_trait]
impl LinkedCatalog for Links {
    async fn get(&self, database: &str) -> Result<Option<LinkedDatabase>> {
        Ok((database == "linked").then(|| LinkedDatabase {
            connection: connection(),
            owner: "owner".into(),
        }))
    }

    async fn create(&self, _: &str, _: &ConnectionInfo, _: &str, _: bool) -> Result<()> {
        Err(LakeSpaceError::new(ErrorCode::Internal, "not used"))
    }

    async fn drop_link(&self, _: &str, _: &str, _: &str) -> Result<()> {
        Err(LakeSpaceError::new(ErrorCode::Internal, "not used"))
    }

    async fn table(
        &self,
        _: &Reader,
        _: &ConnectionInfo,
        db: &str,
        schema: &str,
        table: &str,
    ) -> Result<Arc<dyn TableProvider>> {
        self.opened
            .lock()
            .unwrap()
            .push(format!("{db}.{schema}.{table}"));
        let fields = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("region", DataType::Utf8, true),
        ]));
        let batch = RecordBatch::try_new(
            fields.clone(),
            vec![
                Arc::new(Int64Array::from(vec![1, 2])),
                Arc::new(StringArray::from(vec!["north", "south"])),
            ],
        )
        .unwrap();
        Ok(Arc::new(
            MemTable::try_new(fields, vec![vec![batch]]).unwrap(),
        ))
    }
}

fn session(role: &str, links: &Arc<Links>) -> LakeSpaceSession {
    let mut s = LakeSpaceSession::new();
    s.set_policy_provider(Arc::new(Grants));
    s.set_user("ada");
    s.set_role(role);
    s.set_linked_catalog(links.clone());
    s.set_reader_identity("session-1".into(), 1);
    s
}

fn text(batches: &[RecordBatch]) -> Vec<String> {
    let options = FormatOptions::default().with_null("NULL");
    let mut out = vec![];
    for b in batches {
        let formatters: Vec<_> = b
            .columns()
            .iter()
            .map(|c| ArrayFormatter::try_new(c.as_ref(), &options).unwrap())
            .collect();
        for row in 0..b.num_rows() {
            out.push(
                formatters
                    .iter()
                    .map(|f| f.value(row).to_string())
                    .collect::<Vec<_>>()
                    .join("|"),
            );
        }
    }
    out
}

const ORDERS: &str = "linked.public.orders";

fn writes() -> Vec<String> {
    vec![
        format!("insert into {ORDERS} values (3, 'east')"),
        format!("insert into {ORDERS} select id + 10, region from {ORDERS}"),
        format!("insert into {ORDERS} by name select 4 as id, 'west' as region"),
        format!("insert overwrite into {ORDERS} values (5, 'east')"),
        format!("update {ORDERS} set region = 'east' where id = 1"),
        format!("delete from {ORDERS} where id = 1"),
        format!(
            "merge into {ORDERS} d using (select 1 as id, 'east' as region) s on d.id = s.id \
             when matched then update set region = s.region \
             when not matched then insert (id, region) values (s.id, s.region)"
        ),
    ]
}

/// NSQL-DML-013: a role that may read the linked database takes no DML on
/// it, its owner included, and the source table is never opened for one.
#[tokio::test]
async fn nsql_dml_013_no_dml_writes_a_linked_database() {
    for role in ["owner", "reader"] {
        let links = Arc::new(Links::default());
        let mut s = session(role, &links);
        assert_eq!(
            text(
                &s.execute(&format!("select id, region from {ORDERS} order by id"))
                    .await
                    .unwrap()
            ),
            ["1|north", "2|south"],
            "{role} reads the linked table"
        );
        links.opened.lock().unwrap().clear();
        for dml in writes() {
            let err = s.execute(&dml).await.unwrap_err();
            assert_eq!(
                err.code,
                ErrorCode::FeatureUnsupported,
                "{role}: {dml}: {err}"
            );
            assert!(err.message.contains("read-only"), "{role}: {dml}: {err}");
        }
        assert_eq!(
            *links.opened.lock().unwrap(),
            Vec::<String>::new(),
            "{role}: a refused write opened the source"
        );
    }
}

/// NSQL-DML-013: the refusal holds inside an explicit transaction and, like
/// any failed statement there, aborts it, so nothing can commit after it.
#[tokio::test]
async fn nsql_dml_013_a_transaction_does_not_write_a_linked_database() {
    let links = Arc::new(Links::default());
    let mut s = session("owner", &links);
    s.execute("begin").await.unwrap();
    let dml = format!("insert into {ORDERS} values (3, 'east')");
    let err = s.execute(&dml).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::FeatureUnsupported, "{dml}: {err}");
    let dml = format!("delete from {ORDERS} where id = 1");
    let err = s.execute(&dml).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::TransactionAborted, "{dml}: {err}");
    s.execute("rollback").await.unwrap();
    assert!(!s.in_transaction());
    assert!(links.opened.lock().unwrap().is_empty());
}

/// A role that may not use the linked database learns nothing about it from
/// a write: the privilege check comes before the read-only refusal.
#[tokio::test]
async fn a_write_without_usage_is_refused_as_a_privilege() {
    let links = Arc::new(Links::default());
    let mut s = session("stranger", &links);
    for dml in writes() {
        let err = s.execute(&dml).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::PermissionDenied, "{dml}: {err}");
    }
    assert!(links.opened.lock().unwrap().is_empty());
}
