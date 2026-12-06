//! The assistant's packaged LakeSpace grammar reference
//! (`backend/app/modules/assistant/lakespace_grammar.ebnf`, generated from
//! `docs/architecture/native-engine/grammar`) matches this parser (W5 R11).
//!
//! The backend keeps the reference equal to the docs
//! (`test_lakespace_grammar_reference_matches_the_docs`); this test keeps the
//! object kinds it lists equal to the ones the parser knows, so the assistant
//! is not told about a kind the gateway lacks or left without one it has.

use std::path::PathBuf;

use lakespace_sql::ast::ObjectKind;
use lakespace_sql::{ErrorCode, LakeSpaceParser};

fn reference() -> String {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../backend/app/modules/assistant/lakespace_grammar.ebnf");
    std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

/// The alternatives of the `kind` production, each as its keywords.
fn reference_kinds(text: &str) -> Vec<String> {
    let entry = text
        .split("\n\n")
        .find(|e| e.lines().any(|l| l.starts_with("kind ::=")))
        .expect("the reference has a `kind` production");
    let body: String = entry
        .lines()
        .filter(|l| !l.trim_start().starts_with("--"))
        .map(|l| l.split(" --").next().unwrap())
        .collect::<Vec<_>>()
        .join(" ");
    let (_, alternatives) = body.split_once("::=").unwrap();
    alternatives
        .split('|')
        .map(|a| a.split_whitespace().collect::<Vec<_>>().join(" "))
        .collect()
}

#[test]
fn the_reference_lists_the_parsers_object_kinds() {
    let listed = reference_kinds(&reference());
    let mut b: Vec<String> = ObjectKind::ALL
        .iter()
        .map(|k| k.keywords().join(" "))
        .collect();
    let mut a = listed.clone();
    a.sort();
    b.sort();
    assert_eq!(
        a, b,
        "the `kind` production in ddl.md differs from ObjectKind::ALL"
    );
    // Every listed kind is a name the parser reads in an object statement; a
    // kind reserved for a later phase is recognised and refused as such.
    for kind in &listed {
        let sql = format!("DROP {kind} IF EXISTS reference_probe");
        if let Err(e) = LakeSpaceParser::new().parse(&sql) {
            assert_eq!(e.code, ErrorCode::FeatureUnsupported, "{sql}: {e}");
        }
    }
}
