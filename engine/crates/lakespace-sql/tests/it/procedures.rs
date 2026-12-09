//! `CALL SYSTEM$<procedure>(...)` (ddl.md §12): the system procedures the
//! LakeSpace app answers. The parser checks each signature; the session
//! refuses to run one itself, and the analysis says what a call changes.

use lakespace_sql::analyze::analyze;
use lakespace_sql::ast::{CallArgument, Statement, SystemProcedure};
use lakespace_sql::{ErrorCode, LakeSpaceParser};

fn call(sql: &str) -> lakespace_sql::ast::Call {
    match LakeSpaceParser::new().parse_one(sql).unwrap().statement {
        Statement::Call(c) => c,
        other => panic!("{sql}: {other:?}"),
    }
}

fn refused(sql: &str) -> lakespace_sql::LakeSpaceError {
    LakeSpaceParser::new().parse_one(sql).unwrap_err()
}

#[test]
fn a_create_from_ossie_yaml_parses_and_prints() {
    let c = call(
        "call system$create_semantic_view_from_ossie_yaml('sales.public', $$version: \"0.1.1\"\nsemantic_model: []$$)",
    );
    assert_eq!(
        c.procedure,
        SystemProcedure::CreateSemanticViewFromOssieYaml
    );
    assert_eq!(
        c.arguments,
        vec![
            CallArgument::String("sales.public".into()),
            CallArgument::String("version: \"0.1.1\"\nsemantic_model: []".into()),
        ]
    );
    let checked = call(
        "CALL SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML('sales.public', 'name: ''x''', TRUE)",
    );
    assert_eq!(
        Statement::Call(checked.clone()).to_string(),
        "CALL SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML('sales.public', 'name: ''x''', TRUE)"
    );
    assert!(checked.changes_nothing());
    assert!(!c.changes_nothing());
    // The printed form parses back to the same call.
    let again = call(&Statement::Call(checked.clone()).to_string());
    assert_eq!(again, checked);
}

#[test]
fn a_read_of_ossie_yaml_parses() {
    let c = call("CALL SYSTEM$READ_OSSIE_YAML_FROM_SEMANTIC_VIEW('sales.public.orders')");
    assert_eq!(c.procedure, SystemProcedure::ReadOssieYamlFromSemanticView);
    assert!(c.changes_nothing());
}

#[test]
fn a_wrong_signature_is_refused_at_the_argument() {
    for sql in [
        "CALL SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML('sales.public')",
        "CALL SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML('a.b', 'y', TRUE, FALSE)",
        "CALL SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML('a.b', TRUE)",
        "CALL SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML('a.b', 'y', 'yes')",
        "CALL SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML('a.b', 1)",
        "CALL SYSTEM$READ_OSSIE_YAML_FROM_SEMANTIC_VIEW()",
        "CALL SYSTEM$READ_OSSIE_YAML_FROM_SEMANTIC_VIEW('a.b.c'",
    ] {
        assert_eq!(refused(sql).code, ErrorCode::SyntaxError, "{sql}");
    }
    let e = refused("CALL SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML('a.b')");
    assert!(e.message.contains("takes 2 arguments"), "{e}");
}

#[test]
fn only_system_procedures_are_callable() {
    for sql in [
        "CALL my_procedure()",
        "CALL SYSTEM$WAIT(1)",
        "CALL \"SYSTEM$READ\"('x')",
    ] {
        let e = refused(sql);
        assert_eq!(e.code, ErrorCode::FeatureUnsupported, "{sql}");
        assert!(
            e.hint
                .as_deref()
                .is_some_and(|h| h.contains("SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML")),
            "{sql}: {e:?}"
        );
    }
}

#[test]
fn the_analysis_says_what_a_call_changes() {
    let parsed = |sql: &str| LakeSpaceParser::new().parse_one(sql).unwrap().statement;
    let create = analyze(
        &parsed("CALL SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML('a.b', 'y')"),
        "lakespace",
        "public",
    );
    assert_eq!(create.kind, "call");
    assert!(create.effects.changes_schema);
    assert!(create.effects.mutates());
    let check = analyze(
        &parsed("CALL SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML('a.b', 'y', TRUE)"),
        "lakespace",
        "public",
    );
    assert!(!check.effects.mutates());
    let read = analyze(
        &parsed("CALL SYSTEM$READ_OSSIE_YAML_FROM_SEMANTIC_VIEW('a.b.c')"),
        "lakespace",
        "public",
    );
    assert!(!read.effects.mutates());
    assert!(read.read_only());
}

#[test]
fn create_semantic_view_is_a_schema_privilege() {
    let sql = "GRANT CREATE SEMANTIC VIEW ON SCHEMA sales.public TO ROLE analyst";
    let s = LakeSpaceParser::new().parse_one(sql).unwrap();
    assert_eq!(s.statement.to_string(), sql);
    let e = refused("GRANT CREATE SEMANTIC VIEW ON DATABASE sales TO ROLE analyst");
    assert_eq!(e.code, ErrorCode::InvalidProperty);
}
