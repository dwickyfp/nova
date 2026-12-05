//! The `lakespace-migrate` binary: exit codes and what it prints.

use std::process::Command;

use serde_json::json;

fn run(args: &[&str]) -> (i32, String, String) {
    let out = Command::new(env!("CARGO_BIN_EXE_lakespace-migrate"))
        .args(args)
        .output()
        .unwrap();
    (
        out.status.code().unwrap(),
        String::from_utf8(out.stdout).unwrap(),
        String::from_utf8(out.stderr).unwrap(),
    )
}

#[test]
fn exit_codes_follow_the_result() {
    let dir = tempfile::tempdir().unwrap();
    let export = dir.path().join("export");
    std::fs::create_dir_all(export.join("sales")).unwrap();
    let write = |ddl: &str| {
        std::fs::write(export.join("sales/t.sql"), ddl).unwrap();
        let manifest = json!({"format": "lakespace-starrocks-export/1", "tables": [
            {"database": "sales", "table": "t", "rows": 0, "ddl": "sales/t.sql", "files": []}
        ]});
        std::fs::write(export.join("manifest.json"), manifest.to_string()).unwrap();
    };
    let e = export.to_str().unwrap();

    write("CREATE TABLE `t` (`id` bigint(20) NOT NULL) ENGINE=OLAP DUPLICATE KEY(`id`)");
    let (code, out, _) = run(&["plan", "--export", e]);
    assert_eq!(code, 0, "{out}");
    let report: serde_json::Value = serde_json::from_str(&out).unwrap();
    assert_eq!(report["result"], "EXACT");

    write("CREATE TABLE `t` (`id` largeint(40) NOT NULL) ENGINE=OLAP DUPLICATE KEY(`id`)");
    let (code, out, _) = run(&["plan", "--export", e]);
    assert_eq!(code, 2, "{out}");

    let (code, _, err) = run(&["plan"]);
    assert_eq!(code, 1);
    assert!(err.contains("--export is required"), "{err}");
    let (code, _, err) = run(&["plan", "--export", e, "--force"]);
    assert_eq!(code, 1);
    assert!(err.contains("unknown argument --force"), "{err}");
}

#[test]
fn a_bad_targets_file_is_refused_without_echoing_it() {
    let dir = tempfile::tempdir().unwrap();
    let export = dir.path().join("export");
    std::fs::create_dir_all(&export).unwrap();
    std::fs::write(
        export.join("manifest.json"),
        json!({"format": "lakespace-starrocks-export/1", "tables": []}).to_string(),
    )
    .unwrap();
    let targets = dir.path().join("targets.json");
    // A credential of the wrong type would be quoted by a plain parse error.
    std::fs::write(
        &targets,
        r#"{"catalog": {"name": "lake", "iceberg": {"uri": "http://polaris", "warehouse": "w",
            "credential": ["reader:hunter2-secret"], "lake_root": "s3://b/w"}}, "tables": []}"#,
    )
    .unwrap();
    let (code, out, err) = run(&[
        "verify",
        "--export",
        export.to_str().unwrap(),
        "--targets",
        targets.to_str().unwrap(),
    ]);
    assert_eq!(code, 1);
    assert!(err.contains("targets file is not valid at line"), "{err}");
    assert!(
        !err.contains("hunter2") && !out.contains("hunter2"),
        "{err}{out}"
    );
}
