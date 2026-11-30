//! The `nova-gateway` process end to end: it reads its configuration file,
//! serves Flight SQL with the configured tables under the static policy,
//! stops on SIGTERM, and refuses to start on a configuration it cannot
//! apply.

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;

use arrow::array::{Int32Array, RecordBatch, StringArray};
use arrow::datatypes::{DataType, Field, Schema};
use arrow::util::display::{ArrayFormatter, FormatOptions};
use arrow_flight::sql::client::FlightSqlServiceClient;
use datafusion::parquet::arrow::ArrowWriter;
use futures::TryStreamExt;
use sha2::{Digest, Sha256};
use tonic::Code;
use tonic::transport::Channel;

fn dir() -> PathBuf {
    let d = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../target/test-evidence/nova-gateway-binary")
        .join(uuid::Uuid::new_v4().simple().to_string());
    std::fs::create_dir_all(&d).unwrap();
    d.canonicalize().unwrap()
}

/// `emp(dept, name, salary)`: eng/ana/300, eng/bo/200, ops/cy/100.
fn write_emp(path: &Path) {
    let schema = Arc::new(Schema::new(vec![
        Field::new("dept", DataType::Utf8, false),
        Field::new("name", DataType::Utf8, false),
        Field::new("salary", DataType::Int32, false),
    ]));
    let batch = RecordBatch::try_new(
        schema.clone(),
        vec![
            Arc::new(StringArray::from(vec!["eng", "eng", "ops"])),
            Arc::new(StringArray::from(vec!["ana", "bo", "cy"])),
            Arc::new(Int32Array::from(vec![300, 200, 100])),
        ],
    )
    .unwrap();
    let mut w = ArrowWriter::try_new(std::fs::File::create(path).unwrap(), schema, None).unwrap();
    w.write(&batch).unwrap();
    w.close().unwrap();
}

fn password_hash(salt: &str, password: &str) -> String {
    let mut h = Sha256::new();
    h.update(
        (0..salt.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&salt[i..i + 2], 16).unwrap())
            .collect::<Vec<_>>(),
    );
    h.update(password.as_bytes());
    format!("{:x}", h.finalize())
}

/// alice may use analyst (eng rows, salary hidden) and auditor (names
/// masked); bob's role reader has no grant on emp.
fn config(dir: &Path, listen: &str, row_filter: &str) -> PathBuf {
    let emp = dir.join("emp.parquet");
    write_emp(&emp);
    let text = serde_json::json!({
        "listen": listen,
        "tables": [{"name": "nova.public.emp", "parquet": emp}],
        "users": [
            {"name": "alice", "salt": "0a0b", "password_sha256": password_hash("0a0b", "alice-pw"),
             "default_role": "analyst", "roles": ["analyst", "auditor"]},
            {"name": "bob", "salt": "0c0d", "password_sha256": password_hash("0c0d", "bob-pw"),
             "default_role": "reader", "roles": ["reader"]}
        ],
        "roles": [
            {"name": "analyst", "grants": [{"table": "nova.public.emp",
              "row_filter": row_filter, "masks": {"salary": "NULL"}}]},
            {"name": "auditor", "grants": [{"table": "nova.public.emp",
              "masks": {"name": "'***'"}}]},
            {"name": "reader", "grants": []}
        ]
    });
    let path = dir.join("gateway.json");
    std::fs::write(&path, text.to_string()).unwrap();
    path
}

/// Starts the binary; returns it and the address it listens on.
fn start(config: &Path) -> (Child, String) {
    let mut child = Command::new(env!("CARGO_BIN_EXE_nova-gateway"))
        .arg("--config")
        .arg(config)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let address = line
        .trim()
        .strip_prefix("nova-gateway listening on ")
        .unwrap_or_else(|| panic!("unexpected first line: {line:?}"))
        .to_owned();
    (child, address)
}

