//! The conformance registry `conformance/registry.tsv` is the machine-readable
//! status of every ADR-002 conformance ID:
//!
//! - `pass`: the whole case passes in the cited SQL or gateway test
//!   (`gateway:<file>` for a file under the gateway crate's `tests/it/`);
//! - `frontend`: the frontend half passes (parse, validation, error); the rest
//!   needs the engine and is not claimed;
//! - `pending`: not implemented.
//!
//! `closes` names the lane and wave that finishes an ID that is not `pass`
//! (`A-W1` is Lane A, wave 1; `A-P2` is a phase-2 item of Lane A); a `pass`
//! row has `-`. Lane A is SQL and compute, Lane B storage and the Iceberg
//! write path, Lane C policy and governance.
//!
//! This test keeps the registry identical to `grammar/conformance.md`, checks
//! that every claimed ID is named in its evidence file, that no test names a
//! pending ID, and prints coverage per family (`--nocapture`).

use crate::support;

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

struct Entry {
    id: String,
    phase: String,
    status: String,
    evidence: String,
    closes: String,
}

fn crate_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

fn registry() -> Vec<Entry> {
    let text = std::fs::read_to_string(crate_dir().join("conformance/registry.tsv")).unwrap();
    let mut lines = text.lines();
    assert_eq!(lines.next(), Some("id\tphase\tstatus\tevidence\tcloses"));
    lines
        .map(|l| {
            let c: Vec<_> = l.split('\t').collect();
            assert_eq!(c.len(), 5, "bad registry line {l:?}");
            Entry {
                id: c[0].into(),
                phase: c[1].into(),
                status: c[2].into(),
                evidence: c[3].into(),
                closes: c[4].into(),
            }
        })
        .collect()
}

fn family(id: &str) -> &str {
    id.rsplit_once('-').map(|(f, _)| f).unwrap()
}

/// Every `NSQL-*-NNN` mentioned in the crate's test and source files.
fn ids_named_in_code() -> BTreeMap<String, BTreeSet<String>> {
    let mut out: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for dir in ["tests", "src"] {
        let mut stack = vec![crate_dir().join(dir)];
        while let Some(d) = stack.pop() {
            for e in std::fs::read_dir(&d).unwrap() {
                let p = e.unwrap().path();
                if p.is_dir() {
                    stack.push(p);
                    continue;
                }
                if p.file_name()
                    .is_some_and(|n| n == "conformance_registry.rs")
                {
                    continue;
                }
                let text = std::fs::read_to_string(&p).unwrap();
                let rel = p
                    .strip_prefix(crate_dir())
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/");
                for (i, _) in text.match_indices("NSQL-") {
                    let id: String = text[i..]
                        .chars()
                        .take_while(|c| c.is_ascii_alphanumeric() || *c == '-')
                        .collect();
                    out.entry(id).or_default().insert(rel.clone());
                }
            }
        }
    }
    out
}

#[test]
fn registry_matches_the_adr_002_id_list() {
    let doc = support::read_doc("grammar/conformance.md");
    let doc_ids: Vec<(String, String)> = support::table_rows(&doc, |c| c.starts_with("NSQL-"))
        .into_iter()
        .map(|r| (r[0].to_owned(), r[1].to_owned()))
        .collect();
    let reg: Vec<(String, String)> = registry().into_iter().map(|e| (e.id, e.phase)).collect();
    assert_eq!(
        reg, doc_ids,
        "registry.tsv must list the IDs of grammar/conformance.md in order"
    );
}

#[test]
fn claims_are_backed_and_tests_name_only_claimed_ids() {
    let named = ids_named_in_code();
    let reg = registry();
    let known: BTreeSet<_> = reg.iter().map(|e| e.id.clone()).collect();
    for (id, files) in &named {
        assert!(
            known.contains(id),
            "{id} in {files:?} is not an ADR-002 conformance ID"
        );
    }
    for e in &reg {
        match e.status.as_str() {
            "pass" | "frontend" => {
                // Evidence in another crate of the workspace: `gateway:<file>`
                // or `../<crate>/tests/it/<file>`.
                let sibling = e
                    .evidence
                    .strip_prefix(GATEWAY_EVIDENCE)
                    .map(|file| format!("../lakespace-gateway/tests/it/{file}"))
                    .or_else(|| {
                        e.evidence
                            .starts_with("../lakespace-")
                            .then(|| e.evidence.clone())
                            .filter(|path| path.contains("/tests/it/"))
                    });
                let backed = if let Some(path) = sibling {
                    let text = std::fs::read_to_string(crate_dir().join(&path)).unwrap();
                    text.split(|c: char| !c.is_ascii_alphanumeric() && c != '-')
                        .any(|id| id == e.id)
                } else {
                    named.get(&e.id).is_some_and(|f| f.contains(&e.evidence))
                };
                assert!(
                    backed,
                    "{} is {} but {} does not name it",
                    e.id, e.status, e.evidence
                );
            }
            "pending" => {
                assert_eq!(e.evidence, "-", "{} is pending but lists evidence", e.id);
                assert!(
                    !named.contains_key(&e.id),
                    "{} is named in {:?} but marked pending",
                    e.id,
                    named[&e.id]
                );
            }
            other => panic!("{}: unknown status {other}", e.id),
        }
    }
}

/// Evidence in the gateway crate's integration tests: `gateway:<file>` names
/// `tests/it/<file>` of the gateway crate. Older rows spell the relative path.
const GATEWAY_EVIDENCE: &str = "gateway:";

/// `A-W1`..`C-W5` or `A-P2`.
fn is_closer(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 4
        && matches!(b[0], b'A' | b'B' | b'C')
        && b[1] == b'-'
        && matches!((b[2], b[3]), (b'W', b'1'..=b'5') | (b'P', b'2'))
}

#[test]
fn every_unfinished_id_names_its_closing_wave() {
    for e in registry() {
        if e.status == "pass" {
            assert_eq!(e.closes, "-", "{} passes but names a closing wave", e.id);
        } else {
            assert!(
                is_closer(&e.closes),
                "{} is {} and needs a closing lane and wave, not {:?}",
                e.id,
                e.status,
                e.closes
            );
        }
    }
}

#[test]
fn coverage_report() {
    let mut by_family: BTreeMap<String, [usize; 3]> = BTreeMap::new();
    for e in registry() {
        let slot = by_family.entry(family(&e.id).to_owned()).or_default();
        match e.status.as_str() {
            "pass" => slot[0] += 1,
            "frontend" => slot[1] += 1,
            _ => slot[2] += 1,
        }
    }
    println!(
        "{:<12} {:>5} {:>9} {:>8} {:>6}",
        "family", "pass", "frontend", "pending", "total"
    );
    let mut total = [0usize; 3];
    for (f, c) in &by_family {
        println!(
            "{:<12} {:>5} {:>9} {:>8} {:>6}",
            f,
            c[0],
            c[1],
            c[2],
            c.iter().sum::<usize>()
        );
        for i in 0..3 {
            total[i] += c[i];
        }
    }
    println!(
        "{:<12} {:>5} {:>9} {:>8} {:>6}",
        "all",
        total[0],
        total[1],
        total[2],
        total.iter().sum::<usize>()
    );
    let mut by_closer: BTreeMap<String, usize> = BTreeMap::new();
    for e in registry().into_iter().filter(|e| e.status != "pass") {
        *by_closer.entry(e.closes).or_default() += 1;
    }
    for (closer, n) in &by_closer {
        println!("closes {closer}: {n}");
    }
}
