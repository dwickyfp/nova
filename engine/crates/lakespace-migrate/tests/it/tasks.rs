//! W5 R7: the bodies of the app's SQL tasks in LakeSpace SQL. Names are
//! rewritten by the names file as views are; a statement a task cannot run
//! as written is a manual item, never approximated. No StarRocks and no
//! gateway.

use lakespace_migrate::tasks::{self, ExportTask, TaskStatus, TasksFile};
use lakespace_migrate::views::Names;

fn names() -> Names {
    serde_json::from_value(serde_json::json!({
        "databases": { "sales": "sales.public", "hr": "people.public" },
        "objects": { "sales.legacy_orders": "sales.archive.orders" }
    }))
    .unwrap()
}

fn task(id: &str, statements: &[&str]) -> ExportTask {
    ExportTask {
        id: id.into(),
        database: "sales".into(),
        name: format!("task_{id}"),
        statements: statements.iter().map(|s| (*s).to_owned()).collect(),
        condition: None,
    }
}

fn flat(sql: &str) -> String {
    sql.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
        .replace('"', "")
}

#[test]
fn an_insert_select_moves_with_its_names() {
    let r = tasks::translate_task(
        &task(
            "1",
            &["INSERT INTO daily SELECT d, COUNT(*) FROM sales.orders GROUP BY d;"],
        ),
        &names(),
    );
    assert_eq!(r.status, TaskStatus::Translated, "{:?}", r.manual);
    assert_eq!(r.target.as_deref(), Some("sales.public.task_1"));
    let sql = flat(&r.statements[0]);
    assert!(sql.starts_with("insert into sales.public.daily "), "{sql}");
    assert!(sql.contains("from sales.public.orders"), "{sql}");
}

#[test]
fn update_delete_and_a_renamed_table_translate() {
    let r = tasks::translate_task(
        &task(
            "2",
            &[
                "DELETE FROM legacy_orders WHERE d < '2020-01-01'",
                "UPDATE totals SET n = 0 WHERE n IS NULL",
                "SELECT IFNULL(n, 0) FROM totals",
            ],
        ),
        &names(),
    );
    assert_eq!(r.status, TaskStatus::Translated, "{:?}", r.manual);
    assert_eq!(r.statements.len(), 3);
    assert!(
        flat(&r.statements[0]).contains("sales.archive.orders"),
        "{}",
        r.statements[0]
    );
    assert!(
        flat(&r.statements[1]).starts_with("update sales.public.totals"),
        "{}",
        r.statements[1]
    );
    assert!(
        flat(&r.statements[2]).contains("coalesce("),
        "{}",
        r.statements[2]
    );
}

