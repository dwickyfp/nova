//! Upstream regression gates and fuzzing.
//!
//! The golden file records, for each statement of the dialect study corpus,
//! what the pinned sqlparser produces with `LakeSpaceDialect` (statement kind,
//! display and an AST fingerprint) and what `LakeSpaceParser` plus the validator
//! decide. An sqlparser upgrade changes the file name and fails here until
//! the new output is reviewed and regenerated with
//! `LAKESPACE_UPDATE_GOLDEN=1 cargo test -p lakespace-sql --test it corpus::`.

use crate::support;

use std::fmt::Write as _;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::PathBuf;

use lakespace_sql::features::Phase;
use lakespace_sql::{LakeSpaceDialect, LakeSpaceError, ValidationContext, parse, validate};
use sqlparser::parser::Parser;

/// The sqlparser version the workspace pins (ADR-002 §6.1).
const PINNED_SQLPARSER: &str = "0.63.0";

fn crate_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

fn golden_path() -> PathBuf {
    crate_dir().join(format!(
        "conformance/parser-corpus.sqlparser-{PINNED_SQLPARSER}.tsv"
    ))
}

/// `(id, sql)` for each `-- @id` block of the study corpus.
fn corpus() -> Vec<(String, String)> {
    let text = support::read_doc("sql-dialect-evidence/parser-corpus.sql");
    let mut out: Vec<(String, String)> = Vec::new();
    for line in text.lines() {
        if let Some(id) = line.strip_prefix("-- @") {
            out.push((id.trim().to_owned(), String::new()));
        } else if let Some((_, sql)) = out.last_mut()
            && !line.trim().is_empty()
        {
            if !sql.is_empty() {
                sql.push('\n');
            }
            sql.push_str(line);
        }
    }
    assert!(out.len() > 100, "corpus has {} statements", out.len());
    out
}

/// FNV-1a over the AST's debug form: changes whenever the tree changes.
fn fingerprint(s: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.bytes() {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{h:016x}")
}

fn one_line(s: &str) -> String {
    s.replace(['\n', '\t'], " ")
}

fn lakespace_outcome(sql: &str) -> String {
    let ctx = ValidationContext {
        release: Phase::V1x,
        in_transaction: false,
    };
    let r = parse(sql).and_then(|stmts| {
        for s in &stmts {
            validate(s, &ctx)?;
        }
        Ok(stmts)
    });
    match r {
        Ok(stmts) => format!(
            "OK:{}",
            stmts
                .iter()
                .map(|s| s.statement.kind_name())
                .collect::<Vec<_>>()
                .join(",")
        ),
        Err(e) => format!("ERR:{}", e.code.as_str()),
    }
}

fn golden() -> String {
    let mut out = String::from("id\tupstream\tdisplay\tast\tlakespace\n");
    for (id, sql) in corpus() {
        let (upstream, display, ast) = match Parser::parse_sql(&LakeSpaceDialect::new(), &sql) {
            Ok(stmts) => {
                let kinds: Vec<String> = stmts
                    .iter()
                    .map(|s| {
                        format!("{s:?}")
                            .split(['(', ' ', '{'])
                            .next()
                            .unwrap_or_default()
                            .to_owned()
                    })
                    .collect();
                let display = stmts
                    .iter()
                    .map(|s| s.to_string())
                    .collect::<Vec<_>>()
                    .join("; ");
                (
                    format!("OK:{}", kinds.join(",")),
                    one_line(&display),
                    fingerprint(&format!("{stmts:?}")),
                )
            }
            Err(e) => (
                format!("ERR:{}", one_line(&e.to_string())),
                "-".into(),
                "-".into(),
            ),
        };
        writeln!(
            out,
            "{id}\t{upstream}\t{display}\t{ast}\t{}",
            lakespace_outcome(&sql)
        )
        .unwrap();
    }
    out
}

/// NSQL-PARSE-001: the corpus parses to the same AST and display on the
/// pinned sqlparser, and the LakeSpace outcome per statement is unchanged.
#[test]
fn nsql_parse_001_corpus_matches_golden() {
    let actual = golden();
    let path = golden_path();
    if std::env::var_os("LAKESPACE_UPDATE_GOLDEN").is_some() {
        std::fs::write(&path, &actual).expect("write golden");
        return;
    }
    let expected = std::fs::read_to_string(&path).unwrap_or_else(|_| {
        panic!(
            "{} is missing; review the corpus output and run with LAKESPACE_UPDATE_GOLDEN=1",
            path.display()
        )
    });
    let mut diffs = Vec::new();
    for (e, a) in expected.lines().zip(actual.lines()) {
        if e != a {
            diffs.push(format!("- {e}\n+ {a}"));
        }
    }
    assert_eq!(
        expected.lines().count(),
        actual.lines().count(),
        "corpus size changed"
    );
    assert!(
        diffs.is_empty(),
        "{} statements changed:\n{}",
        diffs.len(),
        diffs.join("\n")
    );
}

/// NSQL-PARSE-004: the lockfile resolves the pinned sqlparser, and its golden
/// corpus exists. An upgrade must change `PINNED_SQLPARSER`, regenerate the
/// corpus and pass the validator's exhaustive matches before it merges.
#[test]
fn nsql_parse_004_upgrade_gate() {
    let lock =
        std::fs::read_to_string(crate_dir().join("../../Cargo.lock")).expect("engine/Cargo.lock");
    let versions: Vec<&str> = lock
        .split("[[package]]")
        .filter(|p| p.contains("name = \"sqlparser\"\n"))
        .filter_map(|p| {
            p.lines()
                .find_map(|l| l.strip_prefix("version = \"")?.strip_suffix('"'))
        })
        .collect();
    assert_eq!(versions, [PINNED_SQLPARSER], "sqlparser in Cargo.lock");
    let manifest =
        std::fs::read_to_string(crate_dir().join("../../Cargo.toml")).expect("engine/Cargo.toml");
    assert!(
        manifest.contains(&format!("sqlparser = {{ version = \"={PINNED_SQLPARSER}\"")),
        "exact pin in engine/Cargo.toml"
    );
    assert!(
        golden_path().exists(),
        "golden corpus for {PINNED_SQLPARSER}"
    );
}

/// A small deterministic generator (xorshift64*).
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }

    fn below(&mut self, n: usize) -> usize {
        (self.next() % n.max(1) as u64) as usize
    }
}

