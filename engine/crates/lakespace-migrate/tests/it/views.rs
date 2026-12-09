//! Views and materialized views: translation of exported `SHOW CREATE`
//! texts (tests/fixtures/views), the manual items for what does not
//! translate, and the apply step against a recording session. No StarRocks
//! and no gateway.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;

use arrow_flight::error::FlightError;
use async_trait::async_trait;
use lakespace_migrate::export::Export;
use lakespace_migrate::views::apply::{self, FlightSession, Outcome, Session, classify};
use lakespace_migrate::views::{self, ExportView, Names, ViewKind, ViewReport, ViewStatus};
use serde_json::{Value, json};
use tonic::metadata::MetadataValue;

fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/views")
}

fn names() -> Names {
    views::read_names(&fixture().join("names.json")).unwrap()
}

fn planned() -> Vec<ViewReport> {
    let export = Export::open(&fixture()).unwrap();
    let file = views::open(&export).unwrap();
    views::plan_objects(&export, &file, &names())
}

fn by_source(objects: &[ViewReport]) -> BTreeMap<String, ViewReport> {
    objects
        .iter()
        .map(|o| (o.source.clone(), o.clone()))
        .collect()
}

fn codes(o: &ViewReport) -> Vec<&'static str> {
    o.manual.iter().map(|f| f.code).collect()
}

fn info_codes(o: &ViewReport) -> Vec<&'static str> {
    o.info.iter().map(|f| f.code).collect()
}

#[test]
fn views_translate_to_lakespace_views_with_mapped_names() {
    let all = by_source(&planned());
    let o = &all["sales.big_orders"];
    assert_eq!(o.status, ViewStatus::Translated, "{o:?}");
    assert_eq!(o.target.as_deref(), Some("lake.sales.big_orders"));
    // default_catalog is dropped, `database.table` columns follow their
    // table, comments become LakeSpace properties.
    assert_eq!(
        o.statement.as_deref(),
        Some(
            "CREATE VIEW lake.sales.big_orders (\"id\" COMMENT = 'order id', amount) \
             COMMENT = 'orders over 100' AS SELECT lake.sales.orders.\"id\" AS \"id\", \
             lake.sales.orders.amount AS amount FROM lake.sales.orders \
             WHERE lake.sales.orders.amount > 100"
        )
    );
    assert_eq!(info_codes(o), ["invoker_rights"]);

    // IF, IFNULL and SUBSTR become IFF, COALESCE and SUBSTRING; strings
    // keep their characters (a backslash is literal in LakeSpace); a renamed
    // table is read under its new name; a mixed-case alias stays exact.
    let o = &all["sales.customer_names"];
    assert_eq!(o.status, ViewStatus::Translated, "{o:?}");
    let sql = o.statement.as_deref().unwrap();
    assert!(
        sql.contains("COALESCE(\"name\", 'n/a') AS \"name\""),
        "{sql}"
    );
    assert!(
        sql.contains("IFF(vip, 'yes', 'it''s a\\b') AS \"Label\""),
        "{sql}"
    );
    assert!(
        sql.contains("SUBSTRING(\"name\", 1, 3) AS initials"),
        "{sql}"
    );
    assert!(sql.ends_with("FROM lake.sales.customer"), "{sql}");

    // SECURITY INVOKER already has LakeSpace's rights; a CTE is not a table.
    let o = &all["sales.big_order_count"];
    assert_eq!(o.status, ViewStatus::Translated, "{o:?}");
    assert!(o.info.is_empty());
    assert_eq!(o.reads, ["sales.big_orders"]);
    assert!(
        o.statement
            .as_deref()
            .unwrap()
            .contains("WITH recent AS (SELECT \"id\" FROM lake.sales.big_orders"),
        "{o:?}"
    );
}

#[test]
fn materialized_views_become_dynamic_tables() {
    let all = by_source(&planned());
    let o = &all["sales.daily"];
    assert_eq!(o.status, ViewStatus::Translated, "{o:?}");
    assert_eq!(
        o.statement.as_deref(),
        Some(
            "CREATE DYNAMIC TABLE lake.sales.daily (\"day\", total COMMENT = 'sum of amount') \
             TARGET_LAG = 1 HOUR COMMENT = 'daily revenue' AS SELECT lake.sales.orders.\"day\", \
             sum(lake.sales.orders.amount) AS total FROM lake.sales.orders \
             GROUP BY lake.sales.orders.\"day\""
        )
    );
    // Every dropped clause and property is reported.
    assert_eq!(
        info_codes(o),
        [
            "no_query_rewrite",
            "partition_by",
            "distributed_by",
            "order_by",
            "property",
            "property",
            "property",
            "refresh_start"
        ]
    );

    let o = &all["sales.weekly"];
    assert_eq!(o.status, ViewStatus::Translated, "{o:?}");
    let sql = o.statement.as_deref().unwrap();
    assert!(
        sql.contains("TARGET_LAG = 14 DAYS INITIALIZE = ON_SCHEDULE AS"),
        "{sql}"
    );
    assert_eq!(o.reads, ["sales.daily"]);

    let o = &all["sales.on_demand"];
    assert_eq!(o.status, ViewStatus::Translated, "{o:?}");
    assert!(
        o.statement
            .as_deref()
            .unwrap()
            .contains("TARGET_LAG = DOWNSTREAM AS"),
        "{o:?}"
    );
    assert!(info_codes(o).contains(&"manual_refresh"));
}