#[test]
fn what_a_task_cannot_run_as_written_is_reported_whole() {
    let file = TasksFile {
        format: tasks::FORMAT.into(),
        tasks: vec![
            task("ddl", &["CREATE TABLE t (a INT)"]),
            task(
                "overwrite",
                &["INSERT OVERWRITE daily SELECT * FROM orders"],
            ),
            task(
                "unmapped",
                &["INSERT INTO daily SELECT * FROM finance.ledger"],
            ),
            task(
                "meaning",
                &["INSERT INTO daily SELECT LENGTH(name) FROM orders"],
            ),
            task("two", &["SELECT 1; SELECT 2"]),
            task("empty", &[]),
            task(
                "mixed",
                &[
                    "SELECT 1",
                    "INSERT INTO daily SELECT DATEDIFF(a, b) FROM orders",
                ],
            ),
        ],
    };
    let (report, ok) = tasks::plan(&file, &names());
    assert!(!ok);
    assert_eq!(report["result"], "NOT_COMPLETE");
    assert_eq!(report["counts"]["manual"], 7);
    let codes = |id: &str| -> Vec<String> {
        report["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == id)
            .unwrap()["manual"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| f["code"].as_str().unwrap().to_owned())
            .collect()
    };
    assert_eq!(codes("ddl"), ["statement"]);
    assert_eq!(codes("overwrite"), ["insert_overwrite"]);
    assert_eq!(codes("unmapped"), ["unmapped_database"]);
    assert_eq!(codes("meaning"), ["function"]);
    assert_eq!(codes("two"), ["statement"]);
    assert_eq!(codes("empty"), ["empty_body"]);
    assert_eq!(codes("mixed"), ["function"]);
    // A manual task carries no statements: it is never half applied.
    let mixed = report["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == "mixed")
        .unwrap();
    assert!(mixed.get("statements").is_none(), "{mixed}");
    assert!(
        mixed["manual"][0]["detail"]
            .as_str()
            .unwrap()
            .starts_with("statement 2: "),
        "{mixed}"
    );
}

#[test]
fn a_tasks_file_of_another_format_or_with_a_repeated_task_is_refused() {
    let dir = std::env::temp_dir().join(format!("lakespace-tasks-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("tasks.json");
    std::fs::write(&path, r#"{"format":"other/1","tasks":[]}"#).unwrap();
    assert!(tasks::read_tasks(&path).unwrap_err().contains("format"));
    let repeated = serde_json::json!({
        "format": tasks::FORMAT,
        "tasks": [
            {"id": "a", "database": "sales", "name": "x", "statements": ["SELECT 1"]},
            {"id": "a", "database": "sales", "name": "y", "statements": ["SELECT 1"]}
        ]
    });
    std::fs::write(&path, repeated.to_string()).unwrap();
    assert!(tasks::read_tasks(&path).unwrap_err().contains("twice"));
    std::fs::remove_dir_all(&dir).unwrap();
}

fn has(stream: &str) -> serde_json::Value {
    serde_json::json!({"op": "has_data", "stream": stream})
}

fn with_condition(condition: serde_json::Value) -> tasks::TaskReport {
    let mut t = task("9", &["INSERT INTO daily SELECT 1"]);
    t.condition = Some(condition);
    tasks::translate_task(&t, &names())
}

#[test]
fn a_stream_condition_becomes_an_or_of_and_groups_with_stream_names() {
    let r = with_condition(has("sales.orders_feed"));
    assert_eq!(r.status, TaskStatus::Translated, "{:?}", r.manual);
    assert_eq!(
        r.when.as_deref(),
        Some("STREAM sales.public.orders_feed HAS DATA")
    );
    // (a OR b) AND c: AND binds tighter than OR on the gateway, so it is
    // written as a AND c OR b AND c; the renamed stream follows the names file.
    let r = with_condition(serde_json::json!({"op": "and", "args": [
        {"op": "or", "args": [has("sales.a"), has("sales.legacy_orders")]},
        has("hr.c"),
    ]}));
    assert_eq!(
        r.when.as_deref(),
        Some(
            "STREAM sales.public.a HAS DATA AND STREAM people.public.c HAS DATA OR \
             STREAM sales.archive.orders HAS DATA AND STREAM people.public.c HAS DATA"
        )
    );
    // A task without a condition has none in its report.
    let plain = tasks::translate_task(&task("8", &["SELECT 1"]), &names());
    assert!(plain.when.is_none());
}

#[test]
fn a_condition_the_gateway_cannot_express_stays_manual() {
    let not = with_condition(serde_json::json!({"op": "not", "args": [has("sales.a")]}));
    let unmapped = with_condition(has("finance.ledger_feed"));
    let shape = with_condition(serde_json::json!({"op": "xor", "args": []}));
    let wide: Vec<_> = (0..5)
        .map(|i| {
            serde_json::json!({"op": "or", "args": [
            has(&format!("sales.a{i}")), has(&format!("sales.b{i}"))]})
        })
        .collect();
    let large = with_condition(serde_json::json!({"op": "and", "args": wide}));
    for (r, code) in [
        (not, "condition_not"),
        (unmapped, "unmapped_stream"),
        (shape, "condition_shape"),
        (large, "condition_too_large"),
    ] {
        assert_eq!(r.status, TaskStatus::Manual);
        assert!(r.when.is_none() && r.statements.is_empty());
        assert_eq!(r.manual[0].code, code, "{:?}", r.manual);
    }
}