const ALPHABET: &[&str] = &[
    "'",
    "\"",
    "/*",
    "*/",
    "--",
    "\n",
    "(",
    ")",
    "[",
    "]",
    "{",
    "}",
    ":",
    "::",
    ";",
    ",",
    ".",
    "!",
    "<",
    ">",
    "=",
    "$",
    "$$",
    "@",
    "?",
    "\\",
    " ",
    "0",
    "9e9",
    "a",
    "Z",
    "é",
    "lakespace$",
    " AS ARRAY(",
    " STRUCT(",
    " MAP(",
    " SELECT ",
    " AT (",
    " BEGIN ",
    " END ",
    " CASE ",
    " WHEN ",
    " BY NAME ",
    " EXCLUDE ",
    "=>",
    "-1",
    " DAYS ",
];

fn mutate(rng: &mut Rng, sql: &str) -> String {
    let chars: Vec<char> = sql.chars().collect();
    let mut out = String::with_capacity(sql.len() + 16);
    let at = rng.below(chars.len() + 1);
    let end = (at + rng.below(8)).min(chars.len());
    out.extend(&chars[..at]);
    match rng.below(4) {
        // Delete a span.
        0 => {}
        // Replace a span.
        1 => out.push_str(ALPHABET[rng.below(ALPHABET.len())]),
        // Insert before the span.
        2 => {
            out.push_str(ALPHABET[rng.below(ALPHABET.len())]);
            out.extend(&chars[at..end]);
        }
        // Duplicate the span.
        _ => {
            out.extend(&chars[at..end]);
            out.extend(&chars[at..end]);
        }
    }
    out.extend(&chars[end..]);
    out
}

fn check_error(sql: &str, e: &LakeSpaceError) {
    let p = e
        .position
        .unwrap_or_else(|| panic!("no position for {sql:?}: {e}"));
    assert!(p.line >= 1 && p.column >= 1, "{sql:?}: {e}");
}

/// NSQL-LEX-009: mutated input never panics and every error has a position.
#[test]
fn nsql_lex_009_fuzzed_input_never_panics() {
    let ctx = ValidationContext {
        release: Phase::V1x,
        in_transaction: false,
    };
    let mut seeds: Vec<String> = corpus().into_iter().map(|(_, s)| s).collect();
    seeds.extend(
        [
            "create table t (a ARRAY(STRUCT(x INT, y MAP(VARCHAR, DECIMAL(10,2)))) NOT NULL) partition by (day(a)) retention = 7 days",
            "create task t when stream s has data schedule = every 5 minutes as begin insert into a select 1; delete from b; end",
            "create row access policy p on (r varchar) as case when current_role() in (a, b) then true else false end",
            "select a::array(int), v:x.y[0], * exclude (b) from t qualify row_number() over (order by a) = 1",
            "copy into t from @st/in/x.csv format = (type = csv)",
        ]
        .map(String::from),
    );
    let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
    let rounds = 60;
    let mut errors = 0usize;
    for seed in &seeds {
        let mut sql = seed.clone();
        for _ in 0..rounds {
            sql = if rng.below(4) == 0 {
                mutate(&mut rng, seed)
            } else {
                mutate(&mut rng, &sql)
            };
            let result = catch_unwind(AssertUnwindSafe(|| {
                parse(&sql).and_then(|stmts| {
                    for s in &stmts {
                        validate(s, &ctx)?;
                        let _ = s.to_sql();
                    }
                    Ok(())
                })
            }));
            match result {
                Err(_) => panic!("panic on input {sql:?}"),
                Ok(Err(e)) => {
                    errors += 1;
                    check_error(&sql, &e);
                }
                Ok(Ok(())) => {}
            }
        }
    }
    assert!(
        errors > seeds.len() * rounds / 4,
        "the mutator produced too few errors ({errors})"
    );
    // Inputs that exceed nesting limits fail with a position, not a crash.
    for sql in [
        format!("select 1::{}int{}", "array(".repeat(5000), ")".repeat(5000)),
        format!("{}select 1", "explain ".repeat(5000)),
        format!("select {}1{}", "(".repeat(5000), ")".repeat(5000)),
        format!("select {}", "-".repeat(5000)),
        "\u{0}".repeat(10),
        String::new(),
    ] {
        match parse(&sql) {
            Ok(stmts) => stmts.iter().for_each(|s| drop(validate(s, &ctx))),
            Err(e) => check_error(&sql, &e),
        }
    }
}