#[test]
fn what_does_not_translate_is_a_manual_item() {
    let all = by_source(&planned());
    let expect: [(&str, &[&str]); 11] = [
        ("sales.accounts", &["cross_database"]),
        (
            "sales.starrocks_functions",
            &["function", "function", "function", "function"],
        ),
        ("sales.lake_view", &["external_catalog"]),
        ("sales.legacy_view", &["unmapped_database"]),
        ("sales.pipes", &["operator"]),
        ("sales.int_div", &["sql_refused"]),
        ("sales.on_change", &["refresh_lag"]),
        ("sales.monthly", &["refresh_lag"]),
        ("sales.kept_partitions", &["property", "property"]),
        ("sales.rollup", &["synchronous_materialized_view"]),
        ("sales.customer_names", &[]),
    ];
    for (source, want) in expect {
        let o = &all[source];
        assert_eq!(codes(o), want, "{source}: {o:?}");
        if want.is_empty() {
            continue;
        }
        assert_eq!(o.status, ViewStatus::Manual, "{source}");
        assert!(o.statement.is_none(), "{source} has no statement");
    }
    let f = &all["sales.starrocks_functions"].manual;
    let details: Vec<&str> = f.iter().map(|f| f.detail.as_str()).collect();
    assert!(
        details
            .iter()
            .any(|d| d.starts_with("AVG: StarRocks averages integers"))
    );
    assert!(details.iter().any(|d| d.starts_with("BITMAP_UNION_COUNT:")));
    assert!(details.iter().any(|d| d.starts_with("DATE_FORMAT:")));
    // LakeSpace's own validator explains what it refuses.
    assert!(
        all["sales.int_div"].manual[0]
            .detail
            .contains("LAKESPACE_SYNTAX_ERROR"),
        "{:?}",
        all["sales.int_div"]
    );

    // An object reading a manual one is blocked, with its statement kept
    // for the owner.
    let o = &all["sales.reads_on_change"];
    assert_eq!(o.status, ViewStatus::Blocked);
    assert!(o.error.as_deref().unwrap().contains("sales.on_change"));

    // Nothing is left without a reason.
    for o in all.values() {
        if o.status != ViewStatus::Translated {
            assert!(
                !o.manual.is_empty() || o.error.is_some(),
                "{} has no reason",
                o.source
            );
        }
    }
}

#[test]
fn objects_come_after_what_they_read() {
    let order: Vec<String> = planned().into_iter().map(|o| o.source).collect();
    let at = |s: &str| order.iter().position(|o| o == s).unwrap();
    assert!(at("sales.big_orders") < at("sales.big_order_count"));
    assert!(at("sales.daily") < at("sales.weekly"));
    assert!(at("sales.daily") < at("sales.reads_daily"));
    assert!(at("sales.on_change") < at("sales.reads_on_change"));
}

#[test]
fn plan_report_counts_and_result() {
    let export = Export::open(&fixture()).unwrap();
    let (report, ok) = views::plan(&export, &names()).unwrap();
    assert!(!ok);
    assert_eq!(report["format"], "lakespace-migrate-views-report/1");
    assert_eq!(report["result"], "NOT_COMPLETE");
    assert_eq!(
        report["counts"],
        json!({"translated": 7, "manual": 10, "blocked": 1})
    );
}

fn view(name: &str, kind: ViewKind) -> ExportView {
    ExportView {
        database: "sales".into(),
        name: name.into(),
        kind,
        ddl: String::new(),
    }
}

fn one(name: &str, kind: ViewKind, text: &str) -> ViewReport {
    views::translate::translate(&view(name, kind), text, &names(), &Default::default())
}