/// Waits up to 20 seconds for the process to exit; kills it and fails
/// otherwise, so a shutdown that hangs fails the test instead of hanging it.
fn exited(child: &mut Child) -> std::process::ExitStatus {
    for _ in 0..200 {
        if let Some(status) = child.try_wait().unwrap() {
            return status;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    child.kill().ok();
    panic!("nova-gateway did not stop on SIGTERM");
}

/// Runs the binary to its exit; returns its status code and stderr.
fn refused(config: &Path) -> (Option<i32>, String) {
    let out = Command::new(env!("CARGO_BIN_EXE_nova-gateway"))
        .arg("--config")
        .arg(config)
        .output()
        .unwrap();
    assert!(out.stdout.is_empty(), "it must not listen");
    (
        out.status.code(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    )
}

fn rows(batches: &[RecordBatch]) -> Vec<String> {
    let options = FormatOptions::default().with_null("NULL");
    let mut out = vec![];
    for b in batches {
        let fmts: Vec<_> = b
            .columns()
            .iter()
            .map(|c| ArrayFormatter::try_new(c.as_ref(), &options).unwrap())
            .collect();
        for r in 0..b.num_rows() {
            out.push(
                fmts.iter()
                    .map(|f| f.value(r).to_string())
                    .collect::<Vec<_>>()
                    .join("|"),
            );
        }
    }
    out
}

async fn query(c: &mut FlightSqlServiceClient<Channel>, sql: &str) -> Result<Vec<String>, Code> {
    let info = c.execute(sql.into(), None).await.map_err(code)?;
    let ticket = info.endpoint[0].ticket.clone().unwrap();
    let batches: Vec<RecordBatch> = c
        .do_get(ticket)
        .await
        .map_err(code)?
        .try_collect()
        .await
        .map_err(code)?;
    Ok(rows(&batches))
}

fn code(e: arrow_flight::error::FlightError) -> Code {
    match e {
        arrow_flight::error::FlightError::Tonic(s) => s.code(),
        _ => Code::Unknown,
    }
}

#[test]
fn serves_the_configured_tables_under_the_static_policy() {
    let dir = dir();
    let (mut child, address) = start(&config(&dir, "127.0.0.1:0", "dept = 'eng'"));
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    rt.block_on(async {
        let channel = Channel::from_shared(format!("http://{address}"))
            .unwrap()
            .connect()
            .await
            .unwrap();

        let mut alice = FlightSqlServiceClient::new(channel.clone());
        alice.handshake("alice", "alice-pw").await.unwrap();
        // The analyst policy applies whatever the name is written as.
        for name in ["emp", "public.emp", "nova.public.emp"] {
            assert_eq!(
                query(
                    &mut alice,
                    &format!("select name, salary from {name} order by name")
                )
                .await,
                Ok(vec!["ana|NULL".into(), "bo|NULL".into()]),
                "{name}"
            );
        }
        alice
            .execute_update("use role auditor".into(), None)
            .await
            .unwrap();
        assert_eq!(
            query(&mut alice, "select name, salary from emp order by salary").await,
            Ok(vec!["***|100".into(), "***|200".into(), "***|300".into()])
        );

        // bob's role has no grant on emp.
        let mut bob = FlightSqlServiceClient::new(channel.clone());
        bob.handshake("bob", "bob-pw").await.unwrap();
        assert_eq!(
            query(&mut bob, "select count(*) from emp").await,
            Err(Code::PermissionDenied)
        );
        assert!(
            bob.execute_update("use role analyst".into(), None)
                .await
                .is_err()
        );

        // A wrong password does not sign in.
        let mut eve = FlightSqlServiceClient::new(channel.clone());
        assert!(eve.handshake("alice", "wrong").await.is_err());
        assert!(eve.handshake("nobody", "alice-pw").await.is_err());
    });

    // SIGTERM stops it cleanly once its clients have gone.
    drop(rt);
    let pid = child.id().to_string();
    assert!(
        Command::new("kill")
            .args(["-TERM", &pid])
            .status()
            .unwrap()
            .success()
    );
    assert!(exited(&mut child).success());
    std::fs::remove_dir_all(&dir).ok();
}

#[test]
fn a_configuration_it_cannot_apply_stops_it_before_it_listens() {
    let dir = dir();
    // Plain text off loopback.
    let (code, err) = refused(&config(&dir, "0.0.0.0:0", "dept = 'eng'"));
    assert_eq!(code, Some(2));
    assert!(err.contains("needs TLS"), "{err}");
    // A row filter that does not compile.
    let (code, err) = refused(&config(&dir, "127.0.0.1:0", "no_such_column = 1"));
    assert_eq!(code, Some(2));
    assert!(err.contains("row filter of role analyst"), "{err}");
    // A missing file says so without echoing anything from it.
    let (code, err) = refused(&dir.join("missing.json"));
    assert_eq!(code, Some(2));
    assert!(err.contains("cannot be read"), "{err}");
    std::fs::remove_dir_all(&dir).ok();
}
