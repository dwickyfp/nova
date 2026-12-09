//! Statement analysis (R11, `lakespace-analysis/1`): byte spans, kinds,
//! effects in the backend's `PlanEffects` terms, the objects a statement
//! names (as written and resolved) and its parameters, from the parse alone.

use lakespace_sql::LakeSpaceParser;
use lakespace_sql::analyze::{Access, StatementAnalysis, analyze};

fn one(sql: &str) -> StatementAnalysis {
    let parsed = LakeSpaceParser::new().parse_one(sql).unwrap();
    analyze(&parsed.statement, "lakespace", "public")
}

fn effects(a: &StatementAnalysis) -> Vec<&'static str> {
    a.effects
        .fields()
        .iter()
        .filter(|(_, on)| *on)
        .map(|(name, _)| *name)
        .collect()
}

fn objects(a: &StatementAnalysis) -> Vec<(String, String, String)> {
    a.objects
        .iter()
        .map(|o| {
            (
                o.kind_name(),
                o.name.join("."),
                o.access.as_str().to_owned(),
            )
        })
        .collect()
}

fn o(kind: &str, name: &str, access: &str) -> (String, String, String) {
    (kind.into(), name.into(), access.into())
}

/// The field names and order are the backend's `PlanEffects`; `mutates`
/// leaves out `reads_data` and `external_io`, and read-only is
/// `reads_data` without a mutation.
#[test]
fn effects_are_the_backend_plan_effects() {
    let names: Vec<_> = one("select 1")
        .effects
        .fields()
        .iter()
        .map(|(n, _)| *n)
        .collect();
    assert_eq!(
        names,
        [
            "reads_data",
            "writes_data",
            "deletes_rows",
            "changes_schema",
            "changes_security",
            "external_io",
            "writes_metadata",
            "updates_rows",
            "replaces_data",
            "drops_objects",
            "exports_data",
        ]
    );
    let list = one("list @landing");
    assert_eq!(effects(&list), ["reads_data", "external_io"]);
    assert!(!list.effects.mutates());
    assert!(list.read_only());
    let unload = one("copy into @st/out/ from (select a from t) format = (type = parquet)");
    assert_eq!(
        effects(&unload),
        ["reads_data", "external_io", "exports_data"]
    );
    assert!(unload.effects.mutates() && !unload.read_only());
}

/// CTEs are not objects; names resolve in the current database and schema.
#[test]
fn queries_read_their_relations_not_their_ctes() {
    let a = one("with recent as (select * from sales.orders) \
         select r.id from recent r join Customers c on r.c = c.id");
    assert_eq!(a.kind, "query");
    assert!(a.read_only());
    assert_eq!(
        objects(&a),
        [
            o("relation", "lakespace.sales.orders", "read"),
            o("relation", "lakespace.public.customers", "read"),
        ]
    );
    assert_eq!(a.objects[1].written, "Customers");
    assert_eq!(a.target, None);
    assert!(a.allowed_in_transaction);
}

/// `WITH ... DELETE` is a delete: its target is written, its CTE's source
/// is read.
#[test]
fn a_change_after_with_is_that_change() {
    let a = one("with old as (select id from archive) \
         delete from orders where id in (select id from old)");
    assert_eq!(a.kind, "delete");
    assert_eq!(effects(&a), ["reads_data", "writes_data", "deletes_rows"]);
    assert_eq!(
        objects(&a),
        [
            o("table", "lakespace.public.orders", "write"),
            o("relation", "lakespace.public.archive", "read"),
        ]
    );
    assert_eq!(a.target, Some(0));
}

#[test]
fn dml_effects_targets_and_parameters() {
    let insert = one("insert into t (a) select a from s where a > ?");
    assert_eq!(insert.kind, "insert");
    assert_eq!(effects(&insert), ["reads_data", "writes_data"]);
    assert_eq!(insert.target, Some(0));
    assert_eq!(
        objects(&insert),
        [
            o("table", "lakespace.public.t", "write"),
            o("relation", "lakespace.public.s", "read"),
        ]
    );
    assert_eq!(insert.parameters.positional, 1);

    let overwrite = one("insert overwrite into t by name select 1 as a");
    assert_eq!(
        effects(&overwrite),
        ["reads_data", "writes_data", "deletes_rows", "replaces_data"]
    );

    let update = one("update t set a = $2 where b = $1");
    assert_eq!(
        effects(&update),
        ["reads_data", "writes_data", "updates_rows"]
    );
    assert_eq!(update.parameters.positional, 2);
    assert_eq!(
        objects(&update),
        [o("table", "lakespace.public.t", "write")]
    );

    let named = one("select * from identifier(:tbl) where a = ?");
    assert_eq!(named.parameters.named, ["tbl"]);
    assert_eq!(named.parameters.positional, 1);
}

#[test]
fn ddl_security_session_and_transaction_statements() {
    let drop = one("drop table sales.orders");
    assert_eq!(effects(&drop), ["changes_schema", "drops_objects"]);
    assert_eq!(
        objects(&drop),
        [o("table", "lakespace.sales.orders", "drop")]
    );
    assert!(!drop.allowed_in_transaction);

    let grant = one("grant select on table t to role r");
    assert_eq!(effects(&grant), ["changes_security"]);
    assert_eq!(
        objects(&grant),
        [
            o("table", "lakespace.public.t", "grant"),
            o("role", "r", "grant")
        ]
    );

    let use_schema = one("use schema db.s");
    assert!(use_schema.session_state && !use_schema.transaction_control);
    assert!(effects(&use_schema).is_empty());
    assert!(!use_schema.read_only());
    assert_eq!(objects(&use_schema), [o("schema", "db.s", "usage")]);

    let begin = one("begin");
    assert!(begin.transaction_control && !begin.session_state);
    assert!(effects(&begin).is_empty() && !begin.read_only());

    let explain = one("explain delete from t");
    assert_eq!(explain.kind, "explain");
    assert_eq!(effects(&explain), ["reads_data"]);
    assert_eq!(explain.target, None);
    assert!(explain.objects.iter().all(|o| o.access == Access::Read));
}

/// A connection names a secret reference: flagged, and never part of the
/// analysis.
#[test]
fn a_secret_property_is_flagged() {
    let a = one("create connection shared type = postgres \
         endpoint = 'pg.internal:5432/sales' secret = 'aws://lakespace/sales-reader'");
    assert!(a.carries_secret);
    assert_eq!(objects(&a), [o("connection", "shared", "create")]);
    assert!(!format!("{a:?}").contains("aws://lakespace/sales-reader"));
    assert!(!one("select 1").carries_secret);
}

/// Spans are byte ranges of the text as sent, without the `;`.
#[test]
fn spans_are_byte_ranges_of_the_script() {
    let sql = "select 1;\n  select 'é' as x ;  -- done\nbegin";
    let all = LakeSpaceParser::new().parse_with_spans(sql).unwrap();
    let texts: Vec<&str> = all.iter().map(|s| &sql[s.bytes.clone()]).collect();
    assert_eq!(texts, ["select 1", "select 'é' as x", "begin"]);
    assert_eq!(all[1].statement.position.line, 2);
    assert_eq!(all[1].statement.position.column, 3);
}

#[test]
fn worksheet_dispatch_recognizes_application_functions_in_expressions() {
    assert_eq!(
        one("SELECT ML_PREDICT(1)").worksheet_app_call,
        Some("ML_PREDICT")
    );
    assert_eq!(one("SELECT 'ML_PREDICT(1)'").worksheet_app_call, None);
    assert_eq!(
        one("SELECT catalog_fn.ml_predict(1)").worksheet_app_call,
        None
    );
}