#[test]
fn definitions_that_cannot_be_read_are_manual() {
    let cases: [(&str, ViewKind, &str, &str); 7] = [
        (
            "v",
            ViewKind::View,
            "CREATE VIEW `w` AS SELECT 1",
            "unreadable_definition",
        ),
        (
            "v",
            ViewKind::View,
            "CREATE VIEW `v` (`a` INT) AS SELECT 1",
            "unreadable_definition",
        ),
        (
            "v",
            ViewKind::View,
            "CREATE VIEW `v` REFRESH MANUAL AS SELECT 1",
            "unreadable_definition",
        ),
        (
            "v",
            ViewKind::View,
            "CREATE VIEW `v` WITH CHECK AS SELECT 1",
            "unreadable_definition",
        ),
        (
            "v",
            ViewKind::View,
            "CREATE VIEW `v` AS SELEC 1",
            "unreadable_query",
        ),
        (
            "m",
            ViewKind::MaterializedView,
            "CREATE MATERIALIZED VIEW `m` REFRESH ASYNC EVERY(INTERVAL 0 HOUR) AS SELECT 1",
            "refresh",
        ),
        (
            "m",
            ViewKind::MaterializedView,
            "CREATE MATERIALIZED VIEW `m` REFRESH INCREMENTAL AS SELECT 1",
            "refresh",
        ),
    ];
    for (name, kind, text, code) in cases {
        let o = one(name, kind, text);
        assert_eq!(o.status, ViewStatus::Manual, "{text}");
        assert_eq!(codes(&o), [code], "{text}: {o:?}");
    }
}

#[test]
fn a_column_qualified_by_a_renamed_table_is_manual() {
    let o = one(
        "v",
        ViewKind::View,
        "CREATE VIEW `v` AS SELECT `customers`.`name` FROM `sales`.`customers`",
    );
    assert_eq!(codes(&o), ["renamed_qualifier"], "{o:?}");
    let o = one(
        "v",
        ViewKind::View,
        "CREATE VIEW `v` AS SELECT `orders`.`id` FROM `sales`.`orders`",
    );
    assert_eq!(o.status, ViewStatus::Translated, "{o:?}");
}

#[test]
fn identifiers_are_quoted_only_when_lakespace_would_fold_them() {
    use views::translate::sql_ident;
    assert_eq!(sql_ident("amount"), "amount");
    assert_eq!(sql_ident("Amount"), "\"Amount\"");
    assert_eq!(sql_ident("select"), "\"select\"");
    assert_eq!(sql_ident("a b"), "\"a b\"");
    assert_eq!(sql_ident("say\"hi"), "\"say\"\"hi\"");
    assert_eq!(sql_ident("9lives"), "\"9lives\"");
}

/// Records statements and answers from a script.
struct Recorder {
    sent: Vec<String>,
    answer: Box<dyn FnMut(&str) -> Outcome + Send>,
}

#[async_trait]
impl Session for Recorder {
    async fn execute(&mut self, sql: &str) -> Outcome {
        self.sent.push(sql.to_owned());
        (self.answer)(sql)
    }
}

fn status_of(objects: &[ViewReport]) -> BTreeMap<String, ViewStatus> {
    objects
        .iter()
        .map(|o| (o.source.clone(), o.status))
        .collect()
}

#[tokio::test]
async fn apply_creates_translated_objects_in_order_and_never_sends_manual_ones() {
    let mut s = Recorder {
        sent: vec![],
        answer: Box::new(|_| Outcome::Done),
    };
    let out = apply::apply_objects(planned(), &mut s).await;
    let st = status_of(&out);
    assert_eq!(s.sent.len(), 7);
    for o in &out {
        let sent = o.statement.as_ref().is_some_and(|sql| s.sent.contains(sql));
        assert_eq!(sent, o.status == ViewStatus::Created, "{}", o.source);
    }
    assert_eq!(st["sales.daily"], ViewStatus::Created);
    assert_eq!(st["sales.reads_on_change"], ViewStatus::Blocked);
    assert_eq!(st["sales.on_change"], ViewStatus::Manual);
    let pos = |needle: &str| s.sent.iter().position(|q| q.contains(needle)).unwrap();
    assert!(pos("TABLE lake.sales.daily") < pos("TABLE lake.sales.weekly"));

    // A rerun finds them all and creates nothing twice.
    let mut s = Recorder {
        sent: vec![],
        answer: Box::new(|_| Outcome::Exists),
    };
    let out = apply::apply_objects(planned(), &mut s).await;
    assert_eq!(
        out.iter()
            .filter(|o| o.status == ViewStatus::Exists)
            .count(),
        7
    );
}

#[tokio::test]
async fn a_refused_object_blocks_what_reads_it_and_an_unknown_outcome_stops_the_run() {
    let mut s = Recorder {
        sent: vec![],
        answer: Box::new(|sql| {
            if sql.contains("TABLE lake.sales.daily ") {
                Outcome::Refused("LAKESPACE_PERMISSION_DENIED: not allowed".into())
            } else {
                Outcome::Done
            }
        }),
    };
    let out = apply::apply_objects(planned(), &mut s).await;
    let st = status_of(&out);
    assert_eq!(st["sales.daily"], ViewStatus::Failed);
    assert_eq!(st["sales.weekly"], ViewStatus::Blocked);
    assert_eq!(st["sales.reads_daily"], ViewStatus::Blocked);
    assert_eq!(st["sales.big_orders"], ViewStatus::Created);
    assert!(!s.sent.iter().any(|q| q.contains("lake.sales.weekly")));

    let mut s = Recorder {
        sent: vec![],
        answer: Box::new(|_| Outcome::Unknown("Unavailable: connection reset".into())),
    };
    let out = apply::apply_objects(planned(), &mut s).await;
    assert_eq!(s.sent.len(), 1, "nothing is sent after an unknown outcome");
    let st = status_of(&out);
    assert_eq!(
        st.values().filter(|s| **s == ViewStatus::Unknown).count(),
        1
    );
    assert_eq!(st.values().filter(|s| **s == ViewStatus::NotRun).count(), 6);
}

#[tokio::test]
async fn apply_is_complete_only_when_every_object_exists() {
    let dir = tempfile::tempdir().unwrap();
    copy_export(dir.path(), &["big_orders", "daily", "weekly"]);
    let export = Export::open(dir.path()).unwrap();
    let mut s = Recorder {
        sent: vec![],
        answer: Box::new(|_| Outcome::Done),
    };
    let (report, ok) = apply::apply(&export, &names(), &mut s).await.unwrap();
    assert!(ok, "{report}");
    assert_eq!(report["result"], "APPLIED");
    assert_eq!(report["counts"], json!({"created": 3}));
}

fn status(code: tonic::Code, fields: &[(&'static str, &'static str)]) -> FlightError {
    let mut s = tonic::Status::new(code, "the statement failed");
    for (k, v) in fields {
        s.metadata_mut().insert(*k, MetadataValue::from_static(v));
    }
    FlightError::Tonic(Box::new(s))
}

#[test]
fn gateway_errors_are_classified_by_error_code_and_commit_outcome() {
    use tonic::Code;
    assert_eq!(
        classify(status(
            Code::InvalidArgument,
            &[
                ("lakespace-code", "LAKESPACE_OBJECT_EXISTS"),
                ("lakespace-commit-outcome", "none")
            ]
        )),
        Outcome::Exists
    );
    assert_eq!(
        classify(status(
            Code::PermissionDenied,
            &[
                ("lakespace-code", "LAKESPACE_PERMISSION_DENIED"),
                ("lakespace-commit-outcome", "none")
            ]
        )),
        Outcome::Refused("LAKESPACE_PERMISSION_DENIED: the statement failed".into())
    );
    assert_eq!(
        classify(status(
            Code::InvalidArgument,
            &[
                ("lakespace-code", "LAKESPACE_INTERNAL"),
                ("lakespace-commit-outcome", "committed")
            ]
        )),
        Outcome::Done
    );
    for e in [
        status(
            Code::Unavailable,
            &[
                ("lakespace-code", "LAKESPACE_COMMIT_OUTCOME_UNKNOWN"),
                ("lakespace-commit-outcome", "unknown"),
            ],
        ),
        status(Code::Unavailable, &[]),
        status(Code::Unauthenticated, &[]),
        FlightError::ProtocolError("stream ended".into()),
    ] {
        assert!(
            matches!(classify(e), Outcome::Unknown(_)),
            "an unconfirmed outcome is unknown"
        );
    }
}

#[tokio::test]
async fn the_password_never_crosses_a_network_in_clear_text() {
    let refused = |url: &'static str| async move {
        match FlightSession::connect(url, "owner", "secret-pw", None).await {
            Ok(_) => panic!("{url} was accepted"),
            Err(e) => e,
        }
    };
    let e = refused("http://gateway.internal:50051").await;
    assert!(e.contains("only for a gateway on this host"), "{e}");
    let e = refused("https://gateway.internal:50051").await;
    assert!(e.contains("--ca"), "{e}");
    let e = refused("ftp://gateway.internal").await;
    assert!(e.contains("must be http or https"), "{e}");
    // Nothing listens on this port: refused without the password in it.
    let e = refused("http://127.0.0.1:9").await;
    assert!(!e.contains("secret-pw"), "{e}");
}

/// Copies the fixture export with only `objects` listed.
fn copy_export(to: &Path, objects: &[&str]) {
    std::fs::create_dir_all(to.join("sales")).unwrap();
    std::fs::copy(fixture().join("manifest.json"), to.join("manifest.json")).unwrap();
    let all: Value =
        serde_json::from_str(&std::fs::read_to_string(fixture().join("views.json")).unwrap())
            .unwrap();
    let kept: Vec<Value> = all["objects"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|o| objects.contains(&o["name"].as_str().unwrap()))
        .cloned()
        .collect();
    for o in &kept {
        let ddl = o["ddl"].as_str().unwrap();
        std::fs::copy(fixture().join(ddl), to.join(ddl)).unwrap();
    }
    write_views(to, json!(kept));
}

fn write_views(to: &Path, objects: Value) {
    std::fs::write(
        to.join("views.json"),
        json!({"format": "lakespace-starrocks-views/1", "objects": objects}).to_string(),
    )
    .unwrap();
}

#[test]
fn a_bad_views_file_or_names_file_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    copy_export(dir.path(), &["big_orders"]);
    let open = || views::open(&Export::open(dir.path()).unwrap()).map(|_| ());
    assert!(open().is_ok());

    let entry = |ddl: &str| json!({"database": "sales", "name": "v", "kind": "view", "ddl": ddl});
    write_views(dir.path(), json!([entry("../outside.sql")]));
    assert!(open().unwrap_err().contains("not inside the export"));
    write_views(
        dir.path(),
        json!([entry("sales/big_orders.sql"), entry("sales/big_orders.sql")]),
    );
    assert!(open().unwrap_err().contains("listed twice"));
    std::fs::write(
        dir.path().join("views.json"),
        json!({"format": "lakespace-starrocks-views/2", "objects": []}).to_string(),
    )
    .unwrap();
    assert!(open().unwrap_err().contains("is not"));

    let names = dir.path().join("names.json");
    for (text, want) in [
        (
            r#"{"databases": {"sales": "lake"}}"#,
            "must map to database.schema",
        ),
        (
            r#"{"databases": {}, "objects": {"sales.v": "lake.v"}}"#,
            "must be database.name",
        ),
        (
            r#"{"databases": {}, "secret": "hunter2"}"#,
            "not valid at line 1",
        ),
    ] {
        std::fs::write(&names, text).unwrap();
        let e = views::read_names(&names).unwrap_err();
        assert!(e.contains(want), "{e}");
        assert!(!e.contains("hunter2"), "{e}");
    }
}

fn run(args: &[&str], password: Option<&str>) -> (i32, String, String) {
    let mut c = Command::new(env!("CARGO_BIN_EXE_lakespace-migrate"));
    c.args(args).env_remove("LAKESPACE_MIGRATE_PASSWORD");
    if let Some(p) = password {
        c.env("LAKESPACE_MIGRATE_PASSWORD", p);
    }
    let out = c.output().unwrap();
    (
        out.status.code().unwrap(),
        String::from_utf8(out.stdout).unwrap(),
        String::from_utf8(out.stderr).unwrap(),
    )
}

#[test]
fn the_cli_plans_and_refuses_an_unsafe_apply() {
    let e = fixture();
    let n = fixture().join("names.json");
    let (e, n) = (e.to_str().unwrap(), n.to_str().unwrap());
    let (code, out, _) = run(&["plan-views", "--export", e, "--names", n], None);
    assert_eq!(code, 2, "{out}");
    let report: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(report["result"], "NOT_COMPLETE");

    let dir = tempfile::tempdir().unwrap();
    copy_export(dir.path(), &["big_orders", "daily"]);
    let d = dir.path().to_str().unwrap();
    let (code, out, _) = run(&["plan-views", "--export", d, "--names", n], None);
    assert_eq!(code, 0, "{out}");

    let (code, _, err) = run(&["plan-views", "--export", d], None);
    assert_eq!(code, 1);
    assert!(err.contains("--names is required"), "{err}");
    let apply = [
        "apply-views",
        "--export",
        d,
        "--names",
        n,
        "--gateway",
        "http://gateway.internal:50051",
        "--user",
        "owner",
    ];
    let (code, _, err) = run(&apply, None);
    assert_eq!(code, 1);
    assert!(err.contains("LAKESPACE_MIGRATE_PASSWORD"), "{err}");
    let (code, _, err) = run(&apply, Some("secret-pw"));
    assert_eq!(code, 1);
    assert!(err.contains("only for a gateway on this host"), "{err}");
    assert!(!err.contains("secret-pw"), "{err}");
}
