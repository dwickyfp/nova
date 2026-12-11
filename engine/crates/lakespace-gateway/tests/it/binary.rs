//! The `lakespace-gateway` process end to end: it reads its configuration file,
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
use arrow_flight::sql::{CommandGetDbSchemas, CommandGetTables};
use arrow_flight::{Action, CancelFlightInfoRequest, CancelFlightInfoResult, CancelStatus};
use datafusion::parquet::arrow::ArrowWriter;
use futures::TryStreamExt;
use prost::Message;
use sha2::{Digest, Sha256};
use tonic::Code;
use tonic::transport::Channel;

mod changes;
mod ctas;
mod distributed;
mod dynamic_incremental_policy;
mod internal_databases;
mod joined_change;
mod merge_authorization;
mod merge_recovery;
mod read_only;
mod row_change;
mod spark_connect;
mod transaction_rows;
mod transaction_stream;
mod transactions;
mod types;

fn dir() -> PathBuf {
    let d = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../target/test-evidence/lakespace-gateway-binary")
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
/// masked, and `lakespace.hr.pay`); bob's role reader has no grant at all.
fn config(dir: &Path, listen: &str, row_filter: &str) -> PathBuf {
    let emp = dir.join("emp.parquet");
    write_emp(&emp);
    let text = serde_json::json!({
        "listen": listen,
        "tables": [{"name": "lakespace.public.emp", "parquet": emp},
                   {"name": "lakespace.hr.pay", "parquet": emp}],
        "users": [
            {"name": "alice", "salt": "0a0b", "password_sha256": password_hash("0a0b", "alice-pw"),
             "default_role": "analyst", "roles": ["analyst", "auditor"]},
            {"name": "bob", "salt": "0c0d", "password_sha256": password_hash("0c0d", "bob-pw"),
             "default_role": "reader", "roles": ["reader"]}
        ],
        "roles": [
            {"name": "analyst", "grants": [{"table": "lakespace.public.emp",
              "row_filter": row_filter, "masks": {"salary": "NULL"}}]},
            {"name": "auditor", "grants": [{"table": "lakespace.public.emp",
              "masks": {"name": "'***'"}}, {"table": "lakespace.hr.pay"}]},
            {"name": "reader", "grants": []}
        ]
    });
    let path = dir.join("gateway.json");
    std::fs::write(&path, text.to_string()).unwrap();
    path
}

/// A started gateway. Dropping it kills and reaps the process, so a test
/// that fails part-way never leaves a gateway holding the stack's locks.
struct Gateway {
    child: Child,
    stderr: Option<std::thread::JoinHandle<std::io::Result<String>>>,
}

impl Gateway {
    /// Read after the child exits. The reader drains audit output during
    /// execution so a full OS pipe cannot block a query or shutdown.
    fn take_stderr(&mut self) -> String {
        self.stderr.take().unwrap().join().unwrap().unwrap()
    }
}

impl std::ops::Deref for Gateway {
    type Target = Child;
    fn deref(&self) -> &Child {
        &self.child
    }
}

impl std::ops::DerefMut for Gateway {
    fn deref_mut(&mut self) -> &mut Child {
        &mut self.child
    }
}

impl Drop for Gateway {
    fn drop(&mut self) {
        if matches!(self.child.try_wait(), Ok(None)) {
            self.child.kill().ok();
        }
        self.child.wait().ok();
        if let Some(reader) = self.stderr.take() {
            let _ = reader.join();
        }
    }
}

/// Starts the binary; returns it and the address it listens on.
fn start(config: &Path) -> (Gateway, String) {
    let (child, address, _) = start_lines(config);
    (child, address)
}

/// Starts the binary; returns it, the address it listens on and the lines
/// it printed before that one.
fn start_lines(config: &Path) -> (Gateway, String, Vec<String>) {
    let mut process = Command::new(env!("CARGO_BIN_EXE_lakespace-gateway"))
        .arg("--config")
        .arg(config)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let stderr = process.stderr.take().unwrap();
    let mut child = Gateway {
        child: process,
        stderr: Some(std::thread::spawn(move || std::io::read_to_string(stderr))),
    };
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let mut before = vec![];
    loop {
        let mut line = String::new();
        if stdout.read_line(&mut line).unwrap() == 0 {
            let stderr = child.stderr.take().map(|t| t.join());
            panic!("it stopped: {before:?}; stderr: {stderr:?}");
        }
        match line.trim().strip_prefix("lakespace-gateway listening on ") {
            Some(address) => return (child, address.to_owned(), before),
            None => before.push(line.trim().to_owned()),
        }
    }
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
    panic!("lakespace-gateway did not stop on SIGTERM");
}

/// Runs the binary to its exit; returns its status code and stderr.
fn refused(config: &Path) -> (Option<i32>, String) {
    let out = Command::new(env!("CARGO_BIN_EXE_lakespace-gateway"))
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

/// The static policy binds each grant's row filter and masks to the
/// columns they read, and `ALTER TABLE`'s guard sees those columns under
/// every role; a plain grant binds nothing.
#[tokio::test]
async fn a_static_policy_is_bound_to_the_columns_it_reads() {
    use datafusion::common::TableReference;
    let dir = dir();
    let path = config(&dir, "127.0.0.1:0", "dept = 'eng'");
    let text = std::fs::read_to_string(&path).unwrap();
    let parsed = lakespace_gateway::config::GatewayConfig::parse(&text).unwrap();
    let built = lakespace_gateway::static_policy::build(&parsed, &text)
        .await
        .unwrap();
    let emp = TableReference::full("lakespace", "public", "emp");
    let names = |role: &str| -> Vec<String> {
        built
            .policy
            .table_policy(&emp, role)
            .unwrap()
            .bound
            .into_iter()
            .map(|b| b.name)
            .collect()
    };
    assert_eq!(names("analyst"), ["dept", "salary"]);
    assert_eq!(names("auditor"), ["name"]);
    assert_eq!(
        built.policy.bound_columns(&emp).unwrap(),
        ["dept", "name", "salary"]
    );
    let pay = TableReference::full("lakespace", "hr", "pay");
    assert!(built.policy.bound_columns(&pay).unwrap().is_empty());
    assert!(
        built
            .policy
            .table_policy(&pay, "auditor")
            .unwrap()
            .bound
            .is_empty()
    );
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
        for name in ["emp", "public.emp", "lakespace.public.emp"] {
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

/// Every row of a listing's result, read through its ticket.
async fn listing(
    c: &mut FlightSqlServiceClient<Channel>,
    info: Result<arrow_flight::FlightInfo, arrow_flight::error::FlightError>,
) -> Result<Vec<RecordBatch>, Code> {
    let info = info.map_err(code)?;
    let ticket = info.endpoint[0].ticket.clone().unwrap();
    c.do_get(ticket)
        .await
        .map_err(code)?
        .try_collect()
        .await
        .map_err(code)
}

async fn catalogs(c: &mut FlightSqlServiceClient<Channel>) -> Result<Vec<String>, Code> {
    let info = c.get_catalogs().await;
    Ok(rows(&listing(c, info).await?))
}

async fn schemas(c: &mut FlightSqlServiceClient<Channel>) -> Result<Vec<String>, Code> {
    let info = c.get_db_schemas(CommandGetDbSchemas::default()).await;
    Ok(rows(&listing(c, info).await?))
}

/// `catalog.schema.table type` and, with `include_schema`, the columns as
/// `name:type:nullable`.
async fn tables(
    c: &mut FlightSqlServiceClient<Channel>,
    include_schema: bool,
) -> Result<Vec<String>, Code> {
    let info = c
        .get_tables(CommandGetTables {
            include_schema,
            ..Default::default()
        })
        .await;
    let batches = listing(c, info).await?;
    let mut out = vec![];
    for b in &batches {
        let text = |i: usize, r: usize| {
            b.column(i)
                .as_any()
                .downcast_ref::<StringArray>()
                .unwrap()
                .value(r)
                .to_owned()
        };
        for r in 0..b.num_rows() {
            let mut line = format!(
                "{}.{}.{} {}",
                text(0, r),
                text(1, r),
                text(2, r),
                text(3, r)
            );
            if include_schema {
                let bytes = b
                    .column(4)
                    .as_any()
                    .downcast_ref::<arrow::array::BinaryArray>()
                    .unwrap()
                    .value(r);
                let schema = arrow::ipc::convert::try_schema_from_ipc_buffer(bytes).unwrap();
                for f in schema.fields() {
                    line += &format!(" {}:{}:{}", f.name(), f.data_type(), f.is_nullable());
                }
            }
            out.push(line);
        }
    }
    Ok(out)
}

#[test]
fn catalog_listings_show_what_the_active_role_may_read() {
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

        // Signed out, nothing is listed.
        let mut anonymous = FlightSqlServiceClient::new(channel.clone());
        assert_eq!(catalogs(&mut anonymous).await, Err(Code::Unauthenticated));

        let mut alice = FlightSqlServiceClient::new(channel.clone());
        alice.handshake("alice", "alice-pw").await.unwrap();
        assert_eq!(catalogs(&mut alice).await, Ok(vec!["lakespace".into()]));
        assert_eq!(
            schemas(&mut alice).await,
            Ok(vec!["lakespace|public".into()])
        );
        assert_eq!(
            tables(&mut alice, false).await,
            Ok(vec!["lakespace.public.emp TABLE".into()])
        );
        // The schema is the one a read returns: salary is masked to NULL.
        let read = alice
            .execute("select * from lakespace.public.emp".into(), None)
            .await
            .unwrap()
            .try_decode_schema()
            .unwrap();
        let mut expected = "lakespace.public.emp TABLE".to_owned();
        for f in read.fields() {
            expected += &format!(" {}:{}:{}", f.name(), f.data_type(), f.is_nullable());
        }
        assert!(expected.ends_with(" salary:Int32:true"), "{expected}");
        assert_eq!(tables(&mut alice, true).await, Ok(vec![expected]));

        // Another role, another listing.
        alice
            .execute_update("use role auditor".into(), None)
            .await
            .unwrap();
        assert_eq!(
            schemas(&mut alice).await,
            Ok(vec!["lakespace|hr".into(), "lakespace|public".into()])
        );
        assert_eq!(
            tables(&mut alice, false).await,
            Ok(vec![
                "lakespace.hr.pay TABLE".into(),
                "lakespace.public.emp TABLE".into()
            ])
        );
        // Filters narrow what the role may see, never widen it.
        let info = alice
            .get_tables(CommandGetTables {
                db_schema_filter_pattern: Some("h%".into()),
                ..Default::default()
            })
            .await;
        let filtered = listing(&mut alice, info).await.unwrap();
        assert_eq!(filtered.iter().map(|b| b.num_rows()).sum::<usize>(), 1);

        // bob's role has no grant: no catalog, schema or table is listed.
        let mut bob = FlightSqlServiceClient::new(channel.clone());
        bob.handshake("bob", "bob-pw").await.unwrap();
        assert_eq!(catalogs(&mut bob).await, Ok(vec![]));
        assert_eq!(schemas(&mut bob).await, Ok(vec![]));
        assert_eq!(tables(&mut bob, true).await, Ok(vec![]));
    });
    drop(rt);
    child.kill().ok();
    child.wait().ok();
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
    // A metrics endpoint off loopback: it has no authentication.
    let path = config(&dir, "127.0.0.1:0", "dept = 'eng'");
    let mut text: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    text["metrics_listen"] = "0.0.0.0:9464".into();
    std::fs::write(&path, text.to_string()).unwrap();
    let (code, err) = refused(&path);
    assert_eq!(code, Some(2));
    assert!(err.contains("metrics_listen"), "{err}");
    // A missing file says so without echoing anything from it.
    let (code, err) = refused(&dir.join("missing.json"));
    assert_eq!(code, Some(2));
    assert!(err.contains("cannot be read"), "{err}");
    std::fs::remove_dir_all(&dir).ok();
}

/// A governance script as the Ranger migration writes it: analyst reads
/// eng rows with salary hidden; auditor reads every table of the schema;
/// bob's reader has no grant.
const GOVERNANCE: &str = "
CREATE ROLE IF NOT EXISTS analyst;
CREATE ROLE IF NOT EXISTS auditor;
CREATE ROLE IF NOT EXISTS reader;
GRANT ROLE analyst TO USER alice;
GRANT ROLE auditor TO USER alice;
GRANT ROLE reader TO USER bob;
GRANT USAGE ON DATABASE lakespace TO ROLE analyst;
GRANT USAGE ON SCHEMA lakespace.PUBLIC TO ROLE analyst;
GRANT USAGE ON DATABASE lakespace TO ROLE auditor;
GRANT USAGE ON SCHEMA lakespace.PUBLIC TO ROLE auditor;
GRANT SELECT ON TABLE lakespace.PUBLIC.emp TO ROLE analyst;
GRANT SELECT ON ALL TABLES IN SCHEMA lakespace.PUBLIC TO ROLE auditor;
CREATE ROW ACCESS POLICY lakespace.PUBLIC.rap_emp
  ON (dept VARCHAR)
  AS CASE
       WHEN CURRENT_ROLE() IN (analyst) THEN dept = 'eng'
       ELSE TRUE
     END;
ALTER TABLE lakespace.PUBLIC.emp ADD ROW ACCESS POLICY lakespace.PUBLIC.rap_emp ON (dept);
CREATE MASKING POLICY lakespace.PUBLIC.mask_emp_salary
  ON (val INT)
  AS CASE
       WHEN CURRENT_ROLE() IN (analyst) THEN NULL
       ELSE val
     END;
ALTER TABLE lakespace.PUBLIC.emp ALTER COLUMN salary SET MASKING POLICY lakespace.PUBLIC.mask_emp_salary;
";

/// A configuration whose policy is `script`; `extra` replaces fields.
fn governed(dir: &Path, script: &str, extra: serde_json::Value) -> PathBuf {
    let emp = dir.join("emp.parquet");
    write_emp(&emp);
    let governance = dir.join("lakespace_grants.sql");
    std::fs::write(&governance, script).unwrap();
    let mut text = serde_json::json!({
        "listen": "127.0.0.1:0",
        "tables": [{"name": "lakespace.public.emp", "parquet": emp}],
        "governance": governance,
        "users": [
            {"name": "alice", "salt": "0a0b", "password_sha256": password_hash("0a0b", "alice-pw"),
             "default_role": "analyst"},
            {"name": "bob", "salt": "0c0d", "password_sha256": password_hash("0c0d", "bob-pw"),
             "default_role": "reader"}
        ]
    });
    for (k, v) in extra.as_object().unwrap() {
        text[k] = v.clone();
    }
    let path = dir.join("gateway.json");
    std::fs::write(&path, text.to_string()).unwrap();
    path
}

#[test]
fn serves_the_tables_under_a_governance_script() {
    let dir = dir();
    let (mut child, address) = start(&governed(&dir, GOVERNANCE, serde_json::json!({})));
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
        assert_eq!(
            query(&mut alice, "select name, salary from emp order by name").await,
            Ok(vec!["ana|NULL".into(), "bo|NULL".into()])
        );
        alice
            .execute_update("use role auditor".into(), None)
            .await
            .unwrap();
        assert_eq!(
            query(&mut alice, "select name, salary from emp order by name").await,
            Ok(vec!["ana|300".into(), "bo|200".into(), "cy|100".into()])
        );
        let mut bob = FlightSqlServiceClient::new(channel.clone());
        bob.handshake("bob", "bob-pw").await.unwrap();
        assert_eq!(
            query(&mut bob, "select count(*) from emp").await,
            Err(Code::PermissionDenied)
        );
        assert!(
            bob.execute_update("use role analyst".into(), None)
                .await
                .is_err(),
            "the script does not grant analyst to bob"
        );
    });
    drop(rt);
    child.kill().ok();
    child.wait().ok();
    std::fs::remove_dir_all(&dir).ok();
}

#[test]
fn a_governance_script_it_cannot_apply_stops_it_before_it_listens() {
    let dir = dir();
    for (script, extra, says) in [
        (
            GOVERNANCE,
            serde_json::json!({"roles": [{"name": "analyst", "grants": []}]}),
            "leave roles empty",
        ),
        (
            "SELECT 1;",
            serde_json::json!({}),
            "the governance script does not load",
        ),
        (
            &GOVERNANCE.replace("GRANT ROLE reader TO USER bob;", ""),
            serde_json::json!({}),
            "user bob's default role reader is not granted",
        ),
        (
            &GOVERNANCE.replace("dept = 'eng'", "no_such_column = 1"),
            serde_json::json!({}),
            "do not compile",
        ),
    ] {
        let (code, err) = refused(&governed(&dir, script, extra));
        assert_eq!(code, Some(2), "{says}: {err}");
        assert!(err.contains(says), "{says}: {err}");
    }
    std::fs::remove_dir_all(&dir).ok();
}

mod asserted {
    use super::*;
    use arrow_flight::HandshakeRequest;
    use arrow_flight::flight_service_client::FlightServiceClient;
    use aws_lc_rs::signature::{Ed25519KeyPair, KeyPair};
    use base64::Engine;
    use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};

    fn now() -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs()
    }

    /// A compact EdDSA JWS over `claims` with the contract's header.
    pub(super) fn sign(key: &Ed25519KeyPair, kid: &str, claims: &serde_json::Value) -> String {
        let header =
            serde_json::json!({"alg": "EdDSA", "typ": "lakespace-assertion+jwt", "kid": kid});
        let input = format!(
            "{}.{}",
            URL_SAFE_NO_PAD.encode(header.to_string()),
            URL_SAFE_NO_PAD.encode(claims.to_string())
        );
        let signature = URL_SAFE_NO_PAD.encode(key.sign(input.as_bytes()).as_ref());
        format!("{input}.{signature}")
    }

    pub(super) fn claims(sub: &str, kind: &str, role: &str, jti: &str) -> serde_json::Value {
        let iat = now();
        let mut c = serde_json::json!({
            "iss": "lakespace-app", "aud": "lakespace-gateway", "sub": sub, "kind": kind,
            "role": role, "scv": 7, "sid": "s-1", "iat": iat, "exp": iat + 30, "jti": jti,
        });
        if kind == "service" {
            c["purpose"] = "refresh".into();
        }
        c
    }

    /// Signs in with `authorization: LakeSpace-Assertion <token>`; returns a
    /// client on the session, or the refusal's code.
    async fn sign_in(
        channel: &Channel,
        token: &str,
    ) -> Result<FlightSqlServiceClient<Channel>, Code> {
        let mut request = tonic::Request::new(futures::stream::iter([HandshakeRequest::default()]));
        request.metadata_mut().insert(
            "authorization",
            format!("LakeSpace-Assertion {token}").parse().unwrap(),
        );
        let mut response = FlightServiceClient::new(channel.clone())
            .handshake(request)
            .await
            .map_err(|s| s.code())?
            .into_inner();
        let reply = response.message().await.map_err(|s| s.code())?.unwrap();
        let mut client = FlightSqlServiceClient::new(channel.clone());
        client.set_token(String::from_utf8(reply.payload.to_vec()).unwrap());
        Ok(client)
    }

    #[test]
    fn an_identity_assertion_opens_a_session_with_its_role_fixed() {
        let dir = dir();
        let key = Ed25519KeyPair::generate().unwrap();
        let path = config(&dir, "127.0.0.1:0", "dept = 'eng'");
        let mut text: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        text["assertion_keys"] =
            serde_json::json!({"k1": STANDARD.encode(key.public_key().as_ref())});
        let users = text["users"].as_array_mut().unwrap();
        users.push(serde_json::json!({"name": "refresher", "kind": "service",
            "purposes": ["refresh"], "roles": ["auditor"]}));
        users.push(serde_json::json!({"name": "carol", "enabled": false,
            "salt": "0e0f", "password_sha256": password_hash("0e0f", "carol-pw"),
            "default_role": "analyst", "roles": ["analyst"]}));
        std::fs::write(&path, text.to_string()).unwrap();

        let (mut child, address) = start(&path);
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

            // alice asserted as auditor reads as auditor, and stays auditor.
            let token = sign(&key, "k1", &claims("alice", "user", "auditor", "j-1"));
            let mut alice = sign_in(&channel, &token).await.unwrap();
            assert_eq!(
                query(&mut alice, "select name, salary from emp order by salary").await,
                Ok(vec!["***|100".into(), "***|200".into(), "***|300".into()])
            );
            let use_role = alice
                .execute_update("use role analyst".into(), None)
                .await
                .map_err(code);
            assert_eq!(use_role, Err(Code::PermissionDenied));

            // The same assertion again is a replay.
            assert_eq!(
                sign_in(&channel, &token).await.err(),
                Some(Code::Unauthenticated)
            );

            // A service principal with its purpose.
            let mut svc = sign_in(
                &channel,
                &sign(
                    &key,
                    "k1",
                    &claims("refresher", "service", "auditor", "j-2"),
                ),
            )
            .await
            .unwrap();
            assert_eq!(
                query(&mut svc, "select count(*) from emp").await,
                Ok(vec!["3".into()])
            );

            // Refused alike: a role the principal does not hold, an unknown
            // key, a key that did not sign it, a disabled principal.
            let other = Ed25519KeyPair::generate().unwrap();
            for token in [
                sign(&key, "k1", &claims("bob", "user", "analyst", "j-3")),
                sign(&key, "k2", &claims("alice", "user", "auditor", "j-4")),
                sign(&other, "k1", &claims("alice", "user", "auditor", "j-5")),
                sign(&key, "k1", &claims("carol", "user", "analyst", "j-6")),
            ] {
                assert_eq!(
                    sign_in(&channel, &token).await.err(),
                    Some(Code::Unauthenticated)
                );
            }
            // A disabled user cannot sign in with a password either, and a
            // service has none.
            let mut c = FlightSqlServiceClient::new(channel.clone());
            assert!(c.handshake("carol", "carol-pw").await.is_err());
        });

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
        let audit = child.take_stderr();
        let refusals: Vec<serde_json::Value> = audit
            .lines()
            .filter_map(|l| l.strip_prefix("lakespace-gateway audit: "))
            .map(|l| serde_json::from_str::<serde_json::Value>(l).unwrap())
            .filter(|r| r["event"] == "sign_in" && r["outcome"] == "refused")
            .map(|mut r| {
                r.as_object_mut().unwrap().remove("ts_ms");
                r
            })
            .collect();
        let refused = |reason: &str, kid: &str, rest: serde_json::Value| {
            let mut expected = serde_json::json!({
                "event": "sign_in", "outcome": "refused", "method": "assertion",
                "reason": reason, "kid": kid,
            });
            expected
                .as_object_mut()
                .unwrap()
                .extend(rest.as_object().unwrap().clone());
            assert!(refusals.contains(&expected), "{reason}: {audit}");
        };
        use serde_json::json;
        refused(
            "replayed",
            "k1",
            json!({"principal": "alice", "jti": "j-1", "lakespace_session": "s-1"}),
        );
        refused(
            "role_not_granted",
            "k1",
            json!({"principal": "bob", "jti": "j-3", "lakespace_session": "s-1"}),
        );
        // Claims are not read from an assertion whose signature failed.
        refused("unknown_kid", "k2", json!({}));
        refused("bad_signature", "k1", json!({}));
        refused(
            "unknown_principal",
            "k1",
            json!({"principal": "carol", "jti": "j-6", "lakespace_session": "s-1"}),
        );
        // The audit never carries a JWS (base64url JSON starts `eyJ`).
        assert!(!audit.contains("eyJ"), "{audit}");
        std::fs::remove_dir_all(&dir).ok();
    }

    /// W5 R11: the syntax analysis service, whose role holds no privilege,
    /// may ask only for `AnalyzeExpressions` and close its session. Every
    /// other request is refused and audited, and its role never reads data.
    #[test]
    fn the_syntax_analysis_service_may_only_analyse_syntax() {
        let dir = dir();
        let key = Ed25519KeyPair::generate().unwrap();
        let path = config(&dir, "127.0.0.1:0", "dept = 'eng'");
        let mut text: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        text["assertion_keys"] =
            serde_json::json!({"k1": STANDARD.encode(key.public_key().as_ref())});
        text["roles"]
            .as_array_mut()
            .unwrap()
            .push(serde_json::json!({"name": "syntax_analysis", "grants": []}));
        text["users"]
            .as_array_mut()
            .unwrap()
            .push(serde_json::json!({
                "name": "svc_syntax", "kind": "service",
                "purposes": [lakespace_gateway::assertion::SYNTAX_ANALYSIS],
                "roles": ["syntax_analysis"],
            }));
        std::fs::write(&path, text.to_string()).unwrap();

        let (mut child, address) = start(&path);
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
            let mut claims = claims("svc_syntax", "service", "syntax_analysis", "j-s1");
            claims["purpose"] = lakespace_gateway::assertion::SYNTAX_ANALYSIS.into();
            let mut svc = sign_in(&channel, &sign(&key, "k1", &claims)).await.unwrap();

            let body = serde_json::json!({
                "format": lakespace_gateway::analyze::EXPRESSIONS_REQUEST_FORMAT,
                "expressions": ["sum(salary)"],
            })
            .to_string();
            let answered: Vec<_> = svc
                .do_action(Action::new(
                    lakespace_gateway::analyze::ANALYZE_EXPRESSIONS,
                    body.clone().into_bytes(),
                ))
                .await
                .unwrap()
                .try_collect()
                .await
                .unwrap();
            let analysis: serde_json::Value = serde_json::from_slice(&answered[0].body).unwrap();
            assert_eq!(
                analysis["expressions"][0]["aggregates"][0]["function"],
                "SUM"
            );

            // Join discovery reads syntax only too; nothing is bound.
            let joins = serde_json::json!({
                "format": lakespace_gateway::analyze::JOINS_REQUEST_FORMAT,
                "statements": [{"sql": "select 1 from emp e join dept d on e.dept = d.id",
                    "database": "hr"}],
            })
            .to_string();
            let answered: Vec<_> = svc
                .do_action(Action::new(
                    lakespace_gateway::analyze::ANALYZE_JOINS,
                    joins.into_bytes(),
                ))
                .await
                .unwrap()
                .try_collect()
                .await
                .unwrap();
            let pairs: serde_json::Value = serde_json::from_slice(&answered[0].body).unwrap();
            assert_eq!(pairs["statements"][0]["pairs"][0]["right_table"], "hr.dept");

            // Anything else is refused: a query, statement analysis,
            // semantic verification and the metrics.
            assert_eq!(
                query(&mut svc, "select count(*) from emp").await,
                Err(Code::PermissionDenied)
            );
            for (kind, body) in [
                (
                    lakespace_gateway::analyze::ANALYZE_STATEMENTS,
                    serde_json::json!({"format": lakespace_gateway::analyze::REQUEST_FORMAT,
                        "sql": "select 1"})
                    .to_string(),
                ),
                (
                    lakespace_gateway::analyze::VERIFY_SEMANTIC,
                    serde_json::json!({"format": "lakespace-verify-semantic/1",
                        "expected": "select 1", "supplied": "select 1"})
                    .to_string(),
                ),
                ("Metrics", String::new()),
            ] {
                let refused = svc
                    .do_action(Action::new(kind, body.into_bytes()))
                    .await
                    .map_err(code);
                assert_eq!(refused.err(), Some(Code::PermissionDenied), "{kind}");
            }

            // It closes its own session.
            let closed: Vec<_> = svc
                .do_action(Action::new("CloseSession", Vec::new()))
                .await
                .unwrap()
                .try_collect()
                .await
                .unwrap();
            assert_eq!(closed.len(), 1);
        });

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
        let audit = child.take_stderr();
        let records: Vec<serde_json::Value> = audit
            .lines()
            .filter_map(|l| l.strip_prefix("lakespace-gateway audit: "))
            .map(|l| serde_json::from_str::<serde_json::Value>(l).unwrap())
            .filter(|r| r["principal"] == "svc_syntax")
            .collect();
        let denied = records
            .iter()
            .filter(|r| r["outcome"] == "denied" && r["reason"] == "syntax_analysis_only")
            .count();
        assert!(denied >= 4, "{audit}");
        assert!(
            records
                .iter()
                .any(|r| r["event"] == "analyze_expressions" && r["outcome"] == "ok"),
            "{audit}",
        );
        assert!(
            records
                .iter()
                .any(|r| r["event"] == "analyze_joins" && r["outcome"] == "ok"),
            "{audit}"
        );
        assert!(
            records
                .iter()
                .all(|r| r["purpose"] == "syntax_analysis" || r["event"] == "sign_in"),
            "{audit}"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    /// The monitoring service, whose role holds no privilege, may read the
    /// `Metrics` action and close its session. Every other request, including
    /// the syntax analysis actions, is refused and audited.
    #[test]
    fn the_monitoring_service_may_only_read_metrics() {
        let dir = dir();
        let key = Ed25519KeyPair::generate().unwrap();
        let path = config(&dir, "127.0.0.1:0", "dept = 'eng'");
        let mut text: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        text["assertion_keys"] =
            serde_json::json!({"k1": STANDARD.encode(key.public_key().as_ref())});
        text["roles"]
            .as_array_mut()
            .unwrap()
            .push(serde_json::json!({"name": "monitoring", "grants": []}));
        text["users"]
            .as_array_mut()
            .unwrap()
            .push(serde_json::json!({
                "name": "svc_monitoring", "kind": "service",
                "purposes": [lakespace_gateway::assertion::MONITORING],
                "roles": ["monitoring"],
            }));
        std::fs::write(&path, text.to_string()).unwrap();

        let (mut child, address) = start(&path);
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
            let mut claims = claims("svc_monitoring", "service", "monitoring", "j-m1");
            claims["purpose"] = lakespace_gateway::assertion::MONITORING.into();
            let mut svc = sign_in(&channel, &sign(&key, "k1", &claims)).await.unwrap();

            let answered: Vec<_> = svc
                .do_action(Action::new("Metrics", Vec::new()))
                .await
                .unwrap()
                .try_collect()
                .await
                .unwrap();
            let exposition = String::from_utf8(answered[0].body.to_vec()).unwrap();
            assert!(
                exposition.contains("lakespace_gateway_sign_ins_total"),
                "{exposition}"
            );

            // Anything else is refused: a query, a catalog listing, syntax
            // analysis and statement analysis.
            assert_eq!(
                query(&mut svc, "select count(*) from emp").await,
                Err(Code::PermissionDenied)
            );
            assert_eq!(catalogs(&mut svc).await.err(), Some(Code::PermissionDenied));
            for (kind, body) in [
                (
                    lakespace_gateway::analyze::ANALYZE_EXPRESSIONS,
                    serde_json::json!({
                        "format": lakespace_gateway::analyze::EXPRESSIONS_REQUEST_FORMAT,
                        "expressions": ["sum(salary)"]})
                    .to_string(),
                ),
                (
                    lakespace_gateway::analyze::ANALYZE_STATEMENTS,
                    serde_json::json!({"format": lakespace_gateway::analyze::REQUEST_FORMAT,
                        "sql": "select 1"})
                    .to_string(),
                ),
                ("CheckAutopilotSandbox", String::new()),
            ] {
                let refused = svc
                    .do_action(Action::new(kind, body.into_bytes()))
                    .await
                    .map_err(code);
                assert_eq!(refused.err(), Some(Code::PermissionDenied), "{kind}");
            }

            // It closes its own session.
            let closed: Vec<_> = svc
                .do_action(Action::new("CloseSession", Vec::new()))
                .await
                .unwrap()
                .try_collect()
                .await
                .unwrap();
            assert_eq!(closed.len(), 1);
        });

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
        let audit = child.take_stderr();
        let records: Vec<serde_json::Value> = audit
            .lines()
            .filter_map(|l| l.strip_prefix("lakespace-gateway audit: "))
            .map(|l| serde_json::from_str::<serde_json::Value>(l).unwrap())
            .filter(|r| r["principal"] == "svc_monitoring")
            .collect();
        let denied = records
            .iter()
            .filter(|r| r["outcome"] == "denied" && r["reason"] == "monitoring_only")
            .count();
        assert!(denied >= 5, "{audit}");
        assert!(
            records
                .iter()
                .all(|r| r["purpose"] == "monitoring" || r["event"] == "sign_in"),
            "{audit}"
        );
        std::fs::remove_dir_all(&dir).ok();
    }
}

/// Iceberg tables through the catalog stack (Polaris, PostgreSQL, MinIO with
/// STS): the gateway reads as one principal with vended credentials, each
/// query sees the latest commit, and the static policy governs them.
mod iceberg_stack {
    use super::*;
    use ::iceberg::Catalog;
    use ::iceberg::spec::FormatVersion;
    use lakespace_gateway::objects::{ObjectCatalog, ObjectName};
    use lakespace_iceberg::{StorageProfiles, catalog};
    use lakespace_iceberg_write::alter::{SchemaChange, alter_schema};
    use lakespace_iceberg_write::intent::{IntentStore, TxnState};
    use lakespace_iceberg_write::producer::Change;
    use lakespace_iceberg_write::rest::RestCommitPort;
    use lakespace_iceberg_write::scheduler::{JobKind, JobState, MaintenanceScheduler};
    use lakespace_iceberg_write::txn::Coordinator;
    use lakespace_testkit::catalog_stack::{CatalogStack, MAINTENANCE, PLANNER, WRITER};
    use lakespace_testkit::write_support::{WRITE_NS, fresh_table, orders};

    const LAKE_WRITE: &str = "lake_write";

    pub(super) async fn append(c: &Coordinator, table: &str, ids: std::ops::Range<i64>) -> i64 {
        let mut txn = c.begin(table, "append").await.unwrap();
        let files = c
            .write_local(&txn, "a", false, vec![orders(ids)])
            .await
            .unwrap();
        let r = c
            .commit(
                &mut txn,
                Change {
                    added_data: files,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(r.state, TxnState::Done);
        r.snapshot_id.unwrap()
    }

    /// The `lakespace-code` of a failed query.
    async fn lakespace_code(c: &mut FlightSqlServiceClient<Channel>, sql: &str) -> String {
        match c.execute(sql.into(), None).await {
            Err(arrow_flight::error::FlightError::Tonic(s)) => s
                .metadata()
                .get("lakespace-code")
                .map(|v| v.to_str().unwrap().to_owned())
                .unwrap_or_default(),
            other => panic!("{sql}: expected a LakeSpace error, got {other:?}"),
        }
    }

    /// NSQL-SHOW-001: `show` returns the rows and columns of the
    /// `information_schema` query `view` (compared in name order).
    async fn same_as_information_schema(
        c: &mut FlightSqlServiceClient<Channel>,
        show: &str,
        view: &str,
    ) -> Vec<String> {
        async fn fetch(
            c: &mut FlightSqlServiceClient<Channel>,
            sql: &str,
        ) -> (Vec<(String, DataType)>, Vec<String>) {
            let info = c.execute(sql.into(), None).await.unwrap();
            let columns = info
                .clone()
                .try_decode_schema()
                .unwrap()
                .fields()
                .iter()
                .map(|f| (f.name().clone(), f.data_type().clone()))
                .collect();
            let batches = c
                .do_get(info.endpoint[0].ticket.clone().unwrap())
                .await
                .unwrap()
                .try_collect::<Vec<_>>()
                .await
                .unwrap();
            let mut rows = rows(&batches);
            rows.sort();
            (columns, rows)
        }
        let (shown_columns, shown) = fetch(c, show).await;
        let (viewed_columns, viewed) = fetch(c, view).await;
        assert_eq!(shown_columns, viewed_columns, "{show}");
        assert_eq!(shown, viewed, "{show}");
        shown
    }

    /// The hint of a failed query.
    async fn error_hint(c: &mut FlightSqlServiceClient<Channel>, sql: &str) -> String {
        match c.execute(sql.into(), None).await {
            Err(arrow_flight::error::FlightError::Tonic(s)) => s
                .metadata()
                .get("lakespace-hint")
                .map(|v| v.to_str().unwrap().to_owned())
                .unwrap_or_default(),
            other => panic!("{sql}: expected an engine error, got {other:?}"),
        }
    }

    async fn recorded(c: &mut FlightSqlServiceClient<Channel>, sql: &str) -> (String, Vec<String>) {
        let info = c.execute(sql.into(), None).await.unwrap();
        let id = String::from_utf8(info.app_metadata.to_vec()).unwrap();
        let ticket = info.endpoint[0].ticket.clone().unwrap();
        let batches = c
            .do_get(ticket)
            .await
            .unwrap()
            .try_collect::<Vec<_>>()
            .await
            .unwrap();
        (id, rows(&batches))
    }

    /// A `TIMESTAMPTZ` literal for UTC milliseconds.
    fn tz(ms: i64) -> String {
        let t = arrow::temporal_conversions::timestamp_ms_to_datetime(ms).unwrap();
        format!("timestamptz '{}'", t.format("%Y-%m-%d %H:%M:%S%.3f +00:00"))
    }

    /// The warning of a statement without rows, from its result metadata.
    async fn warning(c: &mut FlightSqlServiceClient<Channel>, sql: &str) -> Option<String> {
        let info = c.execute(sql.into(), None).await.unwrap();
        info.try_decode_schema()
            .unwrap()
            .metadata()
            .get("lakespace.warning")
            .cloned()
    }

    /// The SHOW TABLES row of the full name `t`: owner, comment, and
    /// whether it has a creation time.
    async fn shown(c: &mut FlightSqlServiceClient<Channel>, t: &str) -> Vec<String> {
        let (_, name) = t.rsplit_once('.').unwrap();
        query(
            c,
            &format!(
                "select owner_role, comment, created_at is not null from \
                 lake.information_schema.tables where schema_name = '{WRITE_NS}' and name = '{name}'"
            ),
        )
        .await
        .unwrap()
    }

    /// Table DDL through the gateway as `cy` (role builder), on the table
    /// `m`, the partitioned table `p` and the table `q` made outside LakeSpace
    /// (NSQL-DDL-001, NSQL-DDL-002, NSQL-DDL-003, NSQL-DDL-005,
    /// NSQL-DDL-009, NSQL-DDL-010, NSQL-DDL-011, NSQL-DDL-012,
    /// NSQL-DDL-013, NSQL-DDL-014), views of `m` read with the reader's
    /// rights (NSQL-DDL-002, NSQL-DDL-007, NSQL-DDL-008, NSQL-DDL-019), and
    /// what the object catalog records.
    #[allow(clippy::too_many_arguments)]
    async fn ddl(
        channel: &Channel,
        cy: &mut FlightSqlServiceClient<Channel>,
        bob: &mut FlightSqlServiceClient<Channel>,
        c: &Coordinator,
        writer: &iceberg_catalog_rest::RestCatalog,
        objects: &ObjectCatalog,
        m: &str,
        p: &str,
        q: &str,
    ) {
        use ::iceberg::spec::{PrimitiveType, Transform, Type};
        cy.handshake("cy", "cy-pw").await.unwrap();
        let ident = |full: &str| ::iceberg::TableIdent::from_strs(full.split('.').skip(1)).unwrap();
        let create = format!(
            "create table {m} (id BIGINT NOT NULL, qty INT COMMENT = 'units', note VARCHAR) \
             comment = 'orders' retention = 3 days"
        );
        let name = |full: &str| {
            let mut parts = full.split('.');
            let (d, s, n) = (
                parts.next().unwrap(),
                parts.next().unwrap(),
                parts.next().unwrap(),
            );
            ObjectName::new(d, s, n)
        };
        // A role without CREATE learns nothing and changes nothing.
        assert_eq!(
            lakespace_code(bob, &create).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        assert!(!writer.table_exists(&ident(m)).await.unwrap());
        assert_eq!(warning(cy, &create).await, None);

        // DDL-001: a v3 table with the declared types and field ids.
        let made = writer.load_table(&ident(m)).await.unwrap();
        assert_eq!(made.metadata().format_version(), FormatVersion::V3);
        let fields: Vec<(i32, String, bool, String)> = made
            .metadata()
            .current_schema()
            .as_struct()
            .fields()
            .iter()
            .map(|f| (f.id, f.name.clone(), f.required, f.field_type.to_string()))
            .collect();
        assert_eq!(
            fields,
            [
                (1, "id".into(), true, "long".into()),
                (2, "qty".into(), false, "int".into()),
                (3, "note".into(), false, "string".into())
            ]
        );
        assert_eq!(
            made.metadata()
                .current_schema()
                .field_by_id(2)
                .unwrap()
                .doc
                .as_deref(),
            Some("units")
        );
        // An informational PRIMARY KEY: its columns are NOT NULL and the
        // table's identifier fields; nothing enforces it.
        let keyed = format!("{m}_keyed");
        query(
            cy,
            &format!(
                "create table {keyed} (region VARCHAR, id BIGINT, qty INT, \
                 constraint keyed_pk primary key (id, region))"
            ),
        )
        .await
        .unwrap();
        let schema = writer
            .load_table(&ident(&keyed))
            .await
            .unwrap()
            .metadata()
            .current_schema()
            .clone();
        // Iceberg keeps identifier fields as a set: the key's order is not stored.
        let mut identifiers: Vec<i32> = schema.identifier_field_ids().collect();
        identifiers.sort();
        assert_eq!(identifiers, [1, 2]);
        let required: Vec<bool> = schema
            .as_struct()
            .fields()
            .iter()
            .map(|f| f.required)
            .collect();
        assert_eq!(required, [true, true, false]);
        query(
            cy,
            &format!("insert into {keyed} values ('north', 1, 1), ('north', 1, 2)"),
        )
        .await
        .unwrap();
        assert_eq!(
            query(cy, &format!("select count(*) from {keyed}")).await,
            Ok(vec!["2".into()])
        );
        query(cy, &format!("drop table {keyed}")).await.unwrap();
        // The owner and comment are in the catalog commit, and recorded.
        let props = made.metadata().properties();
        assert_eq!(props.get("owner").map(String::as_str), Some("builder"));
        assert_eq!(props.get("comment").map(String::as_str), Some("orders"));
        assert_eq!(
            props.get("lakespace.retention-days").map(String::as_str),
            Some("3")
        );
        let rec = objects.get(&name(m)).await.unwrap().unwrap();
        assert_eq!(
            (
                rec.owner_role.as_deref(),
                rec.comment.as_deref(),
                rec.retention_days
            ),
            (Some("builder"), Some("orders"), Some(3))
        );
        assert_eq!(rec.table_uuid, Some(made.metadata().uuid().to_string()));
        assert_eq!(shown(cy, m).await, ["builder|orders|true"]);

        // DDL-005: SET then UNSET returns a property to its default; a role
        // without ALTER changes nothing.
        let set = format!("alter table {m} set comment = 'all orders'");
        assert_eq!(
            lakespace_code(bob, &set).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        query(cy, &set).await.unwrap();
        assert_eq!(shown(cy, m).await, ["builder|all orders|true"]);
        query(cy, &format!("alter table {m} unset comment, retention"))
            .await
            .unwrap();
        assert_eq!(shown(cy, m).await, ["builder|NULL|true"]);
        let rec = objects.get(&name(m)).await.unwrap().unwrap();
        assert_eq!(
            (rec.comment, rec.retention_days, rec.revision),
            (None, None, 3)
        );

        // A table made outside LakeSpace is recorded on its first DDL, with no
        // owner and the creation time of its metadata.
        assert!(objects.get(&name(q)).await.unwrap().is_none());
        assert_eq!(shown(cy, q).await, ["NULL|NULL|false"]);
        query(cy, &format!("alter table {q} set comment = 'found'"))
            .await
            .unwrap();
        let found = objects.get(&name(q)).await.unwrap().unwrap();
        assert_eq!(
            (found.owner_role, found.comment.as_deref()),
            (None, Some("found"))
        );
        assert!(found.created_at < std::time::SystemTime::now());
        assert_eq!(shown(cy, q).await, ["NULL|found|true"]);

        // DDL-003: IF NOT EXISTS on an existing table is a notice.
        let again = format!("create table if not exists {m} (id BIGINT)");
        assert!(
            warning(cy, &again)
                .await
                .unwrap()
                .contains("already exists")
        );
        assert_eq!(lakespace_code(cy, &create).await, "LAKESPACE_OBJECT_EXISTS");

        // Rows written by the engine read back through the new table.
        let batch = RecordBatch::try_new(
            Arc::new(Schema::new(vec![
                Field::new("id", DataType::Int64, false),
                Field::new("qty", DataType::Int32, true),
                Field::new("note", DataType::Utf8, true),
            ])),
            vec![
                Arc::new(arrow::array::Int64Array::from(vec![1_i64, 2])),
                Arc::new(Int32Array::from(vec![5, 7])),
                Arc::new(StringArray::from(vec![Some("a"), None])),
            ],
        )
        .unwrap();
        let table = m.split_once('.').unwrap().1;
        let mut txn = c.begin(table, "append").await.unwrap();
        let files = c.write_local(&txn, "a", false, vec![batch]).await.unwrap();
        c.commit(
            &mut txn,
            Change {
                added_data: files,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(
            query(cy, &format!("select id, qty from {m} order by id")).await,
            Ok(vec!["1|5".into(), "2|7".into()])
        );

        // DDL-014: a renamed column keeps its field id and its data.
        let rename = format!("alter table {m} rename column qty to units");
        assert_eq!(
            lakespace_code(bob, &rename).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        query(cy, &rename).await.unwrap();
        let renamed = writer.load_table(&ident(m)).await.unwrap();
        assert_eq!(
            renamed
                .metadata()
                .current_schema()
                .field_by_name("units")
                .unwrap()
                .id,
            2
        );
        assert_eq!(
            query(cy, &format!("select sum(units) from {m}")).await,
            Ok(vec!["12".into()])
        );
        // DDL-012: an allowed promotion changes the type in place; another
        // is refused with a hint.
        query(
            cy,
            &format!("alter table {m} alter column units set data type BIGINT"),
        )
        .await
        .unwrap();
        let widened = writer.load_table(&ident(m)).await.unwrap();
        assert_eq!(
            *widened
                .metadata()
                .current_schema()
                .field_by_id(2)
                .unwrap()
                .field_type,
            Type::Primitive(PrimitiveType::Long)
        );
        assert_eq!(
            query(cy, &format!("select sum(units) from {m}")).await,
            Ok(vec!["12".into()])
        );
        let narrowing = format!("alter table {m} alter column note set data type INT");
        assert_eq!(
            lakespace_code(cy, &narrowing).await,
            "LAKESPACE_TYPE_MISMATCH"
        );
        assert!(
            error_hint(cy, &narrowing)
                .await
                .contains("CREATE TABLE ... AS SELECT")
        );
        // An added column reads as NULL for existing rows; a dropped one is gone.
        query(cy, &format!("alter table {m} add column extra DOUBLE"))
            .await
            .unwrap();
        assert_eq!(
            query(cy, &format!("select count(extra) from {m}")).await,
            Ok(vec!["0".into()])
        );
        // DDL-013: ADD COLUMN ... DEFAULT records the constant as the
        // column's initial-default and write-default; rows written before
        // the column read it.
        query(
            cy,
            &format!("alter table {m} add column region VARCHAR DEFAULT 'nor' || 'th'"),
        )
        .await
        .unwrap();
        query(
            cy,
            &format!("alter table {m} add column since DATE DEFAULT DATE '2026-01-02'"),
        )
        .await
        .unwrap();
        let defaulted = writer.load_table(&ident(m)).await.unwrap();
        let schema = defaulted.metadata().current_schema();
        let region = schema.field_by_name("region").unwrap();
        assert_eq!(
            (region.initial_default.clone(), region.write_default.clone()),
            (
                Some(::iceberg::spec::Literal::string("north")),
                Some(::iceberg::spec::Literal::string("north"))
            )
        );
        assert_eq!(
            query(
                cy,
                &format!("select id, region, since from {m} order by id")
            )
            .await,
            Ok(vec![
                "1|north|2026-01-02".into(),
                "2|north|2026-01-02".into()
            ])
        );
        assert_eq!(
            query(
                cy,
                &format!("select count(*) from {m} where region = 'north'")
            )
            .await,
            Ok(vec!["2".into()])
        );
        // A default that is not a constant changes nothing.
        assert_eq!(
            lakespace_code(
                cy,
                &format!("alter table {m} add column r DOUBLE DEFAULT random()")
            )
            .await,
            "LAKESPACE_FEATURE_UNSUPPORTED"
        );
        for column in ["region", "since"] {
            query(cy, &format!("alter table {m} drop column {column}"))
                .await
                .unwrap();
        }
        query(cy, &format!("alter table {m} drop column note"))
            .await
            .unwrap();
        assert_eq!(
            lakespace_code(cy, &format!("select note from {m}")).await,
            "LAKESPACE_COLUMN_NOT_FOUND"
        );
        assert_eq!(
            lakespace_code(cy, &format!("alter table {m} drop column nothing")).await,
            "LAKESPACE_COLUMN_NOT_FOUND"
        );
        // NSQL-SHOW-001: each SHOW of tables and their containers is its
        // information_schema view. NSQL-SHOW-005: DESCRIBE TABLE is one row
        // per column.
        let listed = same_as_information_schema(
            cy,
            &format!("show tables in schema lake.{WRITE_NS}"),
            &format!(
                "select * from lake.information_schema.tables where schema_name = '{WRITE_NS}'"
            ),
        )
        .await;
        assert!(!listed.is_empty());
        let columns = same_as_information_schema(
            cy,
            &format!("show columns in table {m}"),
            &format!(
                "select * from lake.information_schema.columns where schema_name = '{WRITE_NS}' \
                 and table_name = '{}'",
                m.rsplit('.').next().unwrap()
            ),
        )
        .await;
        assert_eq!(
            query(cy, &format!("describe table {m}"))
                .await
                .map(|r| r.len()),
            Ok(columns.len())
        );
        same_as_information_schema(
            cy,
            "show schemas in database lake",
            "select * from lake.information_schema.schemata",
        )
        .await;
        same_as_information_schema(
            cy,
            "show databases",
            "select * from information_schema.databases",
        )
        .await;
        // The table is listed for the builder, which reads it.
        assert_eq!(
            query(
                cy,
                &format!(
                    "show tables like '{}' in schema lake.{WRITE_NS}",
                    m.rsplit('.').next().unwrap()
                )
            )
            .await
            .map(|r| r.len()),
            Ok(1)
        );

        // Views of m, recorded in the object catalog only.
        let (v, v2, w) = (format!("{m}_v"), format!("{m}_v2"), format!("{m}_w"));
        let short = |full: &str| full.rsplit('.').next().unwrap().to_owned();
        let create_v = format!(
            "create view {v} comment = 'big orders' as select id, units from {m} where id > 0"
        );
        assert_eq!(
            lakespace_code(bob, &create_v).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        query(cy, &create_v).await.unwrap();
        assert!(!writer.table_exists(&ident(&v)).await.unwrap());
        let rec = objects.get(&name(&v)).await.unwrap().unwrap();
        assert_eq!(rec.owner_role.as_deref(), Some("builder"));
        let stored = rec.definition.unwrap();
        assert!(stored.contains(r#""lakespace$object""#), "{stored}");
        assert!(!stored.contains(&short(m)), "{stored}");
        assert_eq!(
            lakespace_code(cy, &format!("create view {q} as select 1 as a")).await,
            "LAKESPACE_OBJECT_EXISTS"
        );
        let shown_views = query(cy, &format!("show views in schema lake.{WRITE_NS}"))
            .await
            .unwrap();
        assert_eq!(shown_views.len(), 1, "{shown_views:?}");
        assert_eq!(
            same_as_information_schema(
                cy,
                &format!("show views in schema lake.{WRITE_NS}"),
                &format!(
                    "select * from lake.information_schema.views where schema_name = '{WRITE_NS}'"
                ),
            )
            .await,
            shown_views
        );
        assert!(
            shown_views[0].starts_with(&format!("{}|lake|{WRITE_NS}|builder|", short(&v)))
                && shown_views[0].ends_with("|big orders"),
            "{shown_views:?}"
        );
        // Invoker rights: each reader's grants, row filters and masks on
        // the objects a view reads apply to that reader.
        let read_v = format!("select id, units from {v} order by id");
        assert_eq!(
            query(cy, &read_v).await,
            Ok(vec!["1|5".into(), "2|7".into()])
        );
        assert_eq!(
            lakespace_code(bob, &read_v).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        let (vt, r) = (format!("{m}_vt"), format!("{m}_r"));
        query(cy, &format!("create table {r} (region VARCHAR, qty INT)"))
            .await
            .unwrap();
        let batch = RecordBatch::try_new(
            Arc::new(Schema::new(vec![
                Field::new("region", DataType::Utf8, true),
                Field::new("qty", DataType::Int32, true),
            ])),
            vec![
                Arc::new(StringArray::from(vec!["north", "north", "south"])),
                Arc::new(Int32Array::from(vec![5, 7, 9])),
            ],
        )
        .unwrap();
        let mut txn = c
            .begin(r.split_once('.').unwrap().1, "append")
            .await
            .unwrap();
        let files = c.write_local(&txn, "r", false, vec![batch]).await.unwrap();
        c.commit(
            &mut txn,
            Change {
                added_data: files,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        query(
            cy,
            &format!("create view {vt} as select region, qty from {r}"),
        )
        .await
        .unwrap();
        let totals =
            |of: &str| format!("select count(*), count(qty), min(region), max(region) from {of}");
        let mut alice = FlightSqlServiceClient::new(channel.clone());
        alice.handshake("alice", "alice-pw").await.unwrap();
        let direct = query(&mut alice, &totals(&r)).await.unwrap();
        assert_eq!(direct, ["2|0|north|north"]);
        assert_eq!(query(&mut alice, &totals(&vt)).await, Ok(direct.clone()));
        assert_eq!(
            query(cy, &totals(&vt)).await,
            Ok(vec!["3|3|north|south".into()])
        );
        let mut gus = FlightSqlServiceClient::new(channel.clone());
        gus.handshake("gus", "gus-pw").await.unwrap();
        assert_eq!(
            lakespace_code(&mut gus, &totals(&vt)).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        query(cy, &format!("drop table {r} cascade")).await.unwrap();
        // A view of the view.
        query(cy, &format!("create view {v2} as select id from {v}"))
            .await
            .unwrap();
        assert_eq!(
            query(cy, &format!("select count(*) from {v2}")).await,
            Ok(vec!["2".into()])
        );
        // DDL-007: DROP is RESTRICT by default while a view reads the object.
        assert_eq!(
            lakespace_code(cy, &format!("drop view {v}")).await,
            "LAKESPACE_DEPENDENT_OBJECTS"
        );
        assert_eq!(
            lakespace_code(cy, &format!("drop table {m}")).await,
            "LAKESPACE_DEPENDENT_OBJECTS"
        );
        assert!(writer.table_exists(&ident(m)).await.unwrap());
        assert!(objects.get(&name(m)).await.unwrap().is_some());
        // DDL-019: a source column whose type changes invalidates the view;
        // it is never retyped.
        query(cy, &format!("create view {w} as select id, extra from {m}"))
            .await
            .unwrap();
        query(cy, &format!("alter table {m} drop column extra"))
            .await
            .unwrap();
        query(cy, &format!("alter table {m} add column extra VARCHAR"))
            .await
            .unwrap();
        assert_eq!(
            lakespace_code(cy, &format!("select * from {w}")).await,
            "LAKESPACE_TYPE_MISMATCH"
        );
        let invalid = objects.get(&name(&w)).await.unwrap().unwrap();
        assert!(invalid.invalid_reason.is_some());
        query(cy, &format!("drop view {w}")).await.unwrap();
        assert!(objects.get(&name(&w)).await.unwrap().is_none());

        // DDL-011: each partition transform writes the matching spec field.
        query(
            cy,
            &format!(
                "create table {p} (kind VARCHAR, y DATE, mo DATE, d TIMESTAMPTZ, \
                 h TIMESTAMP, id BIGINT, code VARCHAR) partition by (kind, year(y), \
                 month(mo), day(d), hour(h), bucket(16, id), truncate(4, code))"
            ),
        )
        .await
        .unwrap();
        let parted = writer.load_table(&ident(p)).await.unwrap();
        let md = parted.metadata();
        let schema = md.current_schema();
        let spec: Vec<(String, String, Transform)> = md
            .default_partition_spec()
            .fields()
            .iter()
            .map(|f| {
                (
                    schema.field_by_id(f.source_id).unwrap().name.clone(),
                    f.name.clone(),
                    f.transform,
                )
            })
            .collect();
        assert_eq!(
            spec,
            [
                ("kind".into(), "kind".into(), Transform::Identity),
                ("y".into(), "y_year".into(), Transform::Year),
                ("mo".into(), "mo_month".into(), Transform::Month),
                ("d".into(), "d_day".into(), Transform::Day),
                ("h".into(), "h_hour".into(), Transform::Hour),
                ("id".into(), "id_bucket".into(), Transform::Bucket(16)),
                ("code".into(), "code_trunc".into(), Transform::Truncate(4))
            ]
        );

        // DROP: refused without the privilege, then gone; IF EXISTS notes it.
        // The record is kept, dropped, with the table's last metadata file.
        let last = writer
            .load_table(&ident(m))
            .await
            .unwrap()
            .metadata_location()
            .map(str::to_owned);
        let m_id = objects.get(&name(m)).await.unwrap().unwrap().id;
        // A table whose retention is over cannot be restored.
        query(cy, &format!("alter table {p} set retention = 0 days"))
            .await
            .unwrap();
        // DDL-008: CASCADE drops m and the views that read it, directly or
        // through another view, in one metadata commit.
        for t in [m, p, q] {
            assert_eq!(
                lakespace_code(bob, &format!("drop table {t}")).await,
                "LAKESPACE_PERMISSION_DENIED"
            );
            let cascade = if t == m { " cascade" } else { "" };
            assert_eq!(warning(cy, &format!("drop table {t}{cascade}")).await, None);
            assert!(!writer.table_exists(&ident(t)).await.unwrap());
            assert!(
                warning(cy, &format!("drop table if exists {t}"))
                    .await
                    .unwrap()
                    .contains("does not exist")
            );
        }
        assert_eq!(
            lakespace_code(cy, &format!("select * from {m}")).await,
            "LAKESPACE_OBJECT_NOT_FOUND"
        );
        for t in [m, p, q] {
            assert!(objects.get(&name(t)).await.unwrap().is_none(), "{t}");
        }
        let gone = objects.dropped(&name(m)).await.unwrap();
        assert_eq!(gone.len(), 1);
        assert!(gone[0].dropped_at.is_some());
        assert_eq!(gone[0].metadata_location, last);
        for view in [&v, &v2] {
            assert!(objects.get(&name(view)).await.unwrap().is_none(), "{view}");
            let dropped = objects.dropped(&name(view)).await.unwrap();
            assert_eq!(dropped[0].dropped_at, gone[0].dropped_at, "{view}");
        }
        assert_eq!(
            lakespace_code(cy, &format!("select * from {v}")).await,
            "LAKESPACE_OBJECT_NOT_FOUND"
        );

        // DDL-002: CREATE OR REPLACE VIEW swaps in one metadata commit; a
        // reader concurrent with the swaps sees the old or the new view, never
        // an error or a mix.
        let rv = format!("{m}_rv");
        query(cy, &format!("create or replace view {rv} as select 1 as a"))
            .await
            .unwrap();
        let rv_id = objects.get(&name(&rv)).await.unwrap().unwrap().id;
        let reader = {
            let channel = channel.clone();
            let rv = rv.clone();
            tokio::spawn(async move {
                let mut c = FlightSqlServiceClient::new(channel);
                c.handshake("cy", "cy-pw").await.unwrap();
                let mut seen = std::collections::BTreeSet::new();
                for _ in 0..40 {
                    let rows = query(&mut c, &format!("select a from {rv}")).await.unwrap();
                    assert!(rows == ["1"] || rows == ["2"], "{rows:?}");
                    seen.insert(rows[0].clone());
                }
                seen
            })
        };
        for i in 0..20 {
            let a = if i % 2 == 0 { 2 } else { 1 };
            query(
                cy,
                &format!("create or replace view {rv} as select {a} as a"),
            )
            .await
            .unwrap();
        }
        let seen = reader.await.unwrap();
        assert!(!seen.is_empty());
        // The view kept its object ID through every swap.
        assert_eq!(objects.get(&name(&rv)).await.unwrap().unwrap().id, rv_id);
        assert_eq!(
            query(cy, &format!("select a from {rv}")).await,
            Ok(vec!["1".into()])
        );
        // A role without OWNERSHIP of the view changes nothing.
        assert_eq!(
            lakespace_code(
                bob,
                &format!("create or replace view {rv} as select 3 as a")
            )
            .await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        query(cy, &format!("drop view {rv}")).await.unwrap();

        // DDL-009: UNDROP restores the table, its data and its grants within
        // its retention; a role without CREATE on the schema changes nothing.
        let undrop = format!("undrop table {m}");
        assert_eq!(
            lakespace_code(bob, &undrop).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        assert!(!writer.table_exists(&ident(m)).await.unwrap());
        assert_eq!(warning(cy, &undrop).await, None);
        assert_eq!(
            query(cy, &format!("select sum(units) from {m}")).await,
            Ok(vec!["12".into()])
        );
        let back = objects.get(&name(m)).await.unwrap().unwrap();
        assert_eq!((back.id.as_str(), back.dropped_at), (m_id.as_str(), None));
        // The grants come back as they were: the owner still alters it, a
        // role that held nothing on it still reads nothing.
        assert_eq!(back.owner_role.as_deref(), Some("builder"));
        assert_eq!(
            lakespace_code(bob, &format!("select count(*) from {m}")).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        query(cy, &format!("alter table {m} set comment = 'restored'"))
            .await
            .unwrap();
        assert_eq!(
            lakespace_code(cy, &undrop).await,
            "LAKESPACE_OBJECT_NOT_FOUND"
        );
        assert_eq!(
            lakespace_code(cy, &format!("undrop table {p}")).await,
            "LAKESPACE_OBJECT_NOT_FOUND"
        );
        assert!(!writer.table_exists(&ident(p)).await.unwrap());

        // DDL-010: a taken name is never overwritten; RENAME TO restores the
        // table under a free one.
        query(cy, &format!("drop table {m}")).await.unwrap();
        query(cy, &format!("create table {m} (id BIGINT)"))
            .await
            .unwrap();
        assert_eq!(lakespace_code(cy, &undrop).await, "LAKESPACE_OBJECT_EXISTS");
        // The new table does not share the dropped one's files.
        let new_location = writer
            .load_table(&ident(m))
            .await
            .unwrap()
            .metadata()
            .location()
            .to_owned();
        assert!(
            !last
                .as_deref()
                .unwrap()
                .starts_with(&format!("{new_location}/"))
        );
        let old = format!("{m}_old");
        query(cy, &format!("undrop table {m} rename to {old}"))
            .await
            .unwrap();
        let restored = writer.load_table(&ident(&old)).await.unwrap();
        assert!(restored.metadata().current_snapshot().is_some());
        assert_eq!(objects.get(&name(&old)).await.unwrap().unwrap().id, m_id);
        assert_ne!(objects.get(&name(m)).await.unwrap().unwrap().id, m_id);
        writer.drop_table(&ident(&old)).await.unwrap();

        // DDL-002: CREATE OR REPLACE TABLE makes a new table with its own
        // object ID and location and drops the old one in the same commit; a
        // reader concurrent with the swaps reads the old or the new table,
        // never a missing one.
        let replaced = objects.get(&name(m)).await.unwrap().unwrap();
        let replace = format!("create or replace table {m} (id BIGINT)");
        assert_eq!(
            lakespace_code(bob, &replace).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        let reader = {
            let channel = channel.clone();
            let m = m.to_owned();
            tokio::spawn(async move {
                let mut c = FlightSqlServiceClient::new(channel);
                c.handshake("cy", "cy-pw").await.unwrap();
                for _ in 0..40 {
                    let rows = query(&mut c, &format!("select count(*) from {m}")).await;
                    assert_eq!(rows, Ok(vec!["0".into()]));
                }
            })
        };
        for _ in 0..10 {
            query(cy, &replace).await.unwrap();
        }
        reader.await.unwrap();
        let now = objects.get(&name(m)).await.unwrap().unwrap();
        assert_ne!(now.id, replaced.id);
        assert_eq!(now.owner_role.as_deref(), Some("builder"));
        let dropped = objects.dropped(&name(m)).await.unwrap();
        assert_eq!(dropped.len(), 10, "{dropped:?}");
        assert_eq!(dropped.last().unwrap().id, replaced.id);
        // No staged table is left behind.
        let staged = writer
            .list_tables(ident(m).namespace())
            .await
            .unwrap()
            .into_iter()
            .filter(|t| t.name().contains("_lakespace_replacing_"))
            .count();
        assert_eq!(staged, 0);
        // The table it replaced is restorable under another name.
        let was = format!("{m}_was");
        query(cy, &format!("undrop table {m} rename to {was}"))
            .await
            .unwrap();
        assert!(writer.table_exists(&ident(&was)).await.unwrap());
        assert_eq!(
            objects.get(&name(&was)).await.unwrap().unwrap().id,
            dropped[0].id
        );
        writer.drop_table(&ident(&was)).await.unwrap();
        // A table a view reads is not replaced.
        query(cy, &format!("create view {v} as select id from {m}"))
            .await
            .unwrap();
        assert_eq!(
            lakespace_code(cy, &replace).await,
            "LAKESPACE_DEPENDENT_OBJECTS"
        );
        assert_eq!(objects.get(&name(m)).await.unwrap().unwrap().id, now.id);
        query(cy, &format!("drop view {v}")).await.unwrap();
        query(cy, &format!("drop table {m}")).await.unwrap();
    }

    /// Table maintenance through SQL on the gateway, as `keeper`, the owner
    /// of the table `t` (six appended files and a deletion vector) and of
    /// the table `p` partitioned by `region`:
    /// NSQL-MNT-001 (`OPTIMIZE` leaves fewer files and the same rows),
    /// NSQL-MNT-002 (it applies the deletion vectors into the rewritten
    /// files), NSQL-MNT-003 (`OPTIMIZE WHERE` on a column that is not a
    /// partition column is refused), NSQL-MNT-004 (a `DRY RUN` changes
    /// nothing) and NSQL-MNT-006 (`REMOVE ORPHAN FILES` never goes below the
    /// storage safety floor).
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore = "needs the catalog stack (engine/catalog-stack)"]
    async fn maintenance_through_sql_rewrites_files_and_keeps_its_floors() {
        use lakespace_iceberg_write::actions;
        use lakespace_testkit::write_support::{fresh_partitioned_table, pred};

        let stack = CatalogStack::load();
        let writer = catalog::connect(&stack.catalog_config(WRITER))
            .await
            .unwrap();
        let c = Coordinator {
            port: Arc::new(
                RestCommitPort::connect(&stack.catalog_config(WRITER))
                    .await
                    .unwrap(),
            ),
            store: IntentStore::postgres(&stack.engine_db_config())
                .await
                .unwrap(),
            profiles: StorageProfiles::new()
                .with_profile(LAKE_WRITE, stack.vended_profile(WRITER, None)),
            profile: LAKE_WRITE.into(),
        };
        let ns = ::iceberg::NamespaceIdent::new(WRITE_NS.into());
        if !writer.namespace_exists(&ns).await.unwrap() {
            writer
                .create_namespace(&ns, Default::default())
                .await
                .unwrap();
        }
        let name = format!("upkeep_{}", uuid::Uuid::now_v7().simple());
        let parted = format!("{name}_p");
        let ident = fresh_table(&writer, &name, FormatVersion::V3).await;
        fresh_partitioned_table(
            &writer,
            &parted,
            FormatVersion::V3,
            &[("region", "region", ::iceberg::spec::Transform::Identity)],
        )
        .await;
        let table = format!("{WRITE_NS}.{name}");
        // Six small files, one of them with 4 of its 10 rows deleted: both
        // what OPTIMIZE rewrites by default (5 small files, a file with at
        // least 30% of its rows deleted).
        for start in (0..60).step_by(10) {
            append(&c, &table, start..start + 10).await;
        }
        actions::delete_mor(&c, &table, pred(|id, _| id < 4))
            .await
            .unwrap();
        let (t, p) = (
            format!("lake.{WRITE_NS}.{name}"),
            format!("lake.{WRITE_NS}.{parted}"),
        );

        let read = stack.catalog_config(PLANNER);
        let write = stack.catalog_config(WRITER);
        let upkeep = stack.catalog_config(MAINTENANCE);
        let dir = dir();
        let text = serde_json::json!({
            "listen": "127.0.0.1:0",
            "coordinator": {"name": name, "db": stack.engine_db_config()},
            "databases": [{"name": "lake", "iceberg": {
                "uri": read.uri, "warehouse": read.warehouse,
                "credential": read.credential, "scope": read.scope,
                "lake_root": stack.lake_root(),
                "storage": {"s3.region": "us-east-1", "s3.path-style-access": "true"},
                "ddl_credential": write.credential,
                "maintenance_credential": upkeep.credential,
                "engine_db": stack.engine_db_config()}}],
            "users": [
                {"name": "kim", "salt": "0a0b", "password_sha256": password_hash("0a0b", "kim-pw"),
                 "default_role": "keeper", "roles": ["keeper"]}
            ],
            "roles": [
                {"name": "keeper", "grants": [{"table": t}, {"table": p}],
                 "privileges": [{"privilege": "ownership", "on": t},
                                {"privilege": "ownership", "on": p}]}
            ]
        });
        let path = dir.join("gateway.json");
        std::fs::write(&path, text.to_string()).unwrap();
        let (mut child, address) = start(&path);
        let channel = Channel::from_shared(format!("http://{address}"))
            .unwrap()
            .connect()
            .await
            .unwrap();
        let mut kim = FlightSqlServiceClient::new(channel);
        kim.handshake("kim", "kim-pw").await.unwrap();
        let jobs = MaintenanceScheduler::connect(&stack.engine_db_config())
            .await
            .unwrap();

        let rows = format!("select count(*), sum(id), sum(qty) from {t}");
        let before = query(&mut kim, &rows).await.unwrap();
        assert_eq!(before, ["56|1764|1764"]);
        // snapshot_count, data_file_count, delete_vector_ratio.
        let health = |kim: &mut FlightSqlServiceClient<Channel>| {
            let sql = format!("show table health like '{name}' in schema lake.{WRITE_NS}");
            let mut kim = kim.clone();
            async move {
                let rows = query(&mut kim, &sql).await.unwrap();
                assert_eq!(rows.len(), 1, "{rows:?}");
                let h: Vec<String> = rows[0].split('|').map(str::to_owned).collect();
                (
                    h[3].parse::<i64>().unwrap(),
                    h[4].parse::<i64>().unwrap(),
                    h[6].parse::<f64>().unwrap(),
                )
            }
        };
        let (snapshots, files, deleted) = health(&mut kim).await;
        assert!(files >= 6, "{files}");
        assert!(deleted > 0.0, "{deleted}");

        // MNT-004: a dry run reports and changes nothing.
        let dry = query(
            &mut kim,
            &format!("alter table {t} expire snapshots retain last 1 dry run"),
        )
        .await
        .unwrap();
        assert!(dry[0].starts_with("DRY_RUN|NULL|{"), "{dry:?}");
        assert_eq!(health(&mut kim).await.0, snapshots);
        assert_eq!(
            writer
                .load_table(&ident)
                .await
                .unwrap()
                .metadata()
                .snapshots()
                .count() as i64,
            snapshots
        );
        assert!(jobs.jobs(&table).await.unwrap().is_empty());

        // MNT-003: OPTIMIZE WHERE limits the rewrite to partitions; a
        // predicate on any other column is refused before any job.
        for (target, filter, code) in [
            (&t, "id > 0", "LAKESPACE_INVALID_PROPERTY"),
            (&p, "id > 0", "LAKESPACE_INVALID_PROPERTY"),
            (
                &p,
                "region = 'north' and qty > 1",
                "LAKESPACE_INVALID_PROPERTY",
            ),
            (&p, "region = 'north'", "LAKESPACE_FEATURE_UNSUPPORTED"),
        ] {
            assert_eq!(
                lakespace_code(
                    &mut kim,
                    &format!("alter table {target} optimize where {filter}")
                )
                .await,
                code,
                "{target} {filter}"
            );
        }
        assert!(jobs.jobs(&table).await.unwrap().is_empty());

        // MNT-001 and MNT-002: OPTIMIZE runs as a job; afterwards fewer
        // files, no deletion vector, and the same rows.
        let queued = query(&mut kim, &format!("alter table {t} optimize"))
            .await
            .unwrap();
        let fields: Vec<&str> = queued[0].split('|').collect();
        assert_eq!(fields[0], "QUEUED", "{queued:?}");
        let job_id = fields[1].to_owned();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(120);
        let done = loop {
            let job = jobs
                .jobs(&table)
                .await
                .unwrap()
                .into_iter()
                .find(|j| j.job_id == job_id)
                .unwrap();
            if job.state.is_terminal() {
                break job;
            }
            assert!(std::time::Instant::now() < deadline, "{job:?}");
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        };
        assert_eq!(done.state, JobState::Succeeded, "{done:?}");
        let (_, files_after, deleted_after) = health(&mut kim).await;
        assert!(files_after < files, "{files} -> {files_after}");
        assert_eq!(deleted_after, 0.0);
        assert_eq!(query(&mut kim, &rows).await.unwrap(), before);
        let optimized = writer.load_table(&ident).await.unwrap();
        assert_eq!(
            optimized
                .metadata()
                .current_snapshot()
                .unwrap()
                .summary()
                .operation,
            ::iceberg::spec::Operation::Replace
        );

        // MNT-006: an unreferenced file younger than the safety floor is
        // kept although the statement asks for a shorter age.
        let orphan = format!(
            "{}/data/orphan-{}.parquet",
            optimized.metadata().location(),
            uuid::Uuid::now_v7().simple()
        );
        let io = c.file_io(&table, &orphan).await.unwrap();
        io.new_output(&orphan)
            .unwrap()
            .write(b"not referenced".to_vec().into())
            .await
            .unwrap();
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        let swept = query(
            &mut kim,
            &format!("alter table {t} remove orphan files older than 1 seconds dry run"),
        )
        .await
        .unwrap();
        assert!(swept[0].starts_with("DRY_RUN|NULL|{"), "{swept:?}");
        let report: serde_json::Value =
            serde_json::from_str(swept[0].splitn(3, '|').nth(2).unwrap()).unwrap();
        assert!(report["too_young"].as_u64().unwrap() >= 1, "{report}");
        assert_eq!(report["candidates"], serde_json::json!([]), "{report}");
        assert!(io.exists(&orphan).await.unwrap());
        io.delete(&orphan).await.unwrap();

        child.kill().ok();
        child.wait().ok();
        let logs = child.take_stderr();
        for (key, value) in stack.secrets() {
            assert!(!logs.contains(&value), "the gateway's output carries {key}");
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    /// NSQL-DDL-020: link a PostgreSQL database, enforce its dependency on
    /// the connection, and refuse writes before opening the source. The CI
    /// PostgreSQL stack also reads a real table through the HTTPS broker.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore = "needs the catalog stack (engine/catalog-stack)"]
    async fn a_linked_database_is_read_only_and_retains_its_connection() {
        let stack = CatalogStack::load();
        let dir = dir();
        let ca = dir.join("ca.pem");
        let generated = std::process::Command::new("openssl")
            .current_dir(&dir)
            .args([
                "req",
                "-x509",
                "-newkey",
                "rsa:2048",
                "-nodes",
                "-days",
                "1",
                "-subj",
                "/CN=localhost",
                "-keyout",
                "tls.key",
                "-out",
                "ca.pem",
            ])
            .output()
            .unwrap();
        assert!(generated.status.success());
        let signing = dir.join("signing");
        std::fs::write(&signing, "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=").unwrap();
        let suffix = uuid::Uuid::now_v7().simple();
        let db = format!("linked_{suffix}");
        let conn = format!("source_{suffix}");
        let config = serde_json::json!({
            "listen":"127.0.0.1:0",
            "coordinator":{"name":format!("linked-{suffix}"),"db":stack.engine_db_config()},
            "postgres_reader":{"broker_url":"https://localhost:1/postgres-reader",
                "broker_ca":ca,"source_ca":ca,"signing_key_id":"ci","signing_key":{"file":signing},"tenant":"tenant"},
            "users":[{"name":"ada","salt":"0a0b","password_sha256":password_hash("0a0b","pw"),
                      "default_role":"admin","roles":["admin"]}],
            "roles":[{"name":"admin","grants":[],"privileges":[
                {"privilege":"create connection","on":"account"},{"privilege":"create database","on":"account"}]}]
        });
        let path = dir.join("gateway.json");
        std::fs::write(&path, config.to_string()).unwrap();
        let (_gateway, address) = start(&path);
        let mut ada = super::transactions::client(&address).await;
        ada.handshake("ada", "pw").await.unwrap();
        query(&mut ada, &format!("CREATE CONNECTION {conn} TYPE=POSTGRES ENDPOINT='localhost:5432/sales' SECRET='lakespace://{conn}'")).await.unwrap();
        query(
            &mut ada,
            &format!("CREATE DATABASE {db} FROM CONNECTION {conn}"),
        )
        .await
        .unwrap();
        assert_eq!(
            lakespace_code(&mut ada, &format!("DELETE FROM {db}.public.orders")).await,
            "LAKESPACE_FEATURE_UNSUPPORTED"
        );
        assert_eq!(
            lakespace_code(&mut ada, &format!("DROP CONNECTION {conn}")).await,
            "LAKESPACE_DEPENDENT_OBJECTS"
        );
        query(&mut ada, &format!("DROP DATABASE {db}"))
            .await
            .unwrap();
        query(&mut ada, &format!("DROP CONNECTION {conn}"))
            .await
            .unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// Connections through the gateway (NSQL-DDL-021): the engine database
    /// keeps a connection's secret reference, never a credential;
    /// `DESCRIBE CONNECTION` and `SHOW CONNECTIONS` return that reference to
    /// a role that may use the connection and nothing to one that may not; a
    /// credential written as `SECRET` or inside `ENDPOINT` is refused without
    /// being repeated, and the table refuses it even when written directly.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore = "needs the catalog stack (engine/catalog-stack)"]
    async fn connections_keep_a_secret_reference_and_never_a_credential() {
        let stack = CatalogStack::load();
        let read = stack.catalog_config(PLANNER);
        let name = format!("src_{}", uuid::Uuid::now_v7().simple());
        let dir = dir();
        let text = serde_json::json!({
            "listen": "127.0.0.1:0",
            "coordinator": {"name": name.replace('_', "-"), "db": stack.engine_db_config()},
            "databases": [{"name": "lake", "iceberg": {
                "uri": read.uri, "warehouse": read.warehouse,
                "credential": read.credential, "scope": read.scope,
                "lake_root": stack.lake_root(),
                "storage": {"s3.region": "us-east-1", "s3.path-style-access": "true"}}}],
            "users": [
                {"name": "ada", "salt": "0a0b", "password_sha256": password_hash("0a0b", "ada-pw"),
                 "default_role": "admin", "roles": ["admin"]},
                {"name": "una", "salt": "0c0d", "password_sha256": password_hash("0c0d", "una-pw"),
                 "default_role": "user_role", "roles": ["user_role"]},
                {"name": "sid", "salt": "0e0f", "password_sha256": password_hash("0e0f", "sid-pw"),
                 "default_role": "stranger", "roles": ["stranger"]}
            ],
            "roles": [
                {"name": "admin", "grants": [],
                 "privileges": [{"privilege": "create connection", "on": "account"}]},
                {"name": "user_role", "grants": [],
                 "privileges": [{"kind": "connection", "privilege": "usage", "on": name}]},
                {"name": "stranger", "grants": []}
            ]
        });
        let path = dir.join("gateway.json");
        std::fs::write(&path, text.to_string()).unwrap();
        let (mut child, address) = start(&path);
        let channel = Channel::from_shared(format!("http://{address}"))
            .unwrap()
            .connect()
            .await
            .unwrap();
        let mut ada = FlightSqlServiceClient::new(channel.clone());
        ada.handshake("ada", "ada-pw").await.unwrap();
        let mut una = FlightSqlServiceClient::new(channel.clone());
        una.handshake("una", "una-pw").await.unwrap();
        let mut sid = FlightSqlServiceClient::new(channel);
        sid.handshake("sid", "sid-pw").await.unwrap();
        let (pg, connection) =
            tokio_postgres::connect(&stack.engine_db_config(), tokio_postgres::NoTls)
                .await
                .unwrap();
        tokio::spawn(connection);
        async fn stored(pg: &tokio_postgres::Client, name: &str) -> Vec<String> {
            pg.query(
                "SELECT connector_type, endpoint, secret_ref, owner_role \
                 FROM lakespace_engine.engine_connections WHERE connection_name = $1",
                &[&name],
            )
            .await
            .unwrap()
            .iter()
            .map(|r| {
                (0..4)
                    .map(|i| r.get::<_, Option<String>>(i).unwrap_or_default())
                    .collect::<Vec<_>>()
                    .join("|")
            })
            .collect()
        }

        // A credential is refused before anything is stored, and the
        // error never repeats it.
        for (endpoint, secret) in [
            ("pg.internal:5432/sales", "hunter2-canary"),
            ("pg.internal:5432/sales", "sales:hunter2-canary"),
            (
                "sales:hunter2-canary@pg.internal:5432/sales",
                "aws://lakespace/sales",
            ),
            (
                "pg.internal:5432/sales?password=hunter2-canary",
                "aws://lakespace/sales",
            ),
        ] {
            let sql = format!(
                "create connection {name} type = postgres endpoint = '{endpoint}' secret = '{secret}'"
            );
            match ada.execute(sql.clone(), None).await {
                Err(arrow_flight::error::FlightError::Tonic(s)) => {
                    let code = s
                        .metadata()
                        .get("lakespace-code")
                        .unwrap()
                        .to_str()
                        .unwrap();
                    assert_eq!(code, "LAKESPACE_INVALID_PROPERTY", "{sql}");
                    assert!(!s.message().contains("hunter2"), "{}", s.message());
                    let hint = s
                        .metadata()
                        .get("lakespace-hint")
                        .map(|h| h.to_str().unwrap().to_owned())
                        .unwrap_or_default();
                    assert!(!hint.contains("hunter2"), "{hint}");
                }
                other => panic!("{sql}: expected a refusal, got {other:?}"),
            }
        }
        assert!(stored(&pg, &name).await.is_empty());

        // Creating needs CREATE CONNECTION on the account.
        let create = format!(
            "create connection {name} type = postgres endpoint = 'pg.internal:5432/sales' \
             secret = 'aws://lakespace/sales-reader' comment = 'sales replica'"
        );
        assert_eq!(
            lakespace_code(&mut una, &create).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        query(&mut ada, &create).await.unwrap();
        assert_eq!(
            stored(&pg, &name).await,
            ["POSTGRES|pg.internal:5432/sales|aws://lakespace/sales-reader|admin"]
        );
        assert_eq!(
            lakespace_code(&mut ada, &create).await,
            "LAKESPACE_OBJECT_EXISTS"
        );

        // The reference, and only to a role that may use the connection.
        let describe = format!("describe connection {name}");
        let described = query(&mut ada, &describe).await.unwrap();
        assert!(
            described.contains(&"secret|aws://lakespace/sales-reader|NULL|USER".to_owned()),
            "{described:?}"
        );
        assert!(
            described.contains(&"type|POSTGRES|NULL|USER".to_owned()),
            "{described:?}"
        );
        assert_eq!(query(&mut una, &describe).await.unwrap(), described);
        let like = format!("show connections like '{name}'");
        let shown = query(&mut una, &like).await.unwrap();
        assert_eq!(shown.len(), 1, "{shown:?}");
        assert!(
            shown[0].starts_with(&format!(
                "{name}|POSTGRES|pg.internal:5432/sales|aws://lakespace/sales-reader|admin|"
            )),
            "{shown:?}"
        );
        assert_eq!(
            lakespace_code(&mut sid, &describe).await,
            "LAKESPACE_OBJECT_NOT_FOUND"
        );
        assert!(query(&mut sid, &like).await.unwrap().is_empty());

        // Only the owner changes it; a rotated reference is stored as written.
        let rotate = format!("alter connection {name} set secret = 'lakespace://{name}'");
        assert_eq!(
            lakespace_code(&mut una, &rotate).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        query(&mut ada, &rotate).await.unwrap();
        assert_eq!(
            stored(&pg, &name).await,
            [format!(
                "POSTGRES|pg.internal:5432/sales|lakespace://{name}|admin"
            )]
        );

        // The table refuses a credential even when written directly.
        let direct = pg
            .execute(
                "UPDATE lakespace_engine.engine_connections SET secret_ref = 'hunter2-canary' \
                 WHERE connection_name = $1",
                &[&name],
            )
            .await
            .unwrap_err();
        assert_eq!(
            direct.code(),
            Some(&tokio_postgres::error::SqlState::CHECK_VIOLATION)
        );

        assert_eq!(
            lakespace_code(&mut una, &format!("drop connection {name}")).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        query(&mut ada, &format!("drop connection {name}"))
            .await
            .unwrap();
        assert!(stored(&pg, &name).await.is_empty());
        assert_eq!(
            lakespace_code(&mut ada, &describe).await,
            "LAKESPACE_OBJECT_NOT_FOUND"
        );

        child.kill().ok();
        child.wait().ok();
        let logs = child.take_stderr();
        assert!(
            !logs.contains("hunter2"),
            "the gateway's output carries a refused credential"
        );
        for (key, value) in stack.secrets() {
            assert!(!logs.contains(&value), "the gateway's output carries {key}");
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    /// Stages through the gateway (grammar/pipelines.md §1): the engine
    /// database keeps a stage as an object of its schema with its folder
    /// and format, owned by the creating role; `SHOW` and `DESCRIBE` reach a
    /// role holding a privilege on it and nobody else, and never show a
    /// storage location; only the owner changes it; `OR REPLACE` makes a new
    /// object; the table refuses a folder that leaves the stage even when
    /// written directly. Without stage credentials configured, `LIST` and
    /// `REMOVE` are refused after the privilege check.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore = "needs the catalog stack (engine/catalog-stack)"]
    async fn stages_are_schema_objects_with_their_own_privileges() {
        let stack = CatalogStack::load();
        let db = format!("stages_{}", uuid::Uuid::now_v7().simple());
        let read = stack.catalog_config(PLANNER);
        let write = stack.catalog_config(WRITER);
        let writer = catalog::connect(&write).await.unwrap();
        let ns = ::iceberg::NamespaceIdent::new(WRITE_NS.into());
        if !writer.namespace_exists(&ns).await.unwrap() {
            writer
                .create_namespace(&ns, Default::default())
                .await
                .unwrap();
        }
        let schema = format!("{db}.{WRITE_NS}");
        let stage = format!("{schema}.landing");
        let settings = serde_json::json!({
            "listen":"127.0.0.1:0",
            "coordinator":{"name":db,"db":stack.engine_db_config()},
            "databases":[{"name":db,"iceberg":{"uri":read.uri,"warehouse":read.warehouse,"credential":read.credential,
                "scope":read.scope,"lake_root":stack.lake_root(),"storage":{"s3.region":"us-east-1","s3.path-style-access":"true"},
                "ddl_credential":write.credential,"engine_db":stack.engine_db_config()}}],
            "users":[
                {"name":"mia","salt":"0a0b","password_sha256":password_hash("0a0b","mia-pw"),"default_role":"maker","roles":["maker"]},
                {"name":"rui","salt":"0c0d","password_sha256":password_hash("0c0d","rui-pw"),"default_role":"reader","roles":["reader"]},
                {"name":"sid","salt":"0e0f","password_sha256":password_hash("0e0f","sid-pw"),"default_role":"stranger","roles":["stranger"]}],
            "roles":[
                {"name":"maker","grants":[],"privileges":[{"privilege":"create stage","on":schema}]},
                {"name":"reader","grants":[],"privileges":[{"kind":"stage","privilege":"read","on":stage}]},
                {"name":"stranger","grants":[]}]
        });
        let dir = dir();
        let path = dir.join("gateway.json");
        std::fs::write(&path, settings.to_string()).unwrap();
        let (mut child, address) = start(&path);
        let channel = Channel::from_shared(format!("http://{address}"))
            .unwrap()
            .connect()
            .await
            .unwrap();
        let mut mia = FlightSqlServiceClient::new(channel.clone());
        mia.handshake("mia", "mia-pw").await.unwrap();
        let mut rui = FlightSqlServiceClient::new(channel.clone());
        rui.handshake("rui", "rui-pw").await.unwrap();
        let mut sid = FlightSqlServiceClient::new(channel);
        sid.handshake("sid", "sid-pw").await.unwrap();
        let (pg, connection) =
            tokio_postgres::connect(&stack.engine_db_config(), tokio_postgres::NoTls)
                .await
                .unwrap();
        tokio::spawn(connection);
        async fn stored(pg: &tokio_postgres::Client, db: &str) -> Vec<String> {
            pg.query(
                "SELECT o.object_id::text, o.object_name, o.owner_role, o.revision::text, \
                   coalesce(s.path, '-'), coalesce(s.format_type, '-'), \
                   coalesce(s.header::text, '-'), coalesce(o.comment, '-') \
                 FROM lakespace_engine.engine_objects o \
                 JOIN lakespace_engine.engine_stages s ON s.stage_id = o.object_id \
                 WHERE o.database_name = $1 AND o.dropped_at IS NULL",
                &[&db],
            )
            .await
            .unwrap()
            .iter()
            .map(|r| {
                (0..8)
                    .map(|i| r.get::<_, String>(i))
                    .collect::<Vec<_>>()
                    .join("|")
            })
            .collect()
        }

        // Creating needs CREATE STAGE on the schema; the creator owns it.
        let create = format!(
            "create stage {stage} path = 'daily/' \
             format = (type = csv header = true null_if = ('', 'NA')) comment = 'partner drops'"
        );
        assert_eq!(
            lakespace_code(&mut rui, &create).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        query(&mut mia, &create).await.unwrap();
        let rows = stored(&pg, &db).await;
        assert_eq!(rows.len(), 1, "{rows:?}");
        let (first_id, rest) = rows[0].split_once('|').unwrap();
        assert_eq!(rest, "landing|maker|1|daily|CSV|true|partner drops");
        assert_eq!(
            lakespace_code(&mut mia, &create).await,
            "LAKESPACE_OBJECT_EXISTS"
        );
        query(
            &mut mia,
            &create.replace("create stage", "create stage if not exists"),
        )
        .await
        .unwrap();

        // A role with READ sees it, property by property, without a
        // location; a role without a privilege learns nothing.
        let described = query(&mut rui, &format!("describe stage {stage}"))
            .await
            .unwrap();
        assert!(
            described
                .iter()
                .any(|r| r.starts_with("format|(TYPE = CSV HEADER = TRUE NULL_IF = ('', 'NA'))|")),
            "{described:?}"
        );
        assert!(described.iter().any(|r| r.starts_with("type|INTERNAL|")));
        assert!(described.iter().any(|r| r.starts_with("path|daily|")));
        assert!(
            described
                .iter()
                .all(|r| !r.contains("s3://") && !r.contains("_stages")),
            "{described:?}"
        );
        let shown = query(&mut rui, &format!("show stages in schema {schema}"))
            .await
            .unwrap();
        assert_eq!(shown.len(), 1);
        assert!(shown[0].starts_with(&format!("landing|{db}|{WRITE_NS}|INTERNAL|")));
        assert!(
            query(&mut sid, &format!("show stages in database {db}"))
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            lakespace_code(&mut sid, &format!("describe stage {stage}")).await,
            "LAKESPACE_OBJECT_NOT_FOUND"
        );
        // A stage is not a table.
        let tables = query(&mut mia, &format!("show tables in schema {schema}"))
            .await
            .unwrap();
        assert!(
            tables.iter().all(|r| !r.split('|').any(|c| c == "landing")),
            "{tables:?}"
        );

        // Its files need stage credentials, not configured here; the
        // privilege check comes first.
        assert_eq!(
            lakespace_code(&mut rui, &format!("list @{stage}")).await,
            "LAKESPACE_FEATURE_UNSUPPORTED"
        );
        assert_eq!(
            lakespace_code(&mut sid, &format!("list @{stage}")).await,
            "LAKESPACE_OBJECT_NOT_FOUND"
        );
        assert_eq!(
            lakespace_code(&mut rui, &format!("remove @{stage}")).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        assert_eq!(
            lakespace_code(
                &mut mia,
                &format!("create stage {schema}.external connection = partner")
            )
            .await,
            "LAKESPACE_OBJECT_NOT_FOUND"
        );

        // Only the owner changes it; each change moves the revision.
        assert_eq!(
            lakespace_code(&mut rui, &format!("alter stage {stage} set comment = 'x'")).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        assert_eq!(
            lakespace_code(&mut rui, &format!("drop stage {stage}")).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        query(
            &mut mia,
            &format!("alter stage {stage} set path = 'weekly' format = (type = parquet)"),
        )
        .await
        .unwrap();
        query(&mut mia, &format!("alter stage {stage} unset comment"))
            .await
            .unwrap();
        assert_eq!(
            stored(&pg, &db).await,
            [format!("{first_id}|landing|maker|3|weekly|PARQUET|-|-")]
        );

        // OR REPLACE is a new object; the old one is retired.
        query(
            &mut mia,
            &create.replace("create stage", "create or replace stage"),
        )
        .await
        .unwrap();
        let rows = stored(&pg, &db).await;
        assert_eq!(rows.len(), 1);
        assert!(!rows[0].starts_with(first_id), "{rows:?}");
        let retired: i64 = pg
            .query_one(
                "SELECT count(*) FROM lakespace_engine.engine_objects \
                 WHERE object_id = $1::text::uuid AND dropped_at IS NOT NULL",
                &[&first_id],
            )
            .await
            .unwrap()
            .get(0);
        assert_eq!(retired, 1);

        // The table refuses a folder that leaves the stage.
        let e = pg
            .execute(
                "UPDATE lakespace_engine.engine_stages SET path = '../other' \
                 WHERE stage_id = $1::text::uuid",
                &[&rows[0].split('|').next().unwrap()],
            )
            .await
            .unwrap_err();
        assert_eq!(
            e.code(),
            Some(&tokio_postgres::error::SqlState::CHECK_VIOLATION)
        );

        query(&mut mia, &format!("drop stage {stage}"))
            .await
            .unwrap();
        assert!(stored(&pg, &db).await.is_empty());
        assert_eq!(
            lakespace_code(&mut mia, &format!("drop stage {stage}")).await,
            "LAKESPACE_OBJECT_NOT_FOUND"
        );
        query(&mut mia, &format!("drop stage if exists {stage}"))
            .await
            .unwrap();

        child.kill().ok();
        child.wait().ok();
        let logs = child.take_stderr();
        for (key, value) in stack.secrets() {
            assert!(!logs.contains(&value), "the gateway's output carries {key}");
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    /// SQL functions through the gateway (grammar/ddl.md §10, NSQL-DDL-022
    /// and NSQL-DDL-024): the engine database keeps a function as an object
    /// of its schema with its arguments, return type and body as written,
    /// owned by the creating role. A role with `USAGE` calls it and lists
    /// it; a role without it is told it does not exist; a body that reads a
    /// table is refused; only the owner replaces or drops it, and a
    /// replaced function is a new object used from the next statement.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore = "needs the catalog stack (engine/catalog-stack)"]
    async fn sql_functions_are_schema_objects_called_under_the_caller() {
        let stack = CatalogStack::load();
        let db = format!("functions_{}", uuid::Uuid::now_v7().simple());
        let read = stack.catalog_config(PLANNER);
        let write = stack.catalog_config(WRITER);
        let writer = catalog::connect(&write).await.unwrap();
        let ns = ::iceberg::NamespaceIdent::new(WRITE_NS.into());
        if !writer.namespace_exists(&ns).await.unwrap() {
            writer
                .create_namespace(&ns, Default::default())
                .await
                .unwrap();
        }
        let schema = format!("{db}.{WRITE_NS}");
        let function = format!("{schema}.add_one");
        let settings = serde_json::json!({
            "listen":"127.0.0.1:0",
            "coordinator":{"name":db,"db":stack.engine_db_config()},
            "databases":[{"name":db,"iceberg":{"uri":read.uri,"warehouse":read.warehouse,"credential":read.credential,
                "scope":read.scope,"lake_root":stack.lake_root(),"storage":{"s3.region":"us-east-1","s3.path-style-access":"true"},
                "ddl_credential":write.credential,"engine_db":stack.engine_db_config()}}],
            "users":[
                {"name":"mia","salt":"0a0b","password_sha256":password_hash("0a0b","mia-pw"),"default_role":"maker","roles":["maker"]},
                {"name":"rui","salt":"0c0d","password_sha256":password_hash("0c0d","rui-pw"),"default_role":"caller","roles":["caller"]},
                {"name":"sid","salt":"0e0f","password_sha256":password_hash("0e0f","sid-pw"),"default_role":"stranger","roles":["stranger"]}],
            "roles":[
                {"name":"maker","grants":[],"privileges":[{"privilege":"create function","on":schema}]},
                {"name":"caller","grants":[],"privileges":[{"kind":"function","privilege":"usage","on":function}]},
                {"name":"stranger","grants":[]}]
        });
        let dir = dir();
        let path = dir.join("gateway.json");
        std::fs::write(&path, settings.to_string()).unwrap();
        let (mut child, address) = start(&path);
        let channel = Channel::from_shared(format!("http://{address}"))
            .unwrap()
            .connect()
            .await
            .unwrap();
        let mut mia = FlightSqlServiceClient::new(channel.clone());
        mia.handshake("mia", "mia-pw").await.unwrap();
        let mut rui = FlightSqlServiceClient::new(channel.clone());
        rui.handshake("rui", "rui-pw").await.unwrap();
        let mut sid = FlightSqlServiceClient::new(channel);
        sid.handshake("sid", "sid-pw").await.unwrap();
        let (pg, connection) =
            tokio_postgres::connect(&stack.engine_db_config(), tokio_postgres::NoTls)
                .await
                .unwrap();
        tokio::spawn(connection);
        async fn stored(pg: &tokio_postgres::Client, db: &str) -> Vec<String> {
            pg.query(
                "SELECT o.object_id::text, o.object_name, coalesce(o.owner_role, '-'), \
                   o.revision::text, array_to_string(f.parameter_names, ','), \
                   array_to_string(f.parameter_types, ','), f.return_type, f.body, \
                   coalesce(o.comment, '-') \
                 FROM lakespace_engine.engine_objects o \
                 JOIN lakespace_engine.engine_functions f ON f.function_id = o.object_id \
                 WHERE o.database_name = $1 AND o.dropped_at IS NULL",
                &[&db],
            )
            .await
            .unwrap()
            .iter()
            .map(|r| {
                (0..9)
                    .map(|i| r.get::<_, String>(i))
                    .collect::<Vec<_>>()
                    .join("|")
            })
            .collect()
        }

        // Creating needs CREATE FUNCTION on the schema; the creator owns it.
        let create = format!(
            "create function {function}(x bigint) returns bigint \
             comment = 'the next number' as 'x + 1'"
        );
        assert_eq!(
            lakespace_code(&mut rui, &create).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        query(&mut mia, &create).await.unwrap();
        let rows = stored(&pg, &db).await;
        assert_eq!(rows.len(), 1, "{rows:?}");
        let (first_id, rest) = rows[0].split_once('|').unwrap();
        assert_eq!(
            rest,
            "add_one|maker|1|x|BIGINT|BIGINT|x + 1|the next number"
        );
        assert_eq!(
            lakespace_code(&mut mia, &create).await,
            "LAKESPACE_OBJECT_EXISTS"
        );
        // A body that reads a table is refused and not recorded.
        assert_eq!(
            lakespace_code(
                &mut mia,
                &format!("create function {schema}.peek() returns bigint as '(select 1)'")
            )
            .await,
            "LAKESPACE_FEATURE_UNSUPPORTED"
        );
        assert_eq!(stored(&pg, &db).await.len(), 1);

        // A role with USAGE calls and lists it; one without learns nothing.
        assert_eq!(
            query(&mut rui, &format!("select {function}(41)"))
                .await
                .unwrap(),
            ["42"]
        );
        assert_eq!(
            lakespace_code(&mut sid, &format!("select {function}(41)")).await,
            "LAKESPACE_OBJECT_NOT_FOUND"
        );
        let shown = query(&mut rui, &format!("show user functions in schema {schema}"))
            .await
            .unwrap();
        assert_eq!(shown.len(), 1, "{shown:?}");
        assert!(
            shown[0].starts_with(&format!(
                "add_one|{db}|{WRITE_NS}|(x BIGINT)|BIGINT|SQL|x + 1|maker|"
            )),
            "{shown:?}"
        );
        assert!(
            query(&mut sid, &format!("show user functions in database {db}"))
                .await
                .unwrap()
                .is_empty()
        );
        // A function is not a table.
        let tables = query(&mut mia, &format!("show tables in schema {schema}"))
            .await
            .unwrap();
        assert!(
            tables.iter().all(|r| !r.starts_with("add_one|")),
            "{tables:?}"
        );

        // Only the owner replaces or drops it; a replacement is a new
        // object, used from the next statement.
        assert_eq!(
            lakespace_code(&mut rui, &format!("drop function {function}")).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        query(
            &mut mia,
            &format!("create or replace function {function}(x bigint) returns bigint as 'x + 10'"),
        )
        .await
        .unwrap();
        let rows = stored(&pg, &db).await;
        assert_eq!(rows.len(), 1);
        assert!(!rows[0].starts_with(first_id), "{rows:?}");
        assert_eq!(
            query(&mut rui, &format!("select {function}(41)"))
                .await
                .unwrap(),
            ["51"]
        );
        query(&mut mia, &format!("drop function {function}"))
            .await
            .unwrap();
        assert!(stored(&pg, &db).await.is_empty());
        assert_eq!(
            lakespace_code(&mut rui, &format!("select {function}(41)")).await,
            "LAKESPACE_OBJECT_NOT_FOUND"
        );
        query(&mut mia, &format!("drop function if exists {function}"))
            .await
            .unwrap();

        child.kill().ok();
        child.wait().ok();
        let logs = child.take_stderr();
        for (key, value) in stack.secrets() {
            assert!(!logs.contains(&value), "the gateway's output carries {key}");
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    /// Stage files through the gateway with credentials issued per stage
    /// (grammar/pipelines.md §1, NSQL-STG-002). `LIST` needs `READ` and `REMOVE` needs
    /// `WRITE`, each checked before any credential is issued. Each issued
    /// key is limited by its session policy to one stage's folder and the
    /// checked access: a `READ` key cannot write, cannot read another
    /// stage's files and cannot list them; a `WRITE` key cannot read. The
    /// storage user's secret and the issued keys appear in no output and
    /// no query record.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore = "needs the catalog stack (engine/catalog-stack)"]
    async fn stage_files_use_credentials_issued_for_one_stage() {
        use datafusion::object_store::path::Path as ObjectPath;
        use datafusion::object_store::{ObjectStore, ObjectStoreExt, PutPayload};
        use futures::StreamExt;
        use lakespace_gateway::config::GatewayConfig;
        use lakespace_gateway::iceberg_source::profile_name;
        use lakespace_gateway::stage_vending::StageVendor;
        use lakespace_sql::plan::stages::{
            ResolvedStage, StageAccess, StageLocation, StageStorage, StageStore,
        };

        let stack = CatalogStack::load();
        let db = format!("stagefiles_{}", uuid::Uuid::now_v7().simple());
        let read = stack.catalog_config(PLANNER);
        let write = stack.catalog_config(WRITER);
        let writer = catalog::connect(&write).await.unwrap();
        let ns = ::iceberg::NamespaceIdent::new(WRITE_NS.into());
        if !writer.namespace_exists(&ns).await.unwrap() {
            writer
                .create_namespace(&ns, Default::default())
                .await
                .unwrap();
        }
        let schema = format!("{db}.{WRITE_NS}");
        let stage = format!("{schema}.landing");
        let other = format!("{schema}.elsewhere");
        let dir = dir();
        let secret_file = dir.join("stage-vendor-secret");
        std::fs::write(&secret_file, stack.stage_vendor_secret()).unwrap();
        let settings = serde_json::json!({
            "listen":"127.0.0.1:0",
            "coordinator":{"name":db,"db":stack.engine_db_config()},
            "databases":[{"name":db,"iceberg":{"uri":read.uri,"warehouse":read.warehouse,"credential":read.credential,
                "scope":read.scope,"lake_root":stack.lake_root(),"storage":{"s3.region":"us-east-1","s3.path-style-access":"true"},
                "ddl_credential":write.credential,"engine_db":stack.engine_db_config(),
                "stage_vendor":{"sts_endpoint":stack.s3_endpoint(),"s3_endpoint":stack.s3_endpoint(),
                    "access_key_id":stack.stage_vendor_access_key(),
                    "secret_key":{"file":secret_file.to_string_lossy()}}}}],
            "users":[
                {"name":"mia","salt":"0a0b","password_sha256":password_hash("0a0b","mia-pw"),"default_role":"maker","roles":["maker"]},
                {"name":"rui","salt":"0c0d","password_sha256":password_hash("0c0d","rui-pw"),"default_role":"reader","roles":["reader"]},
                {"name":"wes","salt":"0e0e","password_sha256":password_hash("0e0e","wes-pw"),"default_role":"cleaner","roles":["cleaner"]},
                {"name":"sid","salt":"0e0f","password_sha256":password_hash("0e0f","sid-pw"),"default_role":"stranger","roles":["stranger"]}],
            "roles":[
                {"name":"maker","grants":[],"privileges":[{"privilege":"create stage","on":schema}]},
                {"name":"reader","grants":[],"privileges":[{"kind":"stage","privilege":"read","on":stage}]},
                {"name":"cleaner","grants":[],"privileges":[{"kind":"stage","privilege":"write","on":stage}]},
                {"name":"stranger","grants":[]}]
        });
        let text = settings.to_string();
        assert!(
            !text.contains(&stack.stage_vendor_secret()),
            "the configuration holds the secret"
        );
        let path = dir.join("gateway.json");
        std::fs::write(&path, &text).unwrap();
        let (mut child, address) = start(&path);
        let channel = Channel::from_shared(format!("http://{address}"))
            .unwrap()
            .connect()
            .await
            .unwrap();
        let sign_in = async |user: &str| {
            let mut c = FlightSqlServiceClient::new(channel.clone());
            c.handshake(user, &format!("{user}-pw")).await.unwrap();
            c
        };
        let mut mia = sign_in("mia").await;
        let mut rui = sign_in("rui").await;
        let mut wes = sign_in("wes").await;
        let mut sid = sign_in("sid").await;
        let (pg, connection) =
            tokio_postgres::connect(&stack.engine_db_config(), tokio_postgres::NoTls)
                .await
                .unwrap();
        tokio::spawn(connection);

        query(&mut mia, &format!("create stage {stage}"))
            .await
            .unwrap();
        query(&mut mia, &format!("create stage {other}"))
            .await
            .unwrap();
        let id_of = async |name: &str| -> (String, i64) {
            let row = pg
                .query_one(
                    "SELECT object_id::text, revision FROM lakespace_engine.engine_objects \
                     WHERE database_name = $1 AND object_name = $2 AND kind = 'stage' \
                       AND dropped_at IS NULL",
                    &[&db, &name],
                )
                .await
                .unwrap();
            (row.get(0), row.get(1))
        };
        let (landing_id, landing_rev) = id_of("landing").await;
        let (other_id, other_rev) = id_of("elsewhere").await;

        // The test issues keys the way a statement does, after its own
        // (here: assumed) check, to place files and probe each key's limits.
        let vendor = StageVendor::open(&GatewayConfig::parse(&text).unwrap())
            .unwrap()
            .expect("a stage vendor is configured");
        let resolved = |name: &str, id: &str, revision: i64, access: StageAccess| ResolvedStage {
            name: datafusion::common::TableReference::full(db.as_str(), WRITE_NS, name),
            id: id.to_string(),
            revision,
            location: StageLocation::Internal {
                prefix: format!("{}/_stages/{id}/", stack.lake_root()),
                profile: profile_name(&db),
            },
            path: None,
            format: None,
            access,
        };
        let landing_write = vendor
            .store(&resolved(
                "landing",
                &landing_id,
                landing_rev,
                StageAccess::Write,
            ))
            .await
            .unwrap();
        let file = |s: &StageStore, name: &str| {
            ObjectPath::parse(format!("{}/{name}", s.root.as_ref())).unwrap()
        };
        for (name, body) in [
            ("in/a.csv", "a,b\n1,2\n"),
            ("in/b.csv", "a,b\n3,4\n"),
            ("top.csv", "a\n5\n"),
        ] {
            landing_write
                .store
                .put(
                    &file(&landing_write, name),
                    PutPayload::from(body.as_bytes().to_vec()),
                )
                .await
                .unwrap();
        }
        let other_write = vendor
            .store(&resolved(
                "elsewhere",
                &other_id,
                other_rev,
                StageAccess::Write,
            ))
            .await
            .unwrap();
        other_write
            .store
            .put(
                &file(&other_write, "secret.csv"),
                PutPayload::from(b"x\n1\n".to_vec()),
            )
            .await
            .unwrap();

        // A READ key: reads its own stage's files and lists them, and
        // nothing else.
        let landing_read = vendor
            .store(&resolved(
                "landing",
                &landing_id,
                landing_rev,
                StageAccess::Read,
            ))
            .await
            .unwrap();
        let got = landing_read
            .store
            .get(&file(&landing_read, "top.csv"))
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap();
        assert_eq!(&got[..], b"a\n5\n");
        let denied = |r: Result<(), datafusion::object_store::Error>, what: &str| match r {
            Err(
                datafusion::object_store::Error::PermissionDenied { .. }
                | datafusion::object_store::Error::Unauthenticated { .. },
            ) => {}
            Err(datafusion::object_store::Error::Generic { source, .. })
                if source.to_string().contains("403")
                    || source.to_string().contains("AccessDenied") => {}
            other => panic!("{what}: expected a refusal, got {other:?}"),
        };
        denied(
            landing_read
                .store
                .put(
                    &file(&landing_read, "new.csv"),
                    PutPayload::from(b"no".to_vec()),
                )
                .await
                .map(|_| ()),
            "a READ key writes",
        );
        denied(
            landing_read
                .store
                .delete(&file(&landing_read, "top.csv"))
                .await,
            "a READ key deletes",
        );
        denied(
            landing_read
                .store
                .get(&file(&other_write, "secret.csv"))
                .await
                .map(|_| ()),
            "a READ key reads another stage",
        );
        denied(
            landing_read
                .store
                .list(Some(&other_write.root))
                .try_collect::<Vec<_>>()
                .await
                .map(|_| ()),
            "a READ key lists another stage",
        );
        denied(
            landing_read
                .store
                .list(None)
                .try_collect::<Vec<_>>()
                .await
                .map(|_| ()),
            "a READ key lists the bucket",
        );
        // A WRITE key: writes and removes, never reads.
        denied(
            landing_write
                .store
                .get(&file(&landing_write, "top.csv"))
                .await
                .map(|_| ()),
            "a WRITE key reads",
        );
        denied(
            landing_write
                .store
                .put(
                    &file(&other_write, "planted.csv"),
                    PutPayload::from(b"no".to_vec()),
                )
                .await
                .map(|_| ()),
            "a WRITE key writes another stage",
        );

        // LIST needs READ; the files are named below the stage.
        let listed = query(&mut rui, &format!("list @{stage}")).await.unwrap();
        let names: Vec<&str> = listed
            .iter()
            .map(|r| r.split('|').next().unwrap())
            .collect();
        assert_eq!(names, ["in/a.csv", "in/b.csv", "top.csv"], "{listed:?}");
        assert!(listed[2].starts_with("top.csv|4|"), "{listed:?}");
        assert!(
            listed
                .iter()
                .all(|r| !r.contains("s3://") && !r.contains("_stages"))
        );
        let inside = query(&mut rui, &format!("list @{stage}/in")).await.unwrap();
        assert_eq!(inside.len(), 2, "{inside:?}");
        let liked = query(&mut rui, &format!("list @{stage} like '%top%'"))
            .await
            .unwrap();
        assert_eq!(liked.len(), 1, "{liked:?}");
        assert_eq!(
            lakespace_code(&mut sid, &format!("list @{stage}")).await,
            "LAKESPACE_OBJECT_NOT_FOUND"
        );
        assert_eq!(
            lakespace_code(&mut rui, &format!("list @{other}")).await,
            "LAKESPACE_OBJECT_NOT_FOUND"
        );
        // A WRITE holder may not list, and a READ holder may not remove.
        assert_eq!(
            lakespace_code(&mut wes, &format!("list @{stage}")).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        assert_eq!(
            lakespace_code(&mut rui, &format!("remove @{stage}")).await,
            "LAKESPACE_PERMISSION_DENIED"
        );

        // REMOVE needs WRITE and removes only what it names.
        assert_eq!(
            query(&mut wes, &format!("remove @{stage}/in"))
                .await
                .unwrap(),
            ["2"]
        );
        let left = query(&mut rui, &format!("list @{stage}")).await.unwrap();
        assert_eq!(left.len(), 1, "{left:?}");
        assert!(left[0].starts_with("top.csv|"));
        assert_eq!(
            query(&mut wes, &format!("remove @{stage} like '%none%'"))
                .await
                .unwrap(),
            ["0"]
        );
        // The other stage is untouched.
        let others: Vec<_> = other_write
            .store
            .list(Some(&other_write.root))
            .try_collect()
            .await
            .unwrap();
        assert_eq!(others.len(), 1);

        // The owner, as maker, lists through its ownership.
        assert_eq!(
            query(&mut mia, &format!("list @{stage}"))
                .await
                .unwrap()
                .len(),
            1
        );

        child.kill().ok();
        child.wait().ok();
        let logs = child.take_stderr();
        for (key, value) in stack.secrets() {
            assert!(!logs.contains(&value), "the gateway's output carries {key}");
        }
        assert!(
            !vendor.contains_secret(logs.as_bytes()),
            "the gateway's output carries a stage key"
        );
        // The statements' records carry no secret or key either.
        let records: Vec<String> = pg
            .query(
                "SELECT concat_ws('|', q.principal, q.role, q.state, q.error_code, q.reason) \
                 FROM lakespace_engine.gateway_queries q \
                 JOIN lakespace_engine.gateway_instances i USING (instance_id) \
                 WHERE i.name = $1",
                &[&db],
            )
            .await
            .unwrap()
            .iter()
            .map(|r| r.get(0))
            .collect();
        assert!(records.len() >= 10, "{records:?}");
        assert!(
            records
                .iter()
                .any(|r| r.contains("LAKESPACE_PERMISSION_DENIED"))
        );
        for r in &records {
            assert!(
                !vendor.contains_secret(r.as_bytes()),
                "a query record carries a stage key"
            );
            assert!(!r.contains(&stack.stage_vendor_secret()));
        }

        for store in [&landing_write, &other_write] {
            let all: Vec<_> = store
                .store
                .list(Some(&store.root))
                .try_collect()
                .await
                .unwrap();
            let locations = futures::stream::iter(all.into_iter().map(|m| Ok(m.location))).boxed();
            let _: Vec<_> = store.store.delete_stream(locations).collect().await;
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    /// An external stage on an S3 connection (grammar/pipelines.md §1):
    /// files stay where a producer wrote them, outside the lake root. `LIST`
    /// as a role with `READ` shows them with their sizes and ETags through
    /// a read key issued for the connection's prefix; writing is refused;
    /// a stage whose connection points into the lake root gets no key; and
    /// no output shows the location. The catalog stack's stage vendor may
    /// read `<lake bucket>/landing/` (`minio-init.sh`).
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore = "needs the catalog stack (engine/catalog-stack)"]
    async fn an_external_stage_lists_files_where_they_are() {
        use datafusion::object_store::path::Path as ObjectPath;
        use datafusion::object_store::{ObjectStoreExt, PutPayload};
        use object_store::aws::AmazonS3Builder;

        let stack = CatalogStack::load();
        let db = format!("extstage_{}", uuid::Uuid::now_v7().simple());
        let read = stack.catalog_config(PLANNER);
        let write = stack.catalog_config(WRITER);
        let writer = catalog::connect(&write).await.unwrap();
        let ns = ::iceberg::NamespaceIdent::new(WRITE_NS.into());
        if !writer.namespace_exists(&ns).await.unwrap() {
            writer
                .create_namespace(&ns, Default::default())
                .await
                .unwrap();
        }
        let schema = format!("{db}.{WRITE_NS}");
        let stage = format!("{schema}.drops");
        let inside = format!("{schema}.inside");
        let bucket = stack
            .lake_root()
            .trim_start_matches("s3://")
            .split('/')
            .next()
            .unwrap()
            .to_owned();
        let folder = format!("landing/{db}");
        // The producer's files, written with the lake's storage user.
        let (key, secret) = stack.lake_storage_key();
        let producer = AmazonS3Builder::new()
            .with_bucket_name(&bucket)
            .with_region("us-east-1")
            .with_endpoint(stack.s3_endpoint())
            .with_allow_http(true)
            .with_virtual_hosted_style_request(false)
            .with_access_key_id(key)
            .with_secret_access_key(secret)
            .build()
            .unwrap();
        for (name, body) in [("a.csv", "a,b\n1,2\n"), ("in/b.csv", "a\n3\n")] {
            producer
                .put(
                    &ObjectPath::parse(format!("{folder}/{name}")).unwrap(),
                    PutPayload::from(body.as_bytes().to_vec()),
                )
                .await
                .unwrap();
        }
        let etag = producer
            .head(&ObjectPath::parse(format!("{folder}/a.csv")).unwrap())
            .await
            .unwrap()
            .e_tag
            .unwrap();

        let dir = dir();
        let secret_file = dir.join("stage-vendor-secret");
        std::fs::write(&secret_file, stack.stage_vendor_secret()).unwrap();
        let settings = serde_json::json!({
            "listen":"127.0.0.1:0",
            "coordinator":{"name":db,"db":stack.engine_db_config()},
            "databases":[{"name":db,"iceberg":{"uri":read.uri,"warehouse":read.warehouse,"credential":read.credential,
                "scope":read.scope,"lake_root":stack.lake_root(),"storage":{"s3.region":"us-east-1","s3.path-style-access":"true"},
                "ddl_credential":write.credential,"engine_db":stack.engine_db_config(),
                "stage_vendor":{"sts_endpoint":stack.s3_endpoint(),"s3_endpoint":stack.s3_endpoint(),
                    "access_key_id":stack.stage_vendor_access_key(),
                    "secret_key":{"file":secret_file.to_string_lossy()}}}}],
            "users":[
                {"name":"mia","salt":"0a0b","password_sha256":password_hash("0a0b","mia-pw"),"default_role":"maker","roles":["maker"]},
                {"name":"rui","salt":"0c0d","password_sha256":password_hash("0c0d","rui-pw"),"default_role":"reader","roles":["reader"]},
                {"name":"wes","salt":"0e0e","password_sha256":password_hash("0e0e","wes-pw"),"default_role":"cleaner","roles":["cleaner"]},
                {"name":"sid","salt":"0e0f","password_sha256":password_hash("0e0f","sid-pw"),"default_role":"stranger","roles":["stranger"]}],
            "roles":[
                {"name":"maker","grants":[],"privileges":[
                    {"privilege":"create stage","on":schema},
                    {"privilege":"create connection","on":"account"}]},
                {"name":"reader","grants":[],"privileges":[{"kind":"stage","privilege":"read","on":stage}]},
                {"name":"cleaner","grants":[],"privileges":[{"kind":"stage","privilege":"write","on":stage}]},
                {"name":"stranger","grants":[]}]
        });
        let path = dir.join("gateway.json");
        std::fs::write(&path, settings.to_string()).unwrap();
        let (mut child, address) = start(&path);
        let channel = Channel::from_shared(format!("http://{address}"))
            .unwrap()
            .connect()
            .await
            .unwrap();
        let sign_in = async |user: &str| {
            let mut c = FlightSqlServiceClient::new(channel.clone());
            c.handshake(user, &format!("{user}-pw")).await.unwrap();
            c
        };
        let mut mia = sign_in("mia").await;
        let mut rui = sign_in("rui").await;
        let mut wes = sign_in("wes").await;
        let mut sid = sign_in("sid").await;

        let partner = format!("partner_{}", &db[9..21]);
        let lake = format!("lake_{}", &db[9..21]);
        query(
            &mut mia,
            &format!(
                "create connection {partner} type = s3 endpoint = 's3://{bucket}/{folder}' \
                 secret = 'aws://partner'"
            ),
        )
        .await
        .unwrap();
        query(
            &mut mia,
            &format!("create stage {stage} connection = {partner}"),
        )
        .await
        .unwrap();
        let described = query(&mut mia, &format!("describe stage {stage}"))
            .await
            .unwrap();
        assert!(
            described.iter().any(|r| r.starts_with("type|EXTERNAL|")),
            "{described:?}"
        );
        assert!(
            described.iter().all(|r| !r.contains("s3://")),
            "{described:?}"
        );

        // READ lists the producer's files, with the ETags the store gives.
        let listed = query(&mut rui, &format!("list @{stage}")).await.unwrap();
        assert_eq!(listed.len(), 2, "{listed:?}");
        assert!(listed[0].starts_with("a.csv|8|"), "{listed:?}");
        assert!(listed[0].ends_with(&format!("|{etag}")), "{listed:?}");
        assert!(listed[1].starts_with("in/b.csv|"), "{listed:?}");
        let narrowed = query(&mut rui, &format!("list @{stage}/in")).await.unwrap();
        assert_eq!(narrowed.len(), 1, "{narrowed:?}");
        // An external stage is read-only, and invisible without a privilege.
        assert_eq!(
            lakespace_code(&mut wes, &format!("remove @{stage}")).await,
            "LAKESPACE_FEATURE_UNSUPPORTED"
        );
        assert_eq!(
            lakespace_code(&mut sid, &format!("list @{stage}")).await,
            "LAKESPACE_OBJECT_NOT_FOUND"
        );
        // A connection into the lake root never gets a key.
        query(
            &mut mia,
            &format!(
                "create connection {lake} type = s3 endpoint = '{}' secret = 'aws://lake'",
                stack.lake_root()
            ),
        )
        .await
        .unwrap();
        query(
            &mut mia,
            &format!("create stage {inside} connection = {lake}"),
        )
        .await
        .unwrap();
        assert_eq!(
            lakespace_code(&mut mia, &format!("list @{inside}")).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        for sql in [
            format!("drop stage {inside}"),
            format!("drop stage {stage}"),
            format!("drop connection {lake}"),
            format!("drop connection {partner}"),
        ] {
            query(&mut mia, &sql).await.unwrap();
        }

        child.kill().ok();
        child.wait().ok();
        for name in ["a.csv", "in/b.csv"] {
            producer
                .delete(&ObjectPath::parse(format!("{folder}/{name}")).unwrap())
                .await
                .ok();
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    /// Schemas through the gateway as `cy` (role builder, with `CREATE` on
    /// database `lake` and `OWNERSHIP` of `lake.{sch}`): CREATE SCHEMA makes
    /// the namespace and records owner, comment and retention; DROP SCHEMA
    /// is RESTRICT by default, and CASCADE drops the schema's table and the
    /// view elsewhere that reads it in one commit, keeping the table's
    /// metadata file so UNDROP TABLE restores it once the schema is back.
    async fn schemas(
        cy: &mut FlightSqlServiceClient<Channel>,
        bob: &mut FlightSqlServiceClient<Channel>,
        writer: &iceberg_catalog_rest::RestCatalog,
        objects: &ObjectCatalog,
        sch: &str,
        sv: &str,
    ) {
        cy.handshake("cy", "cy-pw").await.unwrap();
        let ns = ::iceberg::NamespaceIdent::new(sch.to_owned());
        let a = format!("lake.{sch}.a");
        let create = format!("create schema lake.{sch} comment = 'scratch' retention = 2 days");
        // A role without CREATE on the database changes nothing.
        assert_eq!(
            lakespace_code(bob, &create).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        assert!(!writer.namespace_exists(&ns).await.unwrap());
        assert_eq!(warning(cy, &create).await, None);
        let props = writer.get_namespace(&ns).await.unwrap();
        assert_eq!(
            props.properties().get("owner").map(String::as_str),
            Some("builder")
        );
        let rec = objects.schema("lake", sch).await.unwrap().unwrap();
        assert_eq!(
            (
                rec.owner_role.as_deref(),
                rec.comment.as_deref(),
                rec.retention_days
            ),
            (Some("builder"), Some("scratch"), Some(2))
        );
        assert!(
            warning(cy, &format!("create schema if not exists lake.{sch}"))
                .await
                .unwrap()
                .contains("already exists")
        );
        assert_eq!(lakespace_code(cy, &create).await, "LAKESPACE_OBJECT_EXISTS");
        // A table in it, and a view elsewhere that reads the table.
        query(cy, &format!("create table {a} (id BIGINT)"))
            .await
            .unwrap();
        // NSQL-SHOW-005: DESCRIBE SCHEMA is one row per property
        // (a schema is listed once the role reads a table in it).
        let described = query(cy, &format!("describe schema lake.{sch}"))
            .await
            .unwrap();
        for row in [
            "owner_role|builder|NULL|SYSTEM",
            "comment|scratch|NULL|USER",
        ] {
            assert!(described.contains(&row.to_owned()), "{described:?}");
        }

        query(cy, &format!("create view {sv} as select id from {a}"))
            .await
            .unwrap();
        assert_eq!(
            query(
                cy,
                &format!(
                    "select owner_role, comment from lake.information_schema.schemata \
                     where name = '{sch}'"
                )
            )
            .await,
            Ok(vec!["builder|scratch".into()])
        );

        // RESTRICT names what the schema holds and what reads it.
        let drop = format!("drop schema lake.{sch}");
        assert_eq!(
            lakespace_code(bob, &drop).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        assert_eq!(
            lakespace_code(cy, &drop).await,
            "LAKESPACE_DEPENDENT_OBJECTS"
        );
        assert!(writer.namespace_exists(&ns).await.unwrap());

        // CASCADE: the table, the view and the schema, in one commit.
        let table_id = objects
            .get(&ObjectName::new("lake", sch, "a"))
            .await
            .unwrap()
            .unwrap()
            .id;
        query(cy, &format!("{drop} cascade")).await.unwrap();
        assert!(!writer.namespace_exists(&ns).await.unwrap());
        assert_eq!(objects.schema("lake", sch).await.unwrap(), None);
        let (_, view_name) = sv.rsplit_once('.').unwrap();
        let view = objects
            .dropped(&ObjectName::new("lake", WRITE_NS, view_name))
            .await
            .unwrap();
        let table = objects
            .dropped(&ObjectName::new("lake", sch, "a"))
            .await
            .unwrap();
        assert_eq!(table[0].id, table_id);
        assert!(table[0].metadata_location.is_some());
        assert_eq!(view[0].dropped_at, table[0].dropped_at);
        assert_eq!(
            lakespace_code(cy, &format!("select * from {sv}")).await,
            "LAKESPACE_OBJECT_NOT_FOUND"
        );

        // UNDROP SCHEMA is not served: make the schema again, then restore
        // the table within the schema's retention.
        query(cy, &format!("create schema lake.{sch}"))
            .await
            .unwrap();
        query(cy, &format!("undrop table {a}")).await.unwrap();
        assert_eq!(
            query(cy, &format!("select count(*) from {a}")).await,
            Ok(vec!["0".into()])
        );
        query(cy, &format!("{drop} cascade")).await.unwrap();
        assert!(!writer.namespace_exists(&ns).await.unwrap());
    }

    /// Table maintenance through the gateway as `dee` (role operator, with
    /// `ALTER` on `t`), on the engine table `table` (NSQL-MNT-001,
    /// NSQL-MNT-004, NSQL-MNT-009): a role without the privilege is refused,
    /// so is a destructive action without `OPERATE`; a dry run reports and
    /// changes nothing, an action queues one job that the gateway's worker
    /// runs, and `SHOW TABLE HEALTH` lists the table.
    async fn maintenance(
        dee: &mut FlightSqlServiceClient<Channel>,
        bob: &mut FlightSqlServiceClient<Channel>,
        jobs: &MaintenanceScheduler,
        t: &str,
        table: &str,
    ) {
        dee.handshake("dee", "dee-pw").await.unwrap();
        // ALTER on t holds no right to move a column the analyst's row
        // filter reads.
        assert_eq!(
            lakespace_code(
                dee,
                &format!("alter table {t} rename column region to area")
            )
            .await,
            "LAKESPACE_DEPENDENT_OBJECTS"
        );
        let rewrite = format!("alter table {t} rewrite manifests");
        assert_eq!(
            lakespace_code(bob, &rewrite).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        // A role that reads nothing sees no health rows.
        assert_eq!(query(bob, "show table health").await, Ok(vec![]));
        assert!(jobs.jobs(table).await.unwrap().is_empty());

        // Destructive maintenance needs OPERATE, which only the owner holds.
        assert_eq!(
            lakespace_code(
                dee,
                &format!("alter table {t} expire snapshots retain last 1")
            )
            .await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        // A dry run reports and queues nothing.
        let dry = query(
            dee,
            &format!("alter table {t} expire snapshots retain last 1 dry run"),
        )
        .await
        .unwrap();
        assert_eq!(dry.len(), 1);
        assert!(dry[0].starts_with("DRY_RUN|NULL|{"), "{dry:?}");
        assert!(jobs.jobs(table).await.unwrap().is_empty());

        // An action queues one job; the same action while it is open is
        // the same job.
        let queued = query(dee, &rewrite).await.unwrap();
        let fields: Vec<&str> = queued[0].split('|').collect();
        assert_eq!((fields[0], fields[2]), ("QUEUED", "NULL"), "{queued:?}");
        let job_id = fields[1].to_owned();
        let open = jobs.jobs(table).await.unwrap();
        assert_eq!(open.len(), 1);
        assert_eq!(
            (open[0].job_id.as_str(), open[0].kind),
            (job_id.as_str(), JobKind::RewriteManifests)
        );
        if open[0].state == JobState::Pending {
            let again = query(dee, &rewrite).await.unwrap();
            assert!(
                again[0] == format!("ALREADY_QUEUED|{job_id}|NULL")
                    || again[0].starts_with("QUEUED|"),
                "{again:?}"
            );
        }
        // The gateway's worker runs it.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(90);
        let done = loop {
            let job = jobs
                .jobs(table)
                .await
                .unwrap()
                .into_iter()
                .find(|j| j.job_id == job_id)
                .unwrap();
            if job.state.is_terminal() {
                break job;
            }
            assert!(std::time::Instant::now() < deadline, "{job:?}");
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        };
        assert_eq!(done.state, JobState::Succeeded, "{done:?}");
        assert!(done.run_id.is_some(), "{done:?}");

        // Health of the table the operator reads, in its database.
        let (database, schema, name) = {
            let mut parts = t.splitn(3, '.');
            (
                parts.next().unwrap(),
                parts.next().unwrap(),
                parts.next().unwrap(),
            )
        };
        let health = query(dee, &format!("show table health in database {database}"))
            .await
            .unwrap();
        assert_eq!(health.len(), 1, "{health:?}");
        let h: Vec<&str> = health[0].split('|').collect();
        assert_eq!((h[0], h[1], h[2]), (name, database, schema));
        assert!(h[3].parse::<i64>().unwrap() > 0, "{health:?}");
        assert!(h[4].parse::<i64>().unwrap() > 0, "{health:?}");
        assert_eq!(
            query(
                dee,
                &format!("show table health like '{name}' in schema {database}.{schema}")
            )
            .await
            .map(|r| r.len()),
            Ok(1)
        );
        // OPTIMIZE WHERE on a column that is not a partition column is
        // refused before any job.
        assert_eq!(
            lakespace_code(dee, &format!("alter table {t} optimize where id > 0")).await,
            "LAKESPACE_INVALID_PROPERTY"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore = "needs the catalog stack (engine/catalog-stack)"]
    async fn the_gateway_reads_iceberg_tables_with_vended_credentials() {
        let stack = CatalogStack::load();
        let writer = catalog::connect(&stack.catalog_config(WRITER))
            .await
            .unwrap();
        let c = Coordinator {
            port: Arc::new(
                RestCommitPort::connect(&stack.catalog_config(WRITER))
                    .await
                    .unwrap(),
            ),
            store: IntentStore::postgres(&stack.engine_db_config())
                .await
                .unwrap(),
            profiles: StorageProfiles::new()
                .with_profile(LAKE_WRITE, stack.vended_profile(WRITER, None)),
            profile: LAKE_WRITE.into(),
        };
        // A fresh stack has no namespace yet.
        let ns = ::iceberg::NamespaceIdent::new(WRITE_NS.into());
        if !writer.namespace_exists(&ns).await.unwrap() {
            writer
                .create_namespace(&ns, Default::default())
                .await
                .unwrap();
        }
        let name = format!("gateway_{}", uuid::Uuid::now_v7().simple());
        fresh_table(&writer, &name, FormatVersion::V3).await;
        let table = format!("{WRITE_NS}.{name}");
        let s1 = append(&c, &table, 0..100).await;

        // The gateway reads as the planner principal (read and list): no
        // storage key in its file, only the catalog credential.
        let dir = dir();
        let read = stack.catalog_config(PLANNER);
        let t = format!("lake.{WRITE_NS}.{name}");
        // A table the builder creates through DDL, and one it partitions.
        let made = format!("ddl_{}", uuid::Uuid::now_v7().simple());
        let parted = format!("{made}_p");
        let outside = format!("{made}_q");
        fresh_table(&writer, &outside, FormatVersion::V3).await;
        let (m, p, q) = (
            format!("lake.{WRITE_NS}.{made}"),
            format!("lake.{WRITE_NS}.{parted}"),
            format!("lake.{WRITE_NS}.{outside}"),
        );
        // A schema the builder makes, a table in it and a view of that
        // table outside it.
        let sch = format!("{made}_s");
        let (sa, sv) = (format!("lake.{sch}.a"), format!("{m}_sv"));
        let rv = format!("{m}_rv");
        let keyed = format!("{m}_keyed");
        let (v, v2, w, vt, r) = (
            format!("{m}_v"),
            format!("{m}_v2"),
            format!("{m}_w"),
            format!("{m}_vt"),
            format!("{m}_r"),
        );
        let write = stack.catalog_config(WRITER);
        let upkeep = stack.catalog_config(MAINTENANCE);
        let text = serde_json::json!({
            "listen": "127.0.0.1:0",
            "metrics_listen": "127.0.0.1:0",
            "coordinator": {"name": name, "db": stack.engine_db_config()},
            "databases": [{"name": "lake", "iceberg": {
                "uri": read.uri, "warehouse": read.warehouse,
                "credential": read.credential, "scope": read.scope,
                "lake_root": stack.lake_root(),
                "storage": {"s3.region": "us-east-1", "s3.path-style-access": "true"},
                "ddl_credential": write.credential,
                "maintenance_credential": upkeep.credential,
                "engine_db": stack.engine_db_config()}}],
            "users": [
                {"name": "alice", "salt": "0a0b", "password_sha256": password_hash("0a0b", "alice-pw"),
                 "default_role": "analyst", "roles": ["analyst"]},
                {"name": "bob", "salt": "0c0d", "password_sha256": password_hash("0c0d", "bob-pw"),
                 "default_role": "reader", "roles": ["reader"]},
                {"name": "cy", "salt": "0e0f", "password_sha256": password_hash("0e0f", "cy-pw"),
                 "default_role": "builder", "roles": ["builder"]},
                {"name": "dee", "salt": "1a1b", "password_sha256": password_hash("1a1b", "dee-pw"),
                 "default_role": "operator", "roles": ["operator", "ACCOUNTADMIN", "accountadmin"]},
                {"name": "gus", "salt": "2a2b", "password_sha256": password_hash("2a2b", "gus-pw"),
                 "default_role": "viewonly", "roles": ["viewonly"]}
            ],
            "roles": [
                {"name": "analyst", "grants": [{"table": t,
                  "row_filter": "region = 'north'", "masks": {"qty": "NULL"}},
                  {"table": r, "row_filter": "region = 'north'", "masks": {"qty": "NULL"}},
                  {"table": vt}]},
                {"name": "reader", "grants": []},
                {"name": "ACCOUNTADMIN", "grants": [{"table": t}]},
                {"name": "accountadmin", "grants": [{"table": t}]},
                {"name": "builder", "grants": [{"table": m}, {"table": q}, {"table": v},
                                               {"table": v2}, {"table": w}, {"table": r},
                                               {"table": vt}, {"table": sa}, {"table": sv}, {"table": rv},
                                               {"table": keyed}],
                 "privileges": [{"privilege": "create", "on": format!("lake.{WRITE_NS}")},
                                {"privilege": "create", "on": "lake"},
                                {"privilege": "create", "on": format!("lake.{sch}")},
                                {"privilege": "ownership", "on": format!("lake.{sch}")},
                                {"privilege": "ownership", "on": sa},
                                {"privilege": "ownership", "on": sv},
                                {"privilege": "ownership", "on": rv},
                                {"privilege": "ownership", "on": m},
                                {"privilege": "ownership", "on": p},
                                {"privilege": "ownership", "on": q},
                                {"privilege": "ownership", "on": v},
                                {"privilege": "ownership", "on": v2},
                                {"privilege": "ownership", "on": w},
                                {"privilege": "ownership", "on": vt},
                                {"privilege": "ownership", "on": r},
                                {"privilege": "ownership", "on": keyed},
                                {"privilege": "insert", "on": keyed}]},
                // Views read with the reader's rights: analyst reads vt through
                // its filter and mask on r; viewonly holds vt but not r.
                {"name": "viewonly", "grants": [{"table": vt}]},
                {"name": "operator", "grants": [{"table": t}],
                 "privileges": [{"privilege": "alter", "on": t}]}
            ]
        });
        let path = dir.join("gateway.json");
        std::fs::write(&path, text.to_string()).unwrap();
        let (mut child, address, startup) = start_lines(&path);
        let metrics = startup
            .iter()
            .find_map(|line| line.strip_prefix("lakespace-gateway metrics on http://"))
            .and_then(|address| address.strip_suffix("/metrics"))
            .unwrap();
        let hits = || {
            http_get(metrics, "/metrics")
                .1
                .lines()
                .find_map(|line| line.strip_prefix("lakespace_gateway_result_cache_hits_total "))
                .unwrap()
                .parse::<u64>()
                .unwrap()
        };
        let channel = Channel::from_shared(format!("http://{address}"))
            .unwrap()
            .connect()
            .await
            .unwrap();

        let mut alice = FlightSqlServiceClient::new(channel.clone());
        alice.handshake("alice", "alice-pw").await.unwrap();
        let totals = format!("select count(*), count(qty), min(region), max(region) from {t}");
        let totals = totals.as_str();
        assert_eq!(
            query(&mut alice, totals).await,
            Ok(vec!["25|0|north|north".into()])
        );
        assert_eq!(hits(), 0);
        let (cached_read, result) = recorded(&mut alice, totals).await;
        assert_eq!(result, ["25|0|north|north"]);
        assert_eq!(hits(), 1);
        // The next query binds the latest commit.
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let s2 = append(&c, &table, 100..200).await;
        assert_eq!(
            query(&mut alice, totals).await,
            Ok(vec!["50|0|north|north".into()])
        );
        assert_eq!(hits(), 1);
        assert_eq!(
            query(&mut alice, totals).await,
            Ok(vec!["50|0|north|north".into()])
        );
        assert_eq!(hits(), 2);
        assert_eq!(
            tables(&mut alice, false).await,
            Ok(vec![format!("{t} TABLE")])
        );

        let mut bob = FlightSqlServiceClient::new(channel.clone());
        bob.handshake("bob", "bob-pw").await.unwrap();
        assert_eq!(
            query(&mut bob, &format!("select count(*) from {t}")).await,
            Err(Code::PermissionDenied)
        );

        assert_eq!(query(&mut bob, totals).await, Err(Code::PermissionDenied));
        assert_eq!(hits(), 2);

        // Time travel (NSQL-TT-001, -002, -004, -005), under the same policy.
        let at = |point: String| {
            format!(
                "select count(*), count(qty), min(region), max(region) \
                 from {t} at ({point})"
            )
        };
        let first = Ok(vec!["25|0|north|north".to_owned()]);
        assert_eq!(
            query(&mut alice, &at(format!("snapshot => {s1}"))).await,
            first
        );
        assert_eq!(
            query(
                &mut alice,
                &at(format!("snapshot => {s2}")).replace(" at (", " before (")
            )
            .await,
            first
        );
        assert_eq!(
            query(&mut alice, &at(format!("query => '{cached_read}'"))).await,
            first
        );
        let mut prepared = alice
            .prepare(at(format!("query => '{cached_read}'")), None)
            .await
            .unwrap();
        let info = prepared.execute().await.unwrap();
        let ticket = info.endpoint[0].ticket.clone().unwrap();
        let batches = alice
            .do_get(ticket)
            .await
            .unwrap()
            .try_collect::<Vec<_>>()
            .await
            .unwrap();
        assert_eq!(rows(&batches), ["25|0|north|north"]);
        let (read_at_two, result) = recorded(&mut alice, &at(format!("snapshot => {s2}"))).await;
        assert_eq!(result, ["50|0|north|north"]);
        assert_eq!(
            query(
                &mut alice,
                &at(format!("query => '{read_at_two}'")).replace(" at (", " before (")
            )
            .await,
            first
        );
        assert_eq!(
            lakespace_code(&mut bob, &at(format!("query => '{read_at_two}'"))).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        let mut operator = FlightSqlServiceClient::new(channel.clone());
        operator.handshake("dee", "dee-pw").await.unwrap();
        assert_eq!(
            lakespace_code(&mut operator, &at(format!("query => '{read_at_two}'"))).await,
            "LAKESPACE_OBJECT_NOT_FOUND"
        );
        assert_eq!(
            lakespace_code(
                &mut operator,
                &at(format!("query => '{}'", uuid::Uuid::now_v7()))
            )
            .await,
            "LAKESPACE_OBJECT_NOT_FOUND"
        );
        let foreign_read = format!("select count(*) from {t} at (query => '{cached_read}')");
        query(&mut operator, r#"use role "ACCOUNTADMIN""#)
            .await
            .unwrap();
        assert_eq!(
            lakespace_code(&mut operator, &foreign_read).await,
            "LAKESPACE_OBJECT_NOT_FOUND"
        );
        query(&mut operator, "use role accountadmin").await.unwrap();
        assert_eq!(query(&mut operator, &foreign_read).await.unwrap(), ["100"]);
        let (two_points, _) = recorded(&mut alice, &format!("select count(*) from {t} at (snapshot => {s1}) a cross join {t} at (snapshot => {s2}) b")).await;
        assert_eq!(
            lakespace_code(&mut alice, &at(format!("query => '{two_points}'"))).await,
            "LAKESPACE_AMBIGUOUS_NAME"
        );
        let history = writer
            .load_table(&::iceberg::TableIdent::from_strs(table.split('.')).unwrap())
            .await
            .unwrap();
        let committed = |id: i64| {
            history
                .metadata()
                .history()
                .iter()
                .find(|e| e.snapshot_id == id)
                .unwrap()
                .timestamp_ms()
        };
        let (t1, t2) = (committed(s1), committed(s2));
        assert!(t2 > t1);
        assert_eq!(
            query(&mut alice, &at(format!("timestamp => {}", tz(t2 - 1)))).await,
            first
        );
        assert_eq!(
            query(&mut alice, &at(format!("timestamp => {}", tz(t2)))).await,
            Ok(vec!["50|0|north|north".into()])
        );
        assert_eq!(
            query(&mut alice, &at("offset => -0 seconds".into())).await,
            Ok(vec!["50|0|north|north".into()])
        );
        for expired in [
            "snapshot => 12345".to_owned(),
            format!("timestamp => {}", tz(t1 - 1)),
            "offset => -1 day".to_owned(),
        ] {
            assert_eq!(
                lakespace_code(&mut alice, &at(expired.clone())).await,
                "LAKESPACE_SNAPSHOT_EXPIRED",
                "{expired}"
            );
        }
        assert_eq!(
            lakespace_code(
                &mut alice,
                &at("timestamp => timestamp '2026-01-01 00:00:00'".into())
            )
            .await,
            "LAKESPACE_TYPE_MISMATCH"
        );
        // A role without a grant learns nothing of the history.
        assert_eq!(
            lakespace_code(&mut bob, &at("snapshot => 12345".into())).await,
            "LAKESPACE_PERMISSION_DENIED"
        );

        // A column the policy does not read changes nothing for it: the
        // table serves its current columns and the analyst's filter and
        // mask still apply (the policy is bound to region and qty by
        // field ID, not to the whole schema).
        alter_schema(
            &c,
            &table,
            &[SchemaChange::AddColumn {
                name: "note".into(),
                ty: ::iceberg::spec::PrimitiveType::String,
                doc: None,
                default: None,
                declared: None,
            }],
        )
        .await
        .unwrap();
        assert_eq!(
            query(&mut alice, totals).await,
            Ok(vec!["50|0|north|north".into()])
        );
        assert_eq!(
            query(&mut alice, &format!("select count(note) from {t}")).await,
            Ok(vec!["0".into()])
        );
        alter_schema(
            &c,
            &table,
            &[SchemaChange::DropColumn {
                name: "note".into(),
            }],
        )
        .await
        .unwrap();

        // Renaming the masked column must not unmask it under its new name:
        // a scan where a column the analyst's policy reads is missing, or
        // has another field ID, is refused.
        alter_schema(
            &c,
            &table,
            &[SchemaChange::RenameColumn {
                from: "qty".into(),
                to: "quantity".into(),
            }],
        )
        .await
        .unwrap();
        // A current read uses the current schema at once, before any new
        // commit: the masked table is refused, never read unmasked, even by
        // a query that names neither column (`qty` itself no longer binds).
        let count = format!("select count(*) from {t}");
        assert_eq!(
            lakespace_code(&mut alice, &count).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        assert_eq!(
            lakespace_code(&mut alice, totals).await,
            "LAKESPACE_COLUMN_NOT_FOUND"
        );
        // A snapshot written under the new schema keeps it refused.
        let renamed = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("region", DataType::Utf8, true),
            Field::new("quantity", DataType::Int32, true),
        ]));
        let batch = RecordBatch::try_new(
            renamed,
            vec![
                Arc::new(arrow::array::Int64Array::from(vec![200_i64])),
                Arc::new(StringArray::from(vec!["north"])),
                Arc::new(Int32Array::from(vec![7])),
            ],
        )
        .unwrap();
        let mut txn = c.begin(&table, "append").await.unwrap();
        let files = c.write_local(&txn, "a", false, vec![batch]).await.unwrap();
        c.commit(
            &mut txn,
            Change {
                added_data: files,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(
            lakespace_code(&mut alice, &count).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        // Snapshots from before the rename keep the columns the grants know.
        assert_eq!(
            query(
                &mut alice,
                &format!("select count(*), count(qty) from {t} at (snapshot => {s2})")
            )
            .await,
            Ok(vec!["50|0".into()])
        );
        assert!(
            query(&mut alice, &format!("select quantity from {t}"))
                .await
                .is_err()
        );

        ddl(
            &channel,
            &mut FlightSqlServiceClient::new(channel.clone()),
            &mut bob,
            &c,
            &writer,
            &ObjectCatalog::connect(&stack.engine_db_config())
                .await
                .unwrap(),
            &m,
            &p,
            &q,
        )
        .await;

        schemas(
            &mut FlightSqlServiceClient::new(channel.clone()),
            &mut bob,
            &writer,
            &ObjectCatalog::connect(&stack.engine_db_config())
                .await
                .unwrap(),
            &sch,
            &sv,
        )
        .await;

        maintenance(
            &mut FlightSqlServiceClient::new(channel.clone()),
            &mut bob,
            &MaintenanceScheduler::connect(&stack.engine_db_config())
                .await
                .unwrap(),
            &t,
            &table,
        )
        .await;

        child.kill().ok();
        child.wait().ok();
        let logs = child.take_stderr();
        for (key, value) in stack.secrets() {
            assert!(!logs.contains(&value), "the gateway's output carries {key}");
        }
        std::fs::remove_dir_all(&dir).ok();
    }
    /// Streams through the gateway (grammar/pipelines.md §4): NSQL-STRM-001,
    /// NSQL-STRM-003, NSQL-STRM-004, NSQL-STRM-005 and NSQL-STRM-006, read
    /// through SQL over changes the engine commits to the source. `cy`
    /// (builder) owns the source and the streams; `alice` (analyst) reads
    /// them through the source's row filter and mask; `bob` (reader) holds a
    /// stream but not its source.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore = "needs the catalog stack (engine/catalog-stack)"]
    async fn streams_read_change_events_under_the_source_policy() {
        use lakespace_iceberg_write::actions;
        use lakespace_iceberg_write::expire::{ExpireOptions, expire_snapshots};
        use lakespace_testkit::write_support::{pred, set};

        let stack = CatalogStack::load();
        let writer = catalog::connect(&stack.catalog_config(WRITER))
            .await
            .unwrap();
        let store = IntentStore::postgres(&stack.engine_db_config())
            .await
            .unwrap();
        let profiles =
            StorageProfiles::new().with_profile(LAKE_WRITE, stack.vended_profile(WRITER, None));
        let c = Coordinator {
            port: Arc::new(
                RestCommitPort::connect(&stack.catalog_config(WRITER))
                    .await
                    .unwrap(),
            ),
            store: store.clone(),
            profiles: profiles.clone(),
            profile: LAKE_WRITE.into(),
        };
        let m = Coordinator {
            port: Arc::new(
                RestCommitPort::connect(&stack.catalog_config(MAINTENANCE))
                    .await
                    .unwrap(),
            ),
            store: store.clone(),
            profiles,
            profile: LAKE_WRITE.into(),
        };
        let ns = ::iceberg::NamespaceIdent::new(WRITE_NS.into());
        if !writer.namespace_exists(&ns).await.unwrap() {
            writer
                .create_namespace(&ns, Default::default())
                .await
                .unwrap();
        }
        let name = format!("stream_{}", uuid::Uuid::now_v7().simple());
        let ident = fresh_table(&writer, &name, FormatVersion::V3).await;
        let table = format!("{WRITE_NS}.{name}");
        // Ids 0..8; north are 0 and 4.
        let s0 = append(&c, &table, 0..8).await;

        let src = format!("lake.{WRITE_NS}.{name}");
        let back = format!("{src}_back");
        let (sa, sp, si) = (
            format!("{src}_all"),
            format!("{src}_app"),
            format!("{src}_init"),
        );
        let dir = dir();
        let read = stack.catalog_config(PLANNER);
        let write = stack.catalog_config(WRITER);
        let upkeep = stack.catalog_config(MAINTENANCE);
        let filtered = |t: &str| serde_json::json!({"table": t, "row_filter": "region = 'north'", "masks": {"qty": "NULL"}});
        let text = serde_json::json!({
            "listen": "127.0.0.1:0",
            "coordinator": {"db":stack.engine_db_config(),"name":uuid::Uuid::now_v7().simple().to_string()},
            "databases": [{"name": "lake", "iceberg": {
                "uri": read.uri, "warehouse": read.warehouse,
                "credential": read.credential, "scope": read.scope,
                "lake_root": stack.lake_root(),
                "storage": {"s3.region": "us-east-1", "s3.path-style-access": "true"},
                "ddl_credential": write.credential,
                "maintenance_credential": upkeep.credential,
                "engine_db": stack.engine_db_config()}}],
            "users": [
                {"name": "alice", "salt": "0a0b", "password_sha256": password_hash("0a0b", "alice-pw"),
                 "default_role": "analyst", "roles": ["analyst"]},
                {"name": "bob", "salt": "0c0d", "password_sha256": password_hash("0c0d", "bob-pw"),
                 "default_role": "reader", "roles": ["reader"]},
                {"name": "cy", "salt": "0e0f", "password_sha256": password_hash("0e0f", "cy-pw"),
                 "default_role": "builder", "roles": ["builder"]}
            ],
            "roles": [
                {"name": "analyst", "grants": [filtered(&src), filtered(&back),
                                               {"table": sa}, {"table": sp}, {"table": si}]},
                {"name": "reader", "grants": [{"table": sa}]},
                {"name": "builder", "grants": [{"table": src}, {"table": back}, {"table": sa},
                                               {"table": sp}, {"table": si}],
                 "privileges": [{"privilege": "create", "on": format!("lake.{WRITE_NS}")},
                                {"privilege": "ownership", "on": src},
                                {"privilege": "ownership", "on": back},
                                {"privilege": "ownership", "on": sa},
                                {"privilege": "ownership", "on": sp},
                                {"privilege": "ownership", "on": si}]}
            ]
        });
        let path = dir.join("gateway.json");
        std::fs::write(&path, text.to_string()).unwrap();
        let (mut child, address) = start(&path);
        let channel = Channel::from_shared(format!("http://{address}"))
            .unwrap()
            .connect()
            .await
            .unwrap();
        let mut cy = FlightSqlServiceClient::new(channel.clone());
        cy.handshake("cy", "cy-pw").await.unwrap();
        let mut alice = FlightSqlServiceClient::new(channel.clone());
        alice.handshake("alice", "alice-pw").await.unwrap();
        let mut bob = FlightSqlServiceClient::new(channel.clone());
        bob.handshake("bob", "bob-pw").await.unwrap();
        let objects = ObjectCatalog::connect(&stack.engine_db_config())
            .await
            .unwrap();
        let object = |n: &str| {
            let mut parts = n.splitn(3, '.');
            ObjectName::new(
                parts.next().unwrap(),
                parts.next().unwrap(),
                parts.next().unwrap(),
            )
        };

        // CREATE STREAM needs CREATE on the schema, and turns on change
        // tracking on the source.
        let create = format!("create stream {sa} on table {src} comment = 'feed'");
        assert_eq!(
            lakespace_code(&mut bob, &create).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        query(&mut cy, &create).await.unwrap();
        let tracked = writer.load_table(&ident).await.unwrap();
        assert_eq!(
            tracked
                .metadata()
                .properties()
                .get("lakespace.change-tracking")
                .map(String::as_str),
            Some("true")
        );
        query(
            &mut cy,
            &format!("create stream {sp} on table {src} mode = append_only"),
        )
        .await
        .unwrap();
        query(
            &mut cy,
            &format!("create stream {si} on table {src} initial_rows = true"),
        )
        .await
        .unwrap();
        let rec = objects.get(&object(&sa)).await.unwrap().unwrap();
        let recorded = objects.stream(&rec.id).await.unwrap().unwrap();
        let start_at = recorded.offset_snapshot_id;
        assert!(start_at.is_some_and(|o| o >= s0), "{recorded:?}");

        let events = |s: &str| {
            format!(
                "select id, qty, \"lakespace$action\", \"lakespace$is_update\" from {s} \
                 order by \"lakespace$commit_sequence\", id, \"lakespace$action\""
            )
        };
        assert_eq!(query(&mut cy, &events(&sa)).await, Ok(vec![]));

        // Three commits: inserts 8..12, delete 4, raise 0's qty by 10.
        append(&c, &table, 8..12).await;
        actions::delete(&c, &table, pred(|id, _| id == 4))
            .await
            .unwrap();
        actions::update(&c, &table, pred(|id, _| id == 0), set(None, 10))
            .await
            .unwrap();

        // STRM-003: every event, an update as a delete and an insert.
        let all = [
            "8|8|INSERT|false",
            "9|9|INSERT|false",
            "10|10|INSERT|false",
            "11|11|INSERT|false",
            "4|4|DELETE|false",
            "0|0|DELETE|true",
            "0|10|INSERT|true",
        ];
        assert_eq!(
            query(&mut cy, &events(&sa)).await,
            Ok(all.map(String::from).to_vec())
        );
        // STRM-001: reading again returns the same events; the offset stays.
        assert_eq!(
            query(&mut cy, &events(&sa)).await,
            Ok(all.map(String::from).to_vec())
        );
        assert_eq!(
            objects
                .stream(&rec.id)
                .await
                .unwrap()
                .unwrap()
                .offset_snapshot_id,
            start_at
        );
        // STRM-004: inserts only.
        assert_eq!(
            query(&mut cy, &events(&sp)).await,
            Ok(all[..4].iter().map(|r| r.to_string()).collect())
        );
        // STRM-005: the rows of the starting snapshot, then the events.
        let initial = |cond: &str| format!("select count(*) from {si} where {cond}");
        for (cond, n) in [
            ("true", "15"),
            (
                "id < 8 and \"lakespace$action\" = 'INSERT' and not \"lakespace$is_update\"",
                "8",
            ),
        ] {
            assert_eq!(
                query(&mut cy, &initial(cond)).await,
                Ok(vec![n.into()]),
                "{cond}"
            );
        }

        // The source's filter and mask apply to every event, the before
        // image of a delete included; a stream grant alone reads nothing.
        assert_eq!(
            query(&mut alice, &events(&sa)).await,
            Ok(vec![
                "8|NULL|INSERT|false".into(),
                "4|NULL|DELETE|false".into(),
                "0|NULL|DELETE|true".into(),
                "0|NULL|INSERT|true".into(),
            ])
        );
        assert_eq!(
            lakespace_code(&mut bob, &events(&sa)).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        assert_eq!(
            lakespace_code(&mut bob, &events(&sp)).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        assert_eq!(
            lakespace_code(
                &mut cy,
                &format!("select * from {sa} at (snapshot => {s0})")
            )
            .await,
            "LAKESPACE_FEATURE_UNSUPPORTED"
        );

        // SHOW STREAMS and DESCRIBE STREAM: state, offset and lag.
        let like = format!("show streams like '{name}%' in schema lake.{WRITE_NS}");
        let shown = query(&mut cy, &like).await.unwrap();
        assert_eq!(shown.len(), 3, "{shown:?}");
        let row = shown
            .iter()
            .find(|r| r.starts_with(&format!("{name}_all|")))
            .unwrap();
        let f: Vec<&str> = row.split('|').collect();
        assert_eq!(
            (f[1], f[2], f[3], f[4], f[6], f[7], f[11], f[12], f[14]),
            (
                "lake",
                WRITE_NS,
                src.as_str(),
                "ALL",
                "ACTIVE",
                "false",
                "3",
                "builder",
                "feed"
            ),
            "{row}"
        );
        assert_eq!(f[9], start_at.unwrap().to_string());
        assert_eq!(query(&mut bob, &like).await.map(|r| r.len()), Ok(1));
        same_as_information_schema(
            &mut cy,
            "show streams in database lake",
            "select * from lake.information_schema.streams",
        )
        .await;
        same_as_information_schema(
            &mut bob,
            "show streams in database lake",
            "select * from lake.information_schema.streams",
        )
        .await;
        // NSQL-SHOW-005: DESCRIBE STREAM is one row per property.
        let described = query(&mut cy, &format!("describe stream {sp}"))
            .await
            .unwrap();
        assert_eq!(described.len(), f.len(), "{described:?}");
        for row in [
            "mode|APPEND_ONLY|ALL|USER".to_owned(),
            "initial_rows|false|false|DEFAULT".to_owned(),
            format!("table_name|{src}|NULL|USER"),
            "owner_role|builder|NULL|SYSTEM".to_owned(),
        ] {
            assert!(described.contains(&row), "{described:?}");
        }

        // ALTER STREAM sets the comment only; MODE is fixed.
        assert_eq!(
            lakespace_code(&mut bob, &format!("alter stream {sa} set comment = 'x'")).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        query(
            &mut cy,
            &format!("alter stream {sa} set comment = 'orders feed'"),
        )
        .await
        .unwrap();
        assert_eq!(
            objects
                .get(&object(&sa))
                .await
                .unwrap()
                .unwrap()
                .comment
                .as_deref(),
            Some("orders feed")
        );
        assert_eq!(
            lakespace_code(
                &mut cy,
                &format!("alter stream {sa} set mode = append_only")
            )
            .await,
            "LAKESPACE_INVALID_PROPERTY"
        );

        // STRM-006: history after the offset expires (here without the
        // streams' protection, as a maintenance run outside LakeSpace would):
        // reading is LAKESPACE_STREAM_STALE and the offset is never reset.
        let pins = store.snapshot_pins().unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        expire_snapshots(
            &m,
            &pins,
            &table,
            &ExpireOptions {
                older_than_ms: Some(now + 1),
                retain_last: Some(1),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(
            lakespace_code(&mut cy, &events(&sa)).await,
            "LAKESPACE_STREAM_STALE"
        );
        assert_eq!(
            objects
                .stream(&rec.id)
                .await
                .unwrap()
                .unwrap()
                .offset_snapshot_id,
            start_at
        );
        let stale = query(&mut cy, &format!("describe stream {sa}"))
            .await
            .unwrap();
        assert!(
            stale.contains(&"state|STALE|NULL|SYSTEM".to_owned()),
            "{stale:?}"
        );
        assert!(
            stale.contains(&"stale|true|NULL|SYSTEM".to_owned()),
            "{stale:?}"
        );
        // CREATE OR REPLACE starts it again at the current snapshot.
        query(
            &mut cy,
            &format!("create or replace stream {sp} on table {src} mode = append_only"),
        )
        .await
        .unwrap();
        assert_eq!(query(&mut cy, &events(&sp)).await, Ok(vec![]));

        // A dropped source leaves the stream unreadable; a new table of the
        // same name is never read in its place; UNDROP of the same table
        // binds it again.
        query(&mut cy, &format!("drop table {src}")).await.unwrap();
        assert_eq!(
            lakespace_code(&mut cy, &events(&sp)).await,
            "LAKESPACE_STREAM_STALE"
        );
        let broken = query(&mut cy, &format!("describe stream {sp}"))
            .await
            .unwrap();
        assert!(
            broken.contains(&"state|BROKEN_SOURCE|NULL|SYSTEM".to_owned()),
            "{broken:?}"
        );
        query(
            &mut cy,
            &format!("create table {src} (id BIGINT NOT NULL, region VARCHAR, qty INT)"),
        )
        .await
        .unwrap();
        assert_eq!(
            lakespace_code(&mut cy, &events(&sp)).await,
            "LAKESPACE_STREAM_STALE"
        );
        query(&mut cy, &format!("undrop table {src} rename to {back}"))
            .await
            .unwrap();
        append(&c, &format!("{WRITE_NS}.{name}_back"), 20..21).await;
        assert_eq!(
            query(&mut cy, &events(&sp)).await,
            Ok(vec!["20|20|INSERT|false".into()])
        );
        let shown = query(&mut cy, &format!("describe stream {sp}"))
            .await
            .unwrap();
        for row in [
            format!("table_name|{back}|NULL|USER"),
            "mode|APPEND_ONLY|ALL|USER".to_owned(),
            "state|ACTIVE|NULL|SYSTEM".to_owned(),
        ] {
            assert!(shown.contains(&row), "{shown:?}");
        }

        // DROP STREAM.
        assert_eq!(
            lakespace_code(&mut bob, &format!("drop stream {sa}")).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        for s in [&sa, &sp, &si] {
            query(&mut cy, &format!("drop stream {s}")).await.unwrap();
        }
        assert_eq!(
            lakespace_code(&mut cy, &events(&sa)).await,
            "LAKESPACE_OBJECT_NOT_FOUND"
        );
        assert_eq!(query(&mut cy, &like).await, Ok(vec![]));

        child.kill().ok();
        child.wait().ok();
        let logs = child.take_stderr();
        for (key, value) in stack.secrets() {
            assert!(!logs.contains(&value), "the gateway's output carries {key}");
        }
        std::fs::remove_dir_all(&dir).ok();
    }
    /// `INSERT` through the gateway (grammar/dml.md §1): the engine half of
    /// NSQL-DML-001, NSQL-DML-003 and NSQL-DML-004. `cy` (builder) may insert
    /// into and delete from `dst`; `alice` (analyst) may too, but reads `src`
    /// and `dst` through a row filter; `bob` (reader) only reads `dst`.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore = "needs the catalog stack (engine/catalog-stack)"]
    async fn insert_commits_one_snapshot_under_the_write_privileges() {
        let stack = CatalogStack::load();
        let writer = catalog::connect(&stack.catalog_config(WRITER))
            .await
            .unwrap();
        let c = Coordinator {
            port: Arc::new(
                RestCommitPort::connect(&stack.catalog_config(WRITER))
                    .await
                    .unwrap(),
            ),
            store: IntentStore::postgres(&stack.engine_db_config())
                .await
                .unwrap(),
            profiles: StorageProfiles::new()
                .with_profile(LAKE_WRITE, stack.vended_profile(WRITER, None)),
            profile: LAKE_WRITE.into(),
        };
        let ns = ::iceberg::NamespaceIdent::new(WRITE_NS.into());
        if !writer.namespace_exists(&ns).await.unwrap() {
            writer
                .create_namespace(&ns, Default::default())
                .await
                .unwrap();
        }
        let base = format!("insert_{}", uuid::Uuid::now_v7().simple());
        let src_name = format!("{base}_src");
        let dst_name = format!("{base}_dst");
        fresh_table(&writer, &src_name, FormatVersion::V3).await;
        let dst_ident = fresh_table(&writer, &dst_name, FormatVersion::V3).await;
        // Ids 0..8; north are 0 and 4.
        append(&c, &format!("{WRITE_NS}.{src_name}"), 0..8).await;
        let (src, dst) = (
            format!("lake.{WRITE_NS}.{src_name}"),
            format!("lake.{WRITE_NS}.{dst_name}"),
        );
        let feed = format!("{dst}_feed");
        let history = format!("{dst}_history");
        let restored = format!("{history}_restored");
        let published = format!("{src}_published");
        let (balances, delta) = (format!("{dst}_balances"), format!("{dst}_delta"));

        let dir = dir();
        let read = stack.catalog_config(PLANNER);
        let write = stack.catalog_config(WRITER);
        let upkeep = stack.catalog_config(MAINTENANCE);
        let north = |t: &str| serde_json::json!({"table": t, "row_filter": "region = 'north'", "masks": {"qty": "NULL"}});
        let text = serde_json::json!({
            "listen": "127.0.0.1:0",
            "coordinator": {"db": stack.engine_db_config(), "name": base, "heartbeat_secs": 1},
            "databases": [{"name": "lake", "iceberg": {
                "uri": read.uri, "warehouse": read.warehouse,
                "credential": read.credential, "scope": read.scope,
                "lake_root": stack.lake_root(),
                "storage": {"s3.region": "us-east-1", "s3.path-style-access": "true"},
                "ddl_credential": write.credential,
                "maintenance_credential": upkeep.credential,
                "engine_db": stack.engine_db_config()}}],
            "users": [
                {"name": "alice", "salt": "0a0b", "password_sha256": password_hash("0a0b", "alice-pw"),
                 "default_role": "analyst", "roles": ["analyst", "masked_merger"]},
                {"name": "bob", "salt": "0c0d", "password_sha256": password_hash("0c0d", "bob-pw"),
                 "default_role": "reader", "roles": ["reader"]},
                {"name": "cy", "salt": "0e0f", "password_sha256": password_hash("0e0f", "cy-pw"),
                 "default_role": "builder", "roles": ["builder"]}
            ],
            "roles": [
                {"name": "analyst", "grants": [north(&src), north(&dst), {"table": balances}, {"table": delta}],
                 "privileges": [{"privilege": "insert", "on": dst},
                                {"privilege": "delete", "on": dst},
                                {"privilege": "insert", "on": balances}]},
                {"name": "masked_merger", "grants": [{"table": src, "masks": {"id": "9"}}, {"table": dst}, {"table": published}],
                 "privileges": [{"privilege": "update", "on": dst},
                                {"kind": "dynamic_table", "privilege": "select", "on": published}]},
                {"name": "reader", "grants": [{"table": dst}]},
                {"name": "builder", "grants": [{"table": src}, {"table": dst}, {"table": feed}, {"table": history}, {"table": restored}, {"table": published},
                                               {"table": balances}, {"table": delta}],
                 "privileges": [{"privilege": "insert", "on": dst},
                                {"privilege": "delete", "on": dst},
                                {"privilege": "create", "on": format!("lake.{WRITE_NS}")},
                                {"privilege": "ownership", "on": dst},
                                {"privilege": "ownership", "on": feed},
                                {"privilege": "ownership", "on": history},
                                {"privilege": "insert", "on": history},
                                {"privilege": "ownership", "on": balances},
                                {"privilege": "insert", "on": balances},
                                {"privilege": "update", "on": balances},
                                {"privilege": "delete", "on": balances},
                                {"privilege": "ownership", "on": delta},
                                {"privilege": "insert", "on": delta},
                                {"privilege": "create dynamic table", "on": format!("lake.{WRITE_NS}")},
                                {"kind": "dynamic_table", "privilege": "ownership", "on": published},
                                {"kind": "dynamic_table", "privilege": "select", "on": published},
                                {"privilege": "insert", "on": published},
                                {"privilege": "update", "on": published},
                                {"privilege": "delete", "on": published}]}
            ]
        });
        let path = dir.join("gateway.json");
        std::fs::write(&path, text.to_string()).unwrap();
        let (mut child, address) = start(&path);
        let channel = Channel::from_shared(format!("http://{address}"))
            .unwrap()
            .connect()
            .await
            .unwrap();
        let mut cy = FlightSqlServiceClient::new(channel.clone());
        cy.handshake("cy", "cy-pw").await.unwrap();
        let mut alice = FlightSqlServiceClient::new(channel.clone());
        alice.handshake("alice", "alice-pw").await.unwrap();
        let mut bob = FlightSqlServiceClient::new(channel.clone());
        bob.handshake("bob", "bob-pw").await.unwrap();
        let snapshots = || async {
            writer
                .load_table(&dst_ident)
                .await
                .unwrap()
                .metadata()
                .snapshots()
                .count()
        };
        let all = format!("select id, region, qty from {dst} order by id");

        // DML-001: VALUES and SELECT each commit one snapshot.
        let (first_write, result) = recorded(
            &mut cy,
            &format!("insert into {dst} values (1, 'north', 5), (2, 'south', null)"),
        )
        .await;
        assert_eq!(result, ["2"]);
        assert_eq!(snapshots().await, 1);
        assert_eq!(
            query(&mut cy, &all).await,
            Ok(vec!["1|north|5".into(), "2|south|NULL".into()])
        );
        assert_eq!(
            query(
                &mut cy,
                &format!(
                    "insert into {dst} (id, region) select id + 100, region from {src} where id < 3"
                )
            )
            .await,
            Ok(vec!["3".into()])
        );
        assert_eq!(snapshots().await, 2);
        assert_eq!(
            query(
                &mut cy,
                &format!("select id from {dst} at (query => '{first_write}') order by id")
            )
            .await
            .unwrap(),
            ["1", "2"]
        );
        assert_eq!(
            lakespace_code(
                &mut cy,
                &format!("select id from {src} at (query => '{first_write}')")
            )
            .await,
            "LAKESPACE_SNAPSHOT_EXPIRED"
        );
        assert_eq!(
            lakespace_code(
                &mut cy,
                &format!("select id from {dst} before (query => '{first_write}')")
            )
            .await,
            "LAKESPACE_SNAPSHOT_EXPIRED"
        );
        assert_eq!(
            query(
                &mut cy,
                &format!("select count(*), count(qty) from {dst} where id >= 100")
            )
            .await,
            Ok(vec!["3|0".into()])
        );
        // The source is read under the writer's policy: alice copies only
        // the north rows, with qty masked.
        query(
            &mut alice,
            &format!("insert into {dst} select id + 200, region, qty from {src}"),
        )
        .await
        .unwrap();
        assert_eq!(
            query(
                &mut cy,
                &format!("select id, qty from {dst} where id >= 200 order by id")
            )
            .await,
            Ok(vec!["200|NULL".into(), "204|NULL".into()])
        );
        // A Flight SQL update reports the rows it added.
        assert_eq!(
            cy.execute_update(format!("insert into {dst} values (300, 'east', 1)"), None)
                .await
                .unwrap(),
            1
        );
        assert_eq!(snapshots().await, 4);

        // Without INSERT nothing is written.
        let denied = format!("insert into {dst} values (9, 'west', 9)");
        assert_eq!(
            lakespace_code(&mut bob, &denied).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        // DML-004: a NOT NULL column without a value fails before any data
        // is written.
        for bad in [
            format!("insert into {dst} (region) values ('west')"),
            format!("insert into {dst} values (null, 'west', 1)"),
            format!(
                "insert into {dst} select case when id = 5 then null else id end, region, qty from {src}"
            ),
        ] {
            assert_eq!(
                lakespace_code(&mut cy, &bad).await,
                "LAKESPACE_CONSTRAINT_VIOLATION",
                "{bad}"
            );
        }
        // A table without an INSERT grant is refused before it is looked
        // up, so the refusal does not say whether it exists.
        assert_eq!(
            lakespace_code(
                &mut cy,
                &format!("insert into {dst}_nope values (1, 'a', 1)")
            )
            .await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        assert_eq!(snapshots().await, 4);

        // An INSERT into a change-tracked table is a change: a stream on it
        // returns the new rows.
        query(&mut cy, &format!("create stream {feed} on table {dst}"))
            .await
            .unwrap();
        query(
            &mut cy,
            &format!("insert into {dst} by name select 'north' as region, 400 as id"),
        )
        .await
        .unwrap();
        assert_eq!(
            query(
                &mut cy,
                &format!("select id, region, qty, \"lakespace$action\" from {feed}")
            )
            .await,
            Ok(vec!["400|north|NULL|INSERT".into()])
        );

        // DML-003: INSERT OVERWRITE replaces every row in one snapshot. A
        // role that reads the table through a row filter may not: it would
        // remove rows it cannot see.
        let overwrite = format!("insert overwrite into {dst} values (9, 'west', 9)");
        assert_eq!(
            lakespace_code(&mut alice, &overwrite).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        assert_eq!(query(&mut cy, &overwrite).await, Ok(vec!["1".into()]));
        let t = writer.load_table(&dst_ident).await.unwrap();
        assert_eq!(t.metadata().snapshots().count(), 6);
        assert_eq!(
            t.metadata()
                .current_snapshot()
                .unwrap()
                .summary()
                .operation
                .as_str(),
            "overwrite"
        );
        assert_eq!(query(&mut cy, &all).await, Ok(vec!["9|west|9".into()]));

        // NSQL-TT-008: the historical source stays pinned after a newer snapshot lands.
        let src_ident = ::iceberg::TableIdent::new(ns.clone(), src_name.clone());
        let old = writer
            .load_table(&src_ident)
            .await
            .unwrap()
            .metadata()
            .current_snapshot_id()
            .unwrap();
        append(&c, &format!("{WRITE_NS}.{src_name}"), 8..10).await;
        let insert =
            "when not matched then insert (id, region, qty) values (s.id, s.region, s.qty)";
        let (source_query, source_count) = recorded(
            &mut cy,
            &format!("select count(*) from {src} at (snapshot => {old})"),
        )
        .await;
        assert_eq!(source_count, ["8"]);
        let pinned = format!(
            "merge into {dst} d using {src} at (query => '{source_query}') s on d.id = s.id {insert}"
        );
        let (merge_query, inserted) = recorded(&mut cy, &pinned).await;
        assert_eq!(inserted, ["8"]);
        for (table, expected) in [(&src, "8"), (&dst, "9")] {
            let (_, count) = recorded(
                &mut cy,
                &format!("select count(*) from {table} at (query => '{merge_query}')"),
            )
            .await;
            assert_eq!(count, [expected]);
        }
        assert_eq!(snapshots().await, 7);
        assert_eq!(
            query(
                &mut cy,
                &format!("select id from {dst} where id >= 8 order by id")
            )
            .await,
            Ok(vec!["9".into()])
        );

        let merge = format!(
            "merge into {dst} d using (select id, region, qty + cast(1000 as int) as qty from {src}) s on d.id = s.id when matched then update set qty = coalesce(s.qty, d.qty) {insert}"
        );
        let mut prepared = cy.prepare(merge, None).await.unwrap();
        assert_eq!(prepared.execute_update().await.unwrap(), 10);
        prepared.close().await.unwrap();
        assert_eq!(snapshots().await, 8);
        assert_eq!(
            query(
                &mut cy,
                &format!("select id, qty from {dst} where id >= 8 order by id")
            )
            .await,
            Ok(vec!["8|1008".into(), "9|1009".into()])
        );
        // A value that fails as the writer applies it is the client's error,
        // and nothing is committed.
        let bad_value = format!(
            "merge into {dst} d using {src} s on d.id = s.id when matched then update set qty = cast(s.region as int)"
        );
        assert_eq!(
            lakespace_code(&mut cy, &bad_value).await,
            "LAKESPACE_INVALID_CAST"
        );
        assert_eq!(snapshots().await, 8);
        let noop = format!("merge into {dst} d using {src} s on d.id = s.id {insert}");
        assert_eq!(cy.execute_update(noop, None).await.unwrap(), 0);
        let rows_before = query(&mut cy, &all).await.unwrap();
        let null_key = format!(
            "merge into {dst} d using (select cast(null as bigint) as id, region, qty from {src}) s on d.id = s.id {insert}"
        );
        assert_eq!(
            lakespace_code(&mut cy, &null_key).await,
            "LAKESPACE_CONSTRAINT_VIOLATION"
        );
        // NSQL-DML-009: many-to-one matching fails without a new snapshot.
        let duplicate = format!(
            "merge into {dst} d using (select id from {src} union all select id from {src}) s on d.id = s.id when matched then delete"
        );
        let Err(arrow_flight::error::FlightError::Tonic(status)) =
            cy.execute(duplicate.clone(), None).await
        else {
            panic!("expected a cardinality refusal");
        };
        assert_eq!(
            status.metadata().get("lakespace-code").unwrap(),
            "LAKESPACE_DML_NONDETERMINISTIC"
        );
        assert_eq!(
            status.metadata().get("lakespace-sqlstate").unwrap(),
            "21000"
        );
        assert_eq!(
            lakespace_code(&mut alice, &duplicate).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        assert_eq!(snapshots().await, 8);
        assert_eq!(query(&mut cy, &all).await.unwrap(), rows_before);

        cy.execute_update(
            format!("insert into {dst} values (10, 'north', null)"),
            None,
        )
        .await
        .unwrap();
        let nullable = format!(
            "merge into {dst} d using (select id + 1 as id, region, qty from {dst} where id = 10) s on d.qty = s.qty {insert}"
        );
        assert_eq!(cy.execute_update(nullable, None).await.unwrap(), 1);
        assert_eq!(
            query(
                &mut cy,
                &format!("select id from {dst} where qty is null order by id")
            )
            .await,
            Ok(vec!["10".into(), "11".into()])
        );
        assert_eq!(snapshots().await, 10);
        merge_authorization::masked_source_key_updates_its_visible_match(
            &mut alice, &mut cy, &src, &dst,
        )
        .await;
        assert_eq!(snapshots().await, 11);
        query(&mut cy, &format!(
            "create dynamic table {published} target_lag = downstream as select id, region, qty from {src}"
        )).await.unwrap();
        visible(&mut cy, &format!("select count(*) from {published}"), "10").await;
        query(&mut cy, &format!("alter dynamic table {published} suspend"))
            .await
            .unwrap();
        append(&c, &format!("{WRITE_NS}.{src_name}"), 20..21).await;
        let masked_source = format!(
            "merge into {dst} d using {published} s on d.id=s.id when matched then update set qty=s.qty"
        );
        assert_eq!(
            lakespace_code(&mut alice, &masked_source).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        assert_eq!(snapshots().await, 11);
        let from_published = format!(
            "merge into {dst} d using (select id + 1000 as id, region, qty from {published} where id in (3, 20)) s on d.id=s.id {insert}"
        );
        assert_eq!(cy.execute_update(from_published, None).await.unwrap(), 1);
        assert_eq!(
            query(
                &mut cy,
                &format!("select id from {dst} where id >= 1000 order by id")
            )
            .await
            .unwrap(),
            ["1003"]
        );
        assert_eq!(snapshots().await, 12);
        let published_ident =
            ::iceberg::TableIdent::new(ns.clone(), format!("{src_name}_published"));
        let published_head = || async {
            writer
                .load_table(&published_ident)
                .await
                .unwrap()
                .metadata()
                .current_snapshot_id()
                .unwrap()
        };
        let version = published_head().await;
        let dynamic_target = format!(
            "merge into {published} d using {src} s on d.id=s.id when matched then update set qty=s.qty"
        );
        assert_eq!(
            lakespace_code(&mut cy, &dynamic_target).await,
            "LAKESPACE_FEATURE_UNSUPPORTED"
        );
        // No table DML writes a dynamic table, its owner's included, even
        // with every write privilege on its name: only its refresh does.
        for dml in [
            format!("insert into {published} values (99, 'north', 1)"),
            format!("insert overwrite into {published} select id, region, qty from {src}"),
            format!("update {published} set qty = 0 where id = 1"),
            format!("delete from {published} where id = 1"),
        ] {
            assert_eq!(
                lakespace_code(&mut cy, &dml).await,
                "LAKESPACE_FEATURE_UNSUPPORTED",
                "{dml}"
            );
        }
        assert_eq!(
            query(&mut cy, &format!("select count(*) from {published}"))
                .await
                .unwrap(),
            ["10"]
        );
        assert_eq!(published_head().await, version);
        query(&mut cy, &format!("drop dynamic table {published}"))
            .await
            .unwrap();
        query(&mut cy, &format!("drop stream {feed}"))
            .await
            .unwrap();

        verify_restored_query_history(&mut cy, &stack, &c, &src, &history, &restored).await;
        conditional_merge_clauses(&mut cy, &balances, &delta).await;
        merge_all_by_name(&mut cy, &mut alice, &balances, &delta).await;

        child.kill().ok();
        child.wait().ok();
        let logs = child.take_stderr();
        for (key, value) in stack.secrets() {
            assert!(!logs.contains(&value), "the gateway's output carries {key}");
        }
        merge_recovery::verify(&path, &c, &src, &dst).await;
        std::fs::remove_dir_all(&dir).ok();
    }
    /// NSQL-DML-008: the first applicable WHEN clause wins, and the whole
    /// MERGE lands as one snapshot.
    async fn conditional_merge_clauses(
        client: &mut FlightSqlServiceClient<Channel>,
        balances: &str,
        delta: &str,
    ) {
        for (table, rows) in [
            (balances, "(1, 10), (2, 20), (NULL, 5)"),
            (delta, "(1, 11), (2, 0), (3, 30), (NULL, 6)"),
        ] {
            query(client, &format!("create table {table} (k BIGINT, v INT)"))
                .await
                .unwrap();
            query(client, &format!("insert into {table} values {rows}"))
                .await
                .unwrap();
        }
        let (before, _) = recorded(client, &format!("select count(*) from {balances}")).await;
        let merge = format!(
            "merge into {balances} t using {delta} s on t.k = s.k \
             when matched and s.v = 0 then delete \
             when matched then update set v = s.v \
             when not matched then insert (k, v) values (s.k, s.v)"
        );
        let (merged, _) = recorded(client, &merge).await;
        let all =
            |at: &str| format!("select k, v from {balances} at (query => '{at}') order by k, v");
        assert_eq!(
            query(client, &all(&merged)).await.unwrap(),
            ["1|11", "3|30", "NULL|5", "NULL|6"]
        );
        assert_eq!(
            query(client, &all(&before)).await.unwrap(),
            ["1|10", "2|20", "NULL|5"]
        );
        // A clause after one without a condition is never used.
        let unreachable = format!(
            "merge into {balances} t using {delta} s on t.k = s.k \
             when matched then delete when matched and s.v = 0 then delete"
        );
        assert_eq!(
            lakespace_code(client, &unreachable).await,
            "LAKESPACE_SYNTAX_ERROR"
        );
        for table in [balances, delta] {
            query(client, &format!("drop table {table}")).await.unwrap();
        }
    }
    /// NSQL-DML-010: `UPDATE ALL BY NAME` and `INSERT ALL BY NAME` bind the
    /// source's columns to the target's by name, whatever their order. The
    /// update keeps the column the source does not name; the insert gives it
    /// its write default. A source column without a target column, and a
    /// caller without UPDATE, are refused before anything is written.
    async fn merge_all_by_name(
        builder: &mut FlightSqlServiceClient<Channel>,
        inserter: &mut FlightSqlServiceClient<Channel>,
        balances: &str,
        delta: &str,
    ) {
        inserter
            .execute_update("use role analyst".into(), None)
            .await
            .unwrap();
        for sql in [
            format!("create table {balances} (k BIGINT, v INT)"),
            format!("alter table {balances} add column unit INT DEFAULT 5"),
            format!("insert into {balances} values (1, 10, 7), (2, 20, 8)"),
            // The source's columns in another order than the target's.
            format!("create table {delta} (v INT, k BIGINT)"),
            format!("insert into {delta} values (11, 1), (30, 3)"),
        ] {
            query(builder, &sql).await.unwrap();
        }
        let all = format!("select k, v, unit from {balances} order by k");
        let before = ["1|10|7", "2|20|8"];
        assert_eq!(query(builder, &all).await.unwrap(), before);
        let by_name = |source: &str| {
            format!(
                "merge into {balances} t using {source} s on t.k = s.k \
                 when matched then update all by name \
                 when not matched then insert all by name"
            )
        };
        let (snapshot, _) = recorded(builder, &format!("select count(*) from {balances}")).await;
        // A source column without a target column writes nothing.
        let wider = by_name(&format!("(select v, k, v as extra from {delta})"));
        assert_eq!(
            lakespace_code(builder, &wider).await,
            "LAKESPACE_COLUMN_NOT_FOUND"
        );
        // The inserter may insert but not update: refused before dispatch.
        assert_eq!(
            lakespace_code(inserter, &by_name(delta)).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        assert_eq!(query(builder, &all).await.unwrap(), before);
        let at =
            |id: &str| format!("select k, v, unit from {balances} at (query => '{id}') order by k");
        assert_eq!(query(builder, &at(&snapshot)).await.unwrap(), before);

        let (merged, _) = recorded(builder, &by_name(delta)).await;
        let after = ["1|11|7", "2|20|8", "3|30|5"];
        assert_eq!(query(builder, &at(&merged)).await.unwrap(), after);
        assert_eq!(query(builder, &all).await.unwrap(), after);

        // INSERT ALL BY NAME needs INSERT only.
        let insert_only = format!(
            "merge into {balances} t using (select cast(40 as int) as v, cast(4 as bigint) as k) s \
             on t.k = s.k when not matched then insert all by name"
        );
        assert_eq!(query(inserter, &insert_only).await.unwrap(), ["1"]);
        assert_eq!(
            query(builder, &all).await.unwrap(),
            ["1|11|7", "2|20|8", "3|30|5", "4|40|5"]
        );
        for table in [balances, delta] {
            query(builder, &format!("drop table {table}"))
                .await
                .unwrap();
        }
    }
    async fn verify_restored_query_history(
        client: &mut FlightSqlServiceClient<Channel>,
        stack: &CatalogStack,
        writer: &Coordinator,
        source: &str,
        history: &str,
        restored: &str,
    ) {
        use lakespace_iceberg_write::expire::{ExpireOptions, expire_snapshots};

        let create = format!("create table {history} (region VARCHAR)");
        query(client, &create).await.unwrap();
        let (write_id, _) =
            recorded(client, &format!("insert into {history} values ('north')")).await;
        // Only the PIVOT value subquery scans history. Its provider disappears
        // from the final plan once the planner knows which columns to return.
        let (pivot_id, rows) = recorded(client, &format!(
            "select * from (select region, qty from {source}) s pivot (count(*) for region in (select region from {history}))"
        )).await;
        assert!(!rows.is_empty());
        let read =
            |table, query_id| format!("select region from {table} at (query => '{query_id}')");
        let read_old = read(history, &pivot_id);
        query(client, &format!("insert into {history} values ('south')"))
            .await
            .unwrap();
        assert_eq!(query(client, &read_old).await.unwrap(), ["north"]);
        query(client, &format!("drop table {history}"))
            .await
            .unwrap();
        query(client, &create).await.unwrap();
        query(
            client,
            &format!("insert into {history} values ('replacement')"),
        )
        .await
        .unwrap();
        query(
            client,
            &format!("undrop table {history} rename to {restored}"),
        )
        .await
        .unwrap();
        for id in [&pivot_id, &write_id] {
            assert_eq!(
                lakespace_code(client, &read(history, id)).await,
                "LAKESPACE_SNAPSHOT_EXPIRED"
            );
            assert_eq!(query(client, &read(restored, id)).await.unwrap(), ["north"]);
        }

        let maintenance = Coordinator {
            port: Arc::new(
                RestCommitPort::connect(&stack.catalog_config(MAINTENANCE))
                    .await
                    .unwrap(),
            ),
            store: writer.store.clone(),
            profiles: writer.profiles.clone(),
            profile: writer.profile.clone(),
        };
        let ident = restored.strip_prefix("lake.").unwrap();
        let pins = writer.store.snapshot_pins().unwrap();
        expire_snapshots(
            &maintenance,
            &pins,
            ident,
            &ExpireOptions {
                older_than_ms: Some(i64::MAX),
                retain_last: Some(1),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(
            query(client, &format!("select count(*) from {restored}"))
                .await
                .unwrap(),
            ["2"]
        );
        for id in [&pivot_id, &write_id] {
            assert_eq!(
                lakespace_code(client, &read(restored, id)).await,
                "LAKESPACE_SNAPSHOT_EXPIRED"
            );
        }
    }

    async fn await_run(pg: &tokio_postgres::Client, id: &str) -> (String, Option<String>) {
        tokio::time::timeout(std::time::Duration::from_secs(45), async {
            loop {
                let sql = "SELECT state, error_code FROM lakespace_engine.engine_task_runs WHERE run_id=$1::text::uuid";
                let row = pg.query_one(sql, &[&id]).await.unwrap();
                let state: String = row.get(0);
                if state != "pending" && state != "running" {
                    return (state, row.get(1));
                }
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
        })
        .await
        .expect("task did not reach a terminal state")
    }

    /// A pipe through Flight SQL (NSQL-STG-007, gateway half of its
    /// definition): `CREATE PIPE` records an object of kind pipe whose
    /// load is a task run by the gateway's runner as the creating user and
    /// role; `SHOW PIPES` lists it and `SHOW TASKS` does not; `REFRESH`
    /// records one run of it, by a role that may operate it; `SUSPEND`
    /// stops it and only its owner drops it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore = "needs the catalog stack (engine/catalog-stack)"]
    async fn pipe_lifecycle_records_a_load_task_for_its_owner() {
        let stack = CatalogStack::load();
        let db = format!("pipes_{}", uuid::Uuid::now_v7().simple());
        let read = stack.catalog_config(PLANNER);
        let write = stack.catalog_config(WRITER);
        let writer = catalog::connect(&write).await.unwrap();
        let ns = ::iceberg::NamespaceIdent::new(WRITE_NS.into());
        if !writer.namespace_exists(&ns).await.unwrap() {
            writer
                .create_namespace(&ns, Default::default())
                .await
                .unwrap();
        }
        let schema = format!("{db}.{WRITE_NS}");
        let suffix = uuid::Uuid::now_v7().simple().to_string();
        let table = format!("{schema}.landed_{suffix}");
        let stage = format!("{schema}.inbox");
        let pipe = format!("{schema}.feed");
        let settings = serde_json::json!({
            "listen":"127.0.0.1:0",
            "coordinator":{"name":db,"db":stack.engine_db_config()},
            "databases":[{"name":db,"iceberg":{"uri":read.uri,"warehouse":read.warehouse,"credential":read.credential,
                "scope":read.scope,"lake_root":stack.lake_root(),"storage":{"s3.region":"us-east-1","s3.path-style-access":"true"},
                "ddl_credential":write.credential,"engine_db":stack.engine_db_config()}}],
            "users":[{"name":"mia","salt":"0a0b","password_sha256":password_hash("0a0b","mia-pw"),"default_role":"loader","roles":["loader"]},
                {"name":"operator","salt":"0e0f","password_sha256":password_hash("0e0f","operator-pw"),"default_role":"ops","roles":["ops"]}],
            "roles":[{"name":"loader","grants":[{"table":table}],"privileges":[
                    {"privilege":"create","on":schema},
                    {"privilege":"create stage","on":schema},
                    {"privilege":"create pipe","on":schema},
                    {"privilege":"ownership","on":table},
                    {"kind":"stage","privilege":"ownership","on":stage},
                    {"kind":"pipe","privilege":"ownership","on":pipe}]},
                {"name":"ops","grants":[],"privileges":[{"kind":"pipe","privilege":"operate","on":pipe}]}]
        });
        let dir = dir();
        let path = dir.join("gateway.json");
        std::fs::write(&path, settings.to_string()).unwrap();
        let (child, address) = start(&path);
        let channel = Channel::from_shared(format!("http://{address}"))
            .unwrap()
            .connect()
            .await
            .unwrap();
        let mut mia = FlightSqlServiceClient::new(channel.clone());
        mia.handshake("mia", "mia-pw").await.unwrap();
        let mut operator = FlightSqlServiceClient::new(channel);
        operator.handshake("operator", "operator-pw").await.unwrap();
        let (pg, connection) =
            tokio_postgres::connect(&stack.engine_db_config(), tokio_postgres::NoTls)
                .await
                .unwrap();
        tokio::spawn(connection);

        query(&mut mia, &format!("CREATE TABLE {table} (a INT, b INT)"))
            .await
            .unwrap();
        query(&mut mia, &format!("CREATE STAGE {stage}"))
            .await
            .unwrap();
        let create = format!(
            "CREATE PIPE {pipe} COMMENT = 'inbox' AS COPY INTO {table} FROM @{stage} \
             FORMAT = (TYPE = CSV HEADER = TRUE)"
        );
        assert_eq!(
            lakespace_code(&mut operator, &create).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        query(&mut mia, &create).await.unwrap();
        let recorded = pg
            .query_one(
                "SELECT o.object_id::text, t.owner_principal, t.run_role, t.state, \
                        t.every_seconds, t.body[1] \
                   FROM lakespace_engine.engine_objects o \
                   JOIN lakespace_engine.engine_tasks t ON t.task_id = o.object_id \
                  WHERE o.database_name = $1 AND o.object_name = 'feed' AND o.kind = 'pipe' \
                    AND o.dropped_at IS NULL",
                &[&db],
            )
            .await
            .unwrap();
        let id: String = recorded.get(0);
        assert_eq!(
            (
                recorded.get::<_, String>(1),
                recorded.get::<_, String>(2),
                recorded.get::<_, String>(3),
                recorded.get::<_, i64>(4),
            ),
            ("mia".into(), "loader".into(), "suspended".into(), 60)
        );
        let body: String = recorded.get(5);
        assert!(
            body.to_ascii_lowercase().contains("on_error = skip_file"),
            "{body}"
        );

        let listed = query(&mut operator, &format!("SHOW PIPES IN SCHEMA {schema}"))
            .await
            .unwrap();
        assert_eq!(listed.len(), 1, "{listed:?}");
        assert!(listed[0].starts_with("feed|"), "{listed:?}");
        assert!(
            query(&mut mia, &format!("SHOW TASKS IN SCHEMA {schema}"))
                .await
                .unwrap()
                .is_empty()
        );

        // REFRESH queues one load, run by the runner as mia under loader.
        query(&mut operator, &format!("ALTER PIPE {pipe} REFRESH"))
            .await
            .unwrap();
        let run: String = pg
            .query_one(
                "SELECT run_id::text FROM lakespace_engine.engine_task_runs \
                  WHERE task_id = $1::text::uuid AND trigger = 'execute'",
                &[&id],
            )
            .await
            .unwrap()
            .get(0);
        let (state, _) = await_run(&pg, &run).await;
        assert!(state != "interrupted" && state != "cancelled", "{state}");
        let who = pg
            .query_one(
                "SELECT owner_principal, run_role, requested_by FROM lakespace_engine.engine_task_runs \
                  WHERE run_id = $1::text::uuid",
                &[&run],
            )
            .await
            .unwrap();
        assert_eq!(
            (
                who.get::<_, String>(0),
                who.get::<_, String>(1),
                who.get::<_, String>(2)
            ),
            ("mia".into(), "loader".into(), "operator".into())
        );

        query(&mut operator, &format!("ALTER PIPE {pipe} RESUME"))
            .await
            .unwrap();
        query(&mut operator, &format!("ALTER PIPE {pipe} SUSPEND"))
            .await
            .unwrap();
        assert_eq!(
            lakespace_code(&mut operator, &format!("DROP PIPE {pipe}")).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        query(&mut mia, &format!("DROP PIPE {pipe}")).await.unwrap();
        assert!(
            query(&mut mia, &format!("SHOW PIPES IN SCHEMA {schema}"))
                .await
                .unwrap()
                .is_empty()
        );
        drop(child);
    }

    /// Loading and unloading on the gateway with credentials issued for one
    /// stage (NSQL-STG-004, NSQL-STG-005, NSQL-STG-006, NSQL-STG-007): `COPY
    /// INTO` loads each staged file once in one commit, `ON_ERROR =
    /// CONTINUE` loads the rows that cast and reports the rest, a pipe's
    /// loads, run by the task runner as its owner, pick up only the files it
    /// has not loaded, `COPY INTO @stage` writes a query's rows to a new
    /// file with a WRITE key, and a query reads staged files in each format
    /// (NSQL-STG-001).
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore = "needs the catalog stack (engine/catalog-stack)"]
    async fn copy_and_pipes_load_staged_files_once() {
        use datafusion::object_store::path::Path as ObjectPath;
        use datafusion::object_store::{ObjectStoreExt, PutPayload};
        use lakespace_gateway::config::GatewayConfig;
        use lakespace_gateway::iceberg_source::profile_name;
        use lakespace_gateway::stage_vending::StageVendor;
        use lakespace_sql::plan::stages::{
            ResolvedStage, StageAccess, StageLocation, StageStorage,
        };

        let stack = CatalogStack::load();
        let db = format!("loads_{}", uuid::Uuid::now_v7().simple());
        let read = stack.catalog_config(PLANNER);
        let write = stack.catalog_config(WRITER);
        let writer = catalog::connect(&write).await.unwrap();
        let ns = ::iceberg::NamespaceIdent::new(WRITE_NS.into());
        if !writer.namespace_exists(&ns).await.unwrap() {
            writer
                .create_namespace(&ns, Default::default())
                .await
                .unwrap();
        }
        let schema = format!("{db}.{WRITE_NS}");
        let suffix = uuid::Uuid::now_v7().simple().to_string();
        let copied = format!("{schema}.copied_{suffix}");
        let piped = format!("{schema}.piped_{suffix}");
        let sink = format!("{schema}.consumed_{suffix}");
        let stream = format!("{schema}.changes");
        let task = format!("{schema}.consume");
        let stage = format!("{schema}.drop");
        let pipe = format!("{schema}.feed");
        let dir = dir();
        let secret_file = dir.join("stage-vendor-secret");
        std::fs::write(&secret_file, stack.stage_vendor_secret()).unwrap();
        let settings = serde_json::json!({
            "listen":"127.0.0.1:0",
            "coordinator":{"name":db,"db":stack.engine_db_config()},
            "databases":[{"name":db,"iceberg":{"uri":read.uri,"warehouse":read.warehouse,"credential":read.credential,
                "scope":read.scope,"lake_root":stack.lake_root(),"storage":{"s3.region":"us-east-1","s3.path-style-access":"true"},
                "ddl_credential":write.credential,"engine_db":stack.engine_db_config(),
                "stage_vendor":{"sts_endpoint":stack.s3_endpoint(),"s3_endpoint":stack.s3_endpoint(),
                    "access_key_id":stack.stage_vendor_access_key(),
                    "secret_key":{"file":secret_file.to_string_lossy()}}}}],
            "users":[{"name":"mia","salt":"0a0b","password_sha256":password_hash("0a0b","mia-pw"),"default_role":"loader","roles":["loader","relation_only","stage_only"]}],
            "roles":[{"name":"relation_only","grants":[{"table":copied}]},
                      {"name":"stage_only","grants":[],"privileges":[{"kind":"stage","privilege":"read","on":stage}]},
                      {"name":"loader","grants":[{"table":copied},{"table":piped},{"table":stream},{"table":sink}],"privileges":[
                {"privilege":"create","on":schema},
                {"privilege":"create stage","on":schema},
                {"privilege":"create pipe","on":schema},
                {"privilege":"create task","on":schema},
                {"kind":"task","privilege":"ownership","on":task},
                {"privilege":"ownership","on":stream},
                {"privilege":"ownership","on":sink},
                {"privilege":"ownership","on":copied},
                {"privilege":"ownership","on":piped},
                {"kind":"stage","privilege":"ownership","on":stage},
                {"kind":"pipe","privilege":"ownership","on":pipe}]}]
        });
        let text = settings.to_string();
        let path = dir.join("gateway.json");
        std::fs::write(&path, &text).unwrap();
        let (child, address) = start(&path);
        let channel = Channel::from_shared(format!("http://{address}"))
            .unwrap()
            .connect()
            .await
            .unwrap();
        let mut mia = FlightSqlServiceClient::new(channel);
        mia.handshake("mia", "mia-pw").await.unwrap();
        let (pg, connection) =
            tokio_postgres::connect(&stack.engine_db_config(), tokio_postgres::NoTls)
                .await
                .unwrap();
        tokio::spawn(connection);

        for t in [&copied, &piped, &sink] {
            query(
                &mut mia,
                &format!("CREATE TABLE {t} (id BIGINT NOT NULL, name VARCHAR)"),
            )
            .await
            .unwrap();
        }
        query(
            &mut mia,
            &format!("CREATE STAGE {stage} FORMAT = (TYPE = CSV HEADER = TRUE)"),
        )
        .await
        .unwrap();
        let row = pg
            .query_one(
                "SELECT object_id::text, revision FROM lakespace_engine.engine_objects \
                 WHERE database_name = $1 AND object_name = 'drop' AND kind = 'stage' \
                   AND dropped_at IS NULL",
                &[&db],
            )
            .await
            .unwrap();
        let (stage_id, revision): (String, i64) = (row.get(0), row.get(1));
        // The test places files with a WRITE key, as an upload would.
        let vendor = StageVendor::open(&GatewayConfig::parse(&text).unwrap())
            .unwrap()
            .expect("a stage vendor is configured");
        let upload = vendor
            .store(&ResolvedStage {
                name: datafusion::common::TableReference::full(db.as_str(), WRITE_NS, "drop"),
                id: stage_id.clone(),
                revision,
                location: StageLocation::Internal {
                    prefix: format!("{}/_stages/{stage_id}/", stack.lake_root()),
                    profile: profile_name(&db),
                },
                path: None,
                format: None,
                access: StageAccess::Write,
            })
            .await
            .unwrap();
        let put = async |name: &str, body: &str| {
            upload
                .store
                .put(
                    &ObjectPath::parse(format!("{}/{name}", upload.root.as_ref())).unwrap(),
                    PutPayload::from(body.as_bytes().to_vec()),
                )
                .await
                .unwrap();
        };
        put("a.csv", "id,name\n1,ann\n2,bo\n").await;
        put("b.csv", "id,name\n3,cy\nx,dee\n").await;
        let count = async |c: &mut FlightSqlServiceClient<Channel>, t: &str| -> String {
            query(c, &format!("SELECT count(*) FROM {t}"))
                .await
                .unwrap()[0]
                .clone()
        };

        // COPY: b.csv holds a value that does not cast. CONTINUE loads the
        // rest and says so; running it again loads nothing.
        let copy = format!("COPY INTO {copied} FROM @{stage} ON_ERROR = CONTINUE");
        let out = query(&mut mia, &copy).await.unwrap();
        assert_eq!(out[0], "a.csv|LOADED|2|0|NULL", "{out:?}");
        assert!(out[1].starts_with("b.csv|PARTIALLY_LOADED|1|1|"), "{out:?}");
        assert_eq!(count(&mut mia, &copied).await, "3");
        let again = query(&mut mia, &copy).await.unwrap();
        assert!(again.iter().all(|r| r.contains("|SKIPPED|")), "{again:?}");
        assert_eq!(count(&mut mia, &copied).await, "3");

        query(
            &mut mia,
            &format!("CREATE STREAM {stream} ON TABLE {piped}"),
        )
        .await
        .unwrap();
        query(
            &mut mia,
            &format!(
                "CREATE TASK {task} WHEN STREAM {stream} HAS DATA SCHEDULE = EVERY 1 DAY \
             AS INSERT INTO {sink} SELECT id, name FROM {stream}"
            ),
        )
        .await
        .unwrap();
        query(&mut mia, &format!("ALTER TASK {task} RESUME"))
            .await
            .unwrap();
        // A pipe: each REFRESH is a load run as mia under loader, and loads
        // only the files it has not loaded yet.
        query(
            &mut mia,
            &format!("CREATE PIPE {pipe} AS COPY INTO {piped} FROM @{stage} ON_ERROR = CONTINUE"),
        )
        .await
        .unwrap();
        let refresh = async |c: &mut FlightSqlServiceClient<Channel>| -> (String, Option<String>) {
            query(c, &format!("ALTER PIPE {pipe} REFRESH"))
                .await
                .unwrap();
            let run: String = pg
                .query_one(
                    "SELECT r.run_id::text FROM lakespace_engine.engine_task_runs r \
                       JOIN lakespace_engine.engine_objects o ON o.object_id = r.task_id \
                      WHERE o.database_name = $1 AND o.object_name = 'feed' AND o.kind = 'pipe' \
                      ORDER BY r.created_at DESC, r.run_id DESC LIMIT 1",
                    &[&db],
                )
                .await
                .unwrap()
                .get(0);
            await_run(&pg, &run).await
        };
        assert_eq!(refresh(&mut mia).await, ("succeeded".into(), None));
        assert_eq!(count(&mut mia, &piped).await, "3");
        let task_id: String = pg
            .query_one(
                "SELECT object_id::text FROM lakespace_engine.engine_objects
                 WHERE database_name=$1 AND kind='task' AND object_name='consume'",
                &[&db],
            )
            .await
            .unwrap()
            .get(0);
        let due = async |previous_runs: i64| {
            // Bring this task's daily occurrence due on the gateway scheduler.
            let updated = pg
                .execute(
                    "UPDATE lakespace_engine.engine_tasks SET next_run_at=clock_timestamp()
                     WHERE task_id=$1::text::uuid",
                    &[&task_id],
                )
                .await
                .unwrap();
            assert_eq!(updated, 1);
            let run_id: String = tokio::time::timeout(std::time::Duration::from_secs(60), async {
                loop {
                    let run = pg
                        .query_opt(
                            "SELECT run_id::text FROM lakespace_engine.engine_task_runs
                             WHERE task_id=$1::text::uuid AND trigger='schedule'
                             ORDER BY created_at, run_id OFFSET $2",
                            &[&task_id, &previous_runs],
                        )
                        .await
                        .unwrap();
                    if let Some(row) = run {
                        return row.get(0);
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                }
            })
            .await
            .expect("scheduler did not submit the stream task");
            await_run(&pg, &run_id).await
        };
        assert_eq!(due(0).await, ("succeeded".into(), None));
        let consumed = format!("SELECT id, name FROM {sink} ORDER BY id");
        assert_eq!(
            query(&mut mia, &consumed).await.unwrap(),
            ["1|ann", "2|bo", "3|cy"]
        );
        put("c.csv", "id,name\n4,eve\n").await;
        assert_eq!(refresh(&mut mia).await, ("succeeded".into(), None));
        assert_eq!(count(&mut mia, &piped).await, "4");
        drop(mia);
        drop(child);
        let (child, address) = start(&path);
        let channel = Channel::from_shared(format!("http://{address}"))
            .unwrap()
            .connect()
            .await
            .unwrap();
        let mut mia = FlightSqlServiceClient::new(channel);
        mia.handshake("mia", "mia-pw").await.unwrap();
        assert_eq!(due(1).await, ("succeeded".into(), None));
        assert_eq!(refresh(&mut mia).await, ("succeeded".into(), None));
        assert_eq!(count(&mut mia, &piped).await, "4");

        assert_eq!(due(2).await, ("skipped".into(), None));
        assert_eq!(
            query(&mut mia, &consumed).await.unwrap(),
            ["1|ann", "2|bo", "3|cy", "4|eve"]
        );
        query(&mut mia, &format!("DROP TASK {task}")).await.unwrap();
        query(&mut mia, &format!("DROP STREAM {stream}"))
            .await
            .unwrap();

        // Unloading: the query's rows go to a new file below the path, which
        // LIST then shows and a READ key reads back.
        async fn lineage(
            client: &mut FlightSqlServiceClient<Channel>,
            name: &str,
        ) -> serde_json::Value {
            let request = serde_json::json!({"name": name.split('.').collect::<Vec<_>>()});
            let mut stream = client
                .do_action(arrow_flight::Action::new(
                    "CatalogLineage",
                    request.to_string().into_bytes(),
                ))
                .await
                .unwrap();
            serde_json::from_slice(&stream.message().await.unwrap().unwrap().body).unwrap()
        }
        query(&mut mia, &format!("COPY INTO @{stage}/empty FROM (SELECT id FROM {copied} WHERE false) FORMAT = (TYPE = JSON)")).await.unwrap();
        let before_unload = lineage(&mut mia, &copied).await;
        assert!(
            before_unload["edges"]
                .as_array()
                .unwrap()
                .iter()
                .all(|edge| edge["endpoint"]["kind"] != "stage" || edge["upstream"] == true)
        );
        let out = query(
            &mut mia,
            &format!(
                "COPY INTO @{stage}/out FROM (SELECT id, name FROM {copied} ORDER BY id) \
                 FORMAT = (TYPE = JSON)"
            ),
        )
        .await
        .unwrap();
        let visible = lineage(&mut mia, &copied).await;
        let stage_id = lineage(&mut mia, &stage).await["anchor"]["object_id"]
            .as_str()
            .expect("stage lineage anchor has an object ID")
            .to_owned();
        for upstream in [true, false] {
            assert!(
                visible["edges"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|edge| edge["upstream"] == upstream
                        && edge["endpoint"]
                            == serde_json::json!({"kind":"stage","object_id":stage_id}))
            );
        }
        query(&mut mia, "USE ROLE relation_only").await.unwrap();
        let restricted = lineage(&mut mia, &copied).await;
        assert!(
            restricted["edges"]
                .as_array()
                .unwrap()
                .iter()
                .all(|edge| edge["endpoint"]["kind"] != "stage")
        );
        assert_eq!(lineage(&mut mia, &stage).await["found"], false);
        query(&mut mia, "USE ROLE stage_only").await.unwrap();
        assert!(
            lineage(&mut mia, &stage).await["edges"]
                .as_array()
                .unwrap()
                .is_empty()
        );
        query(&mut mia, "USE ROLE loader").await.unwrap();
        assert_eq!(out.len(), 1, "{out:?}");
        let row: Vec<&str> = out[0].split('|').collect();
        assert!(
            row[0].starts_with("out/data_") && row[0].ends_with("_0.json"),
            "{out:?}"
        );
        assert_eq!(row[1], "3", "{out:?}");
        let listed = query(&mut mia, &format!("LIST @{stage}/out"))
            .await
            .unwrap();
        assert_eq!(listed.len(), 1, "{listed:?}");
        assert!(
            listed[0].starts_with(&format!("{}|{}|", row[0], row[2])),
            "{listed:?}"
        );
        let download = vendor
            .store(&ResolvedStage {
                name: datafusion::common::TableReference::full(db.as_str(), WRITE_NS, "drop"),
                id: stage_id.clone(),
                revision,
                location: StageLocation::Internal {
                    prefix: format!("{}/_stages/{stage_id}/", stack.lake_root()),
                    profile: profile_name(&db),
                },
                path: None,
                format: None,
                access: StageAccess::Read,
            })
            .await
            .unwrap();
        let body = download
            .store
            .get(&ObjectPath::parse(format!("{}/{}", download.root.as_ref(), row[0])).unwrap())
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap();
        assert_eq!(
            String::from_utf8(body.to_vec()).unwrap(),
            "{\"id\":1,\"name\":\"ann\"}\n{\"id\":2,\"name\":\"bo\"}\n{\"id\":3,\"name\":\"cy\"}\n"
        );

        // Reading staged files as a table, in each format: CSV by position
        // in the stage's format, JSON and Parquet by name in the read's.
        assert_eq!(
            query(
                &mut mia,
                &format!("SELECT $1, $2 FROM @{stage}/a.csv ORDER BY $1")
            )
            .await
            .unwrap(),
            ["1|ann", "2|bo"]
        );
        assert_eq!(
            query(
                &mut mia,
                &format!(
                    "SELECT id, name FROM @{stage}/out (FORMAT => (TYPE = JSON)) \
                     WHERE id > 1 ORDER BY id"
                ),
            )
            .await
            .unwrap(),
            ["2|bo", "3|cy"]
        );
        query(
            &mut mia,
            &format!("COPY INTO @{stage}/pq FROM {copied} FORMAT = (TYPE = PARQUET)"),
        )
        .await
        .unwrap();
        assert_eq!(
            query(
                &mut mia,
                &format!(
                    "SELECT count(*), max(name) FROM @{stage}/pq (FORMAT => (TYPE = PARQUET))"
                ),
            )
            .await
            .unwrap(),
            ["3|cy"]
        );
        drop(child);
    }

    /// All six TASK commands through Flight SQL, including a run submitted by
    /// a different role and a scheduled run on the gateway's clock:
    /// NSQL-TASK-001 (a new task is suspended, `RESUME` schedules it),
    /// NSQL-TASK-004 (`AFTER` graphs, cycles refused), NSQL-TASK-005 (the
    /// creator's user and role, a revoked role stops the scheduled run),
    /// NSQL-TASK-006 (`EXECUTE TASK` runs once, as the requester) and NSQL-TASK-008 (a block stops at its
    /// first error; `BEGIN` inside a block is refused).
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore = "needs the catalog stack (engine/catalog-stack)"]
    async fn task_lifecycle_uses_the_creators_role_and_gateway_runner() {
        let stack = CatalogStack::load();
        let db = format!("tasks_{}", uuid::Uuid::now_v7().simple());
        let read = stack.catalog_config(PLANNER);
        let write = stack.catalog_config(WRITER);
        let writer = catalog::connect(&write).await.unwrap();
        let ns = ::iceberg::NamespaceIdent::new(WRITE_NS.into());
        if !writer.namespace_exists(&ns).await.unwrap() {
            writer
                .create_namespace(&ns, Default::default())
                .await
                .unwrap();
        }
        let schema = format!("{db}.{WRITE_NS}");
        let name = format!("{schema}.nightly");
        let mut grants = vec![serde_json::json!({"privilege":"create task","on":schema})];
        for task in [
            "nightly",
            "left_step",
            "right_step",
            "joined",
            "finish",
            "second_root",
            "gated",
            "overlapped",
        ] {
            grants.push(serde_json::json!({"kind":"task","privilege":"ownership","on":format!("{schema}.{task}")}));
        }
        let suffix = uuid::Uuid::now_v7().simple().to_string();
        let source = format!("{schema}.events_{suffix}");
        let dynamic = format!("{schema}.total_{suffix}");
        let (gate_source, feed) = (
            format!("{schema}.gate_{suffix}"),
            format!("{schema}.feed_{suffix}"),
        );
        grants.extend([
            serde_json::json!({"privilege":"create","on":schema}),
            serde_json::json!({"privilege":"create dynamic table","on":schema}),
            serde_json::json!({"privilege":"ownership","on":source}),
            serde_json::json!({"kind":"dynamic_table","privilege":"ownership","on":dynamic}),
            serde_json::json!({"kind":"dynamic_table","privilege":"select","on":dynamic}),
            serde_json::json!({"privilege":"ownership","on":gate_source}),
            serde_json::json!({"privilege":"ownership","on":feed}),
        ]);
        let settings = serde_json::json!({
            "listen":"127.0.0.1:0",
            "coordinator":{"name":db,"db":stack.engine_db_config()},
            "databases":[{"name":db,"iceberg":{"uri":read.uri,"warehouse":read.warehouse,"credential":read.credential,
                "scope":read.scope,"lake_root":stack.lake_root(),"storage":{"s3.region":"us-east-1","s3.path-style-access":"true"},
                "ddl_credential":write.credential,"engine_db":stack.engine_db_config()}}],
            "users":[{"name":"owner","salt":"0a0b","password_sha256":password_hash("0a0b","owner-pw"),"default_role":"builder","roles":["builder"]},
                {"name":"operator","salt":"0e0f","password_sha256":password_hash("0e0f","operator-pw"),"default_role":"ops","roles":["ops"]}],
            "roles":[{"name":"builder","grants":[{"table":source},{"table":gate_source},{"table":feed}],"privileges":grants},
                {"name":"ops","grants":[{"table":source,"row_filter":"amount > 10"}],"privileges":[{"kind":"dynamic_table","privilege":"select","on":dynamic},{"kind":"task","privilege":"operate","on":name}]}]
        });
        let dir = dir();
        let path = dir.join("gateway.json");
        std::fs::write(&path, settings.to_string()).unwrap();
        let (child, address) = start(&path);
        let channel = Channel::from_shared(format!("http://{address}"))
            .unwrap()
            .connect()
            .await
            .unwrap();
        let mut owner = FlightSqlServiceClient::new(channel.clone());
        owner.handshake("owner", "owner-pw").await.unwrap();
        let mut operator = FlightSqlServiceClient::new(channel);
        operator.handshake("operator", "operator-pw").await.unwrap();
        let (pg, connection) =
            tokio_postgres::connect(&stack.engine_db_config(), tokio_postgres::NoTls)
                .await
                .unwrap();
        tokio::spawn(connection);
        dynamic_lifecycle(&mut owner, &mut operator, &source, &dynamic).await;
        incremental_lifecycle(&mut owner, &pg, &stack, &source, &dynamic).await;
        query(&mut owner, &format!("CREATE TASK {name} SCHEDULE = EVERY 10 SECONDS AS BEGIN SELECT CAST(CASE WHEN CURRENT_USER() = 'owner' AND CURRENT_ROLE() = 'builder' THEN '1' ELSE 'wrong identity' END AS INT); SELECT 2; END")).await.unwrap();
        let listed = query(
            &mut operator,
            &format!("SHOW TASKS LIKE 'night%' IN SCHEMA {schema}"),
        )
        .await
        .unwrap();
        assert_eq!(listed.len(), 1);
        assert!(listed[0].contains("|SUSPENDED|EVERY 10 SECONDS|"));
        same_as_information_schema(
            &mut owner,
            &format!("SHOW TASKS IN DATABASE {db}"),
            &format!("SELECT * FROM {db}.information_schema.tasks"),
        )
        .await;
        same_as_information_schema(
            &mut operator,
            &format!("SHOW DYNAMIC TABLES IN DATABASE {db}"),
            &format!("SELECT * FROM {db}.information_schema.dynamic_tables"),
        )
        .await;
        // A manual run is the requester's: the owner's passes the body's
        // identity check, the operator's runs as operator under ops and fails it.
        let run = query(&mut owner, &format!("EXECUTE TASK {name}"))
            .await
            .unwrap();
        let id = run[0].split('|').next_back().unwrap();
        assert_eq!(await_run(&pg, id).await, ("succeeded".into(), None));
        let theirs = query(&mut operator, &format!("EXECUTE TASK {name}"))
            .await
            .unwrap();
        assert_eq!(
            await_run(&pg, theirs[0].split('|').next_back().unwrap()).await,
            ("failed".into(), Some("LAKESPACE_INVALID_CAST".into()))
        );
        // Each EXECUTE TASK is one run, and a suspended task has no other.
        let runs: i64 = pg
            .query_one(
                "SELECT count(*) FROM lakespace_engine.engine_task_runs WHERE task_id=\
                 (SELECT task_id FROM lakespace_engine.engine_task_runs WHERE run_id=$1::text::uuid)",
                &[&id],
            )
            .await
            .unwrap()
            .get(0);
        assert_eq!(runs, 2);
        assert_eq!(
            lakespace_code(&mut operator, &format!("ALTER TASK {name} SET RETRIES = 2")).await,
            "LAKESPACE_PERMISSION_DENIED"
        );
        query(
            &mut owner,
            &format!(
                "ALTER TASK {name} SET SCHEDULE = CRON '30 2 * * *' TIMEZONE 'America/New_York'"
            ),
        )
        .await
        .unwrap();
        query(&mut operator, &format!("ALTER TASK {name} RESUME"))
            .await
            .unwrap();
        let description = query(&mut owner, &format!("DESCRIBE TASK {name}"))
            .await
            .unwrap();
        for row in [
            "state|STARTED|NULL|SYSTEM",
            "schedule|CRON '30 2 * * *' TIMEZONE 'America/New_York'|NULL|USER",
            "overlap|SKIP|SKIP|DEFAULT",
        ] {
            assert!(description.contains(&row.to_owned()), "{description:?}");
        }
        // Bring this fixture's one occurrence due without waiting for the next calendar day.
        pg.execute("UPDATE lakespace_engine.engine_tasks SET next_run_at=clock_timestamp() WHERE task_id=(SELECT task_id FROM lakespace_engine.engine_task_runs WHERE run_id=$1::text::uuid)", &[&id]).await.unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(45), async {
            loop {
                let done: bool = pg.query_one("SELECT EXISTS(SELECT 1 FROM lakespace_engine.engine_task_runs WHERE task_id=(SELECT task_id FROM lakespace_engine.engine_task_runs WHERE run_id=$1::text::uuid) AND trigger='schedule' AND state='succeeded')", &[&id]).await.unwrap().get(0);
                if done {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
        })
        .await
        .unwrap();
        query(&mut operator, &format!("ALTER TASK {name} SUSPEND"))
            .await
            .unwrap();
        // A transaction cannot open inside a task block.
        assert_eq!(
            lakespace_code(
                &mut owner,
                &format!("CREATE OR REPLACE TASK {name} SCHEDULE = EVERY 1 DAY AS BEGIN BEGIN; SELECT 1; COMMIT; END")
            )
            .await,
            "LAKESPACE_SYNTAX_ERROR"
        );
        query(&mut owner, &format!("CREATE OR REPLACE TASK {name} SCHEDULE = EVERY 1 DAY AS BEGIN SELECT 1; SELECT CAST('bad value' AS INT); SELECT 3; END")).await.unwrap();
        let run = query(&mut operator, &format!("EXECUTE TASK {name}"))
            .await
            .unwrap();
        let failed = run[0].split('|').next_back().unwrap();
        assert_eq!(await_run(&pg, failed).await.0, "failed");
        let position: i32 = pg.query_one("SELECT failed_statement FROM lakespace_engine.engine_task_runs WHERE run_id=$1::text::uuid", &[&failed]).await.unwrap().get(0);
        assert_eq!(position, 1);

        // Restart with the creator's recorded role revoked. The operator can
        // still resume the task; the runner must reject its scheduled run.
        drop(child);
        let mut revoked = settings.clone();
        revoked["users"][0]["roles"] = serde_json::json!(["ops"]);
        revoked["users"][0]["default_role"] = serde_json::json!("ops");
        std::fs::write(&path, revoked.to_string()).unwrap();
        let (child, address) = start(&path);
        let channel = Channel::from_shared(format!("http://{address}"))
            .unwrap()
            .connect()
            .await
            .unwrap();
        let mut operator = FlightSqlServiceClient::new(channel);
        operator.handshake("operator", "operator-pw").await.unwrap();
        query(&mut operator, &format!("ALTER TASK {name} RESUME"))
            .await
            .unwrap();
        pg.execute("UPDATE lakespace_engine.engine_tasks SET next_run_at=clock_timestamp() WHERE task_id=(SELECT task_id FROM lakespace_engine.engine_task_runs WHERE run_id=$1::text::uuid)", &[&failed]).await.unwrap();
        let denied = tokio::time::timeout(std::time::Duration::from_secs(45), async {
            loop {
                let row = pg.query_opt("SELECT state, error_code FROM lakespace_engine.engine_task_runs WHERE task_id=(SELECT task_id FROM lakespace_engine.engine_task_runs WHERE run_id=$1::text::uuid) AND trigger='schedule' AND state NOT IN ('pending','running') AND created_at > (SELECT created_at FROM lakespace_engine.engine_task_runs WHERE run_id=$1::text::uuid)", &[&failed]).await.unwrap();
                if let Some(row) = row {
                    return (row.get::<_, String>(0), row.get::<_, Option<String>>(1));
                }
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            denied,
            ("failed".into(), Some("LAKESPACE_PERMISSION_DENIED".into()))
        );
        query(&mut operator, &format!("ALTER TASK {name} SUSPEND"))
            .await
            .unwrap();
        drop(child);

        std::fs::write(&path, settings.to_string()).unwrap();
        let (child, address) = start(&path);
        let channel = Channel::from_shared(format!("http://{address}"))
            .unwrap()
            .connect()
            .await
            .unwrap();
        let mut owner = FlightSqlServiceClient::new(channel);
        owner.handshake("owner", "owner-pw").await.unwrap();
        task_graph(&mut owner, &pg, &schema).await;
        stream_condition_and_overlap(&mut owner, &pg, &schema, &gate_source, &feed).await;
        query(&mut owner, &format!("DROP TASK {name}"))
            .await
            .unwrap();
        assert!(
            query(&mut owner, &format!("SHOW TASKS IN SCHEMA {schema}"))
                .await
                .unwrap()
                .is_empty()
        );
        drop(child);
        nested_snapshot_policies(&path, settings, &source, &dynamic).await;
        std::fs::remove_dir_all(dir).unwrap();
    }

    async fn visible(client: &mut FlightSqlServiceClient<Channel>, sql: &str, total: &str) {
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(30);
        loop {
            let rows = query(client, sql).await;
            if rows.as_ref().is_ok_and(|rows| rows == &[total]) {
                return;
            }
            if tokio::time::Instant::now() >= deadline {
                let target = sql.split_whitespace().last().unwrap();
                let stack = CatalogStack::load();
                let (db, connection) =
                    tokio_postgres::connect(&stack.engine_db_config(), tokio_postgres::NoTls)
                        .await
                        .unwrap();
                tokio::spawn(connection);
                let status="SELECT d.lifecycle,d.visible_snapshot,r.state,r.error_code,r.target_uuid IS NOT NULL,
                           w.state,jsonb_array_length(w.body->'attempts')
                    FROM lakespace_engine.engine_objects o JOIN lakespace_engine.engine_dynamic_tables d USING(object_id)
                    LEFT JOIN lakespace_engine.engine_dynamic_refreshes r USING(object_id)
                    LEFT JOIN lakespace_engine.write_intents w ON w.txn_id=r.write_txn_id
                    WHERE o.database_name||'.'||o.schema_name||'.'||o.object_name=$1 AND o.dropped_at IS NULL
                    ORDER BY r.created_at DESC LIMIT 1";
                let last = db.query_one(status, &[&target]).await.unwrap();
                let lifecycle = last.get::<_, &str>(0);
                let snapshot = last.get::<_, Option<i64>>(1);
                let run = last.get::<_, Option<&str>>(2);
                let error = last.get::<_, Option<&str>>(3);
                let prepared = last.get::<_, bool>(4);
                let writer = last.get::<_, Option<&str>>(5);
                let attempts = last.get::<_, Option<i32>>(6);
                panic!(
                    "expected {total}, read {rows:?}; table={lifecycle} snapshot={snapshot:?} run={run:?} error={error:?} prepared={prepared} writer={writer:?} attempts={attempts:?}"
                );
            }
            tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        }
    }

    /// NSQL-DT-001, NSQL-DT-004, NSQL-DT-006: lag, recorded strategy and manual control.
    async fn dynamic_lifecycle(
        owner: &mut FlightSqlServiceClient<Channel>,
        other: &mut FlightSqlServiceClient<Channel>,
        source: &str,
        target: &str,
    ) {
        query(owner, &format!("CREATE TABLE {source} (amount BIGINT)"))
            .await
            .unwrap();
        query(owner, &format!("INSERT INTO {source} VALUES (10),(20)"))
            .await
            .unwrap();
        assert_eq!(
            query(owner, &format!("SELECT SUM(amount) AS total FROM {source}"))
                .await
                .unwrap(),
            ["30"]
        );
        query(owner,&format!("CREATE DYNAMIC TABLE {target} TARGET_LAG = 20 SECONDS AS SELECT SUM(amount) AS total FROM {source}")).await.unwrap();
        let read = format!("SELECT total FROM {target}");
        visible(owner, &read, "30").await;
        let (owned, rows) = recorded(owner, &read).await;
        assert_eq!(rows, ["30"]);
        let (foreign, _) = recorded(other, "select 1").await;
        assert_eq!(
            lakespace_code(owner, &format!("{read} at (snapshot => 1)")).await,
            "LAKESPACE_FEATURE_UNSUPPORTED"
        );
        for id in [owned, foreign, uuid::Uuid::new_v4().to_string()] {
            for position in ["at", "before"] {
                let sql = format!("{read} {position} (query => '{id}')");
                assert_eq!(
                    lakespace_code(owner, &sql).await,
                    "LAKESPACE_FEATURE_UNSUPPORTED"
                );
                assert_eq!(
                    lakespace_code(other, &sql).await,
                    "LAKESPACE_PERMISSION_DENIED"
                );
            }
        }
        assert_eq!(query(other, &read).await, Err(Code::PermissionDenied));
        assert!(
            query(owner, &format!("INSERT INTO {target} VALUES (90)"))
                .await
                .is_err()
        );
        query(owner, &format!("ALTER DYNAMIC TABLE {target} SUSPEND"))
            .await
            .unwrap();
        query(owner, &format!("INSERT INTO {source} VALUES (12)"))
            .await
            .unwrap();
        assert_eq!(query(owner, &read).await.unwrap(), ["30"]);
        query(owner, &format!("ALTER DYNAMIC TABLE {target} REFRESH"))
            .await
            .unwrap();
        visible(owner, &read, "42").await;
        let status = query(owner, &format!("DESCRIBE DYNAMIC TABLE {target}"))
            .await
            .unwrap();
        for row in [
            "requested_mode|auto|auto|DEFAULT",
            "refresh_mode|full|NULL|SYSTEM",
        ] {
            assert!(status.contains(&row.to_owned()), "{status:?}");
        }
        query(owner, &format!("ALTER DYNAMIC TABLE {target} RESUME"))
            .await
            .unwrap();
        for total in ["43", "44"] {
            query(owner, &format!("INSERT INTO {source} VALUES (1)"))
                .await
                .unwrap();
            tokio::time::timeout(
                std::time::Duration::from_secs(20),
                visible(owner, &read, total),
            )
            .await
            .expect("scheduled refresh exceeded TARGET_LAG");
        }
        query(
            owner,
            &format!("INSERT INTO {source} VALUES (9223372036854775807)"),
        )
        .await
        .unwrap();
        query(owner, &format!("ALTER DYNAMIC TABLE {target} REFRESH"))
            .await
            .unwrap();
        visible(owner, &read, "9223372036854775851").await;
        // A drop right after a REFRESH waits for that refresh, if it is
        // running, instead of reporting a conflict (docs example sql/05 #8).
        query(owner, &format!("ALTER DYNAMIC TABLE {target} REFRESH"))
            .await
            .unwrap();
        query(owner, &format!("DROP DYNAMIC TABLE {target}"))
            .await
            .unwrap();
        assert!(query(owner, &read).await.is_err());
        query(owner, &format!("DROP TABLE {source}")).await.unwrap();
    }

    async fn nested_snapshot_policies(
        path: &std::path::Path,
        mut settings: serde_json::Value,
        source: &str,
        parent: &str,
    ) {
        let nested = format!("{parent}_nested");
        let read = format!("SELECT total FROM {nested}");
        let parent_read = format!("SELECT total FROM {parent}");
        let refresh = format!("ALTER DYNAMIC TABLE {nested} REFRESH");
        let grants = settings["roles"][0]["privileges"].as_array_mut().unwrap();
        grants
            .push(serde_json::json!({"kind":"dynamic_table","privilege":"ownership","on":nested}));
        grants.push(serde_json::json!({"kind":"dynamic_table","privilege":"select","on":nested}));
        settings["roles"][1]["privileges"]
            .as_array_mut()
            .unwrap()
            .push(serde_json::json!({"kind":"dynamic_table","privilege":"select","on":nested}));
        settings["roles"][1]["grants"] = serde_json::json!([{"table":source}]);

        async fn clients(
            path: &std::path::Path,
            settings: &serde_json::Value,
        ) -> (
            Gateway,
            FlightSqlServiceClient<Channel>,
            FlightSqlServiceClient<Channel>,
        ) {
            std::fs::write(path, settings.to_string()).unwrap();
            let (gateway, address) = start(path);
            let channel = Channel::from_shared(format!("http://{address}"))
                .unwrap()
                .connect()
                .await
                .unwrap();
            let mut owner = FlightSqlServiceClient::new(channel.clone());
            let mut reader = FlightSqlServiceClient::new(channel);
            owner.handshake("owner", "owner-pw").await.unwrap();
            reader.handshake("operator", "operator-pw").await.unwrap();
            (gateway, owner, reader)
        }
        let (gateway, mut owner, mut reader) = clients(path, &settings).await;
        query(
            &mut owner,
            &format!("CREATE TABLE {source} (amount BIGINT)"),
        )
        .await
        .unwrap();
        query(&mut owner, &format!("INSERT INTO {source} VALUES (5),(20)"))
            .await
            .unwrap();
        query(&mut owner,&format!("CREATE DYNAMIC TABLE {parent} TARGET_LAG = DOWNSTREAM AS SELECT SUM(amount) AS total FROM {source}")).await.unwrap();
        visible(&mut reader, &parent_read, "25").await;
        let create_nested = format!(
            "CREATE DYNAMIC TABLE {nested} (total, label) TARGET_LAG = DOWNSTREAM AS SELECT total, CAST(total AS VARCHAR) AS formatted FROM {parent}"
        );
        query(&mut owner, &create_nested).await.unwrap();
        visible(&mut reader, &read, "25").await;
        assert_eq!(
            query(&mut reader, &format!("SELECT label FROM {nested}"))
                .await
                .unwrap(),
            ["25"]
        );
        drop(gateway);

        let mut governed = settings.clone();
        let (schema, _) = source.rsplit_once('.').unwrap();
        let (database, _) = schema.split_once('.').unwrap();
        let mut script = String::new();
        for (role, user) in [("builder", "owner"), ("ops", "operator")] {
            script.push_str(&format!(
                "CREATE ROLE {role};
                 GRANT ROLE {role} TO USER {user};
                 GRANT USAGE ON DATABASE {database} TO ROLE {role};
                 GRANT USAGE ON SCHEMA {schema} TO ROLE {role};
                 GRANT SELECT ON TABLE {source} TO ROLE {role};
                 GRANT SELECT ON DYNAMIC TABLE {parent} TO ROLE {role};
                 GRANT SELECT ON DYNAMIC TABLE {nested} TO ROLE {role};"
            ));
        }
        script.push_str(&format!(
            "CREATE ROW ACCESS POLICY {schema}.report_rows ON (v DECIMAL(38,0))
                 AS CASE WHEN CURRENT_ROLE() IN (builder) THEN v < 25 ELSE TRUE END;
             ALTER TABLE {nested} ADD ROW ACCESS POLICY {schema}.report_rows ON (total);
             CREATE MASKING POLICY {schema}.report_mask ON (v DECIMAL(38,0))
                 AS CASE WHEN CURRENT_ROLE() IN (ops) THEN NULL ELSE v END;
             ALTER TABLE {nested} ALTER COLUMN total SET MASKING POLICY {schema}.report_mask;"
        ));
        let script_path = path.with_extension("sql");
        std::fs::write(&script_path, script).unwrap();
        governed["governance"] = serde_json::json!(script_path);
        governed["roles"] = serde_json::json!([]);
        for user in governed["users"].as_array_mut().unwrap() {
            user["roles"] = serde_json::json!([]);
        }
        let (gateway, mut owner, mut reader) = clients(path, &governed).await;
        assert_eq!(query(&mut owner, &parent_read).await.unwrap(), ["25"]);
        assert!(query(&mut owner, &read).await.unwrap().is_empty());
        assert_eq!(query(&mut reader, &read).await.unwrap(), ["NULL"]);
        drop(gateway);

        let mut revoked = settings.clone();
        revoked["roles"][1]["grants"] = serde_json::json!([]);
        let (gateway, _owner, mut reader) = clients(path, &revoked).await;
        assert_eq!(query(&mut reader, &read).await, Err(Code::PermissionDenied));
        drop(gateway);

        // Both roles now see the same source policy, but the old aggregate was
        // built while both could see every row.
        for role in [0, 1] {
            settings["roles"][role]["grants"][0]["row_filter"] = serde_json::json!("amount > 10");
        }
        let (gateway, mut owner, mut reader) = clients(path, &settings).await;
        assert_eq!(
            query(&mut reader, &parent_read).await,
            Err(Code::PermissionDenied)
        );
        assert_eq!(query(&mut reader, &read).await, Err(Code::PermissionDenied));
        query(&mut owner, &refresh).await.unwrap();
        visible(&mut reader, &read, "20").await;
        query(&mut owner, &format!("DROP DYNAMIC TABLE {nested}"))
            .await
            .unwrap();
        query(&mut owner, &format!("DROP DYNAMIC TABLE {parent}"))
            .await
            .unwrap();
        query(&mut owner, &format!("DROP TABLE {source}"))
            .await
            .unwrap();
        drop(gateway);
    }

    /// NSQL-DT-003 and NSQL-DT-005: strict incremental eligibility and full-result parity.
    async fn incremental_lifecycle(
        owner: &mut FlightSqlServiceClient<Channel>,
        pg: &tokio_postgres::Client,
        stack: &CatalogStack,
        source: &str,
        target: &str,
    ) {
        use arrow::array::AsArray;
        use arrow::datatypes::Int64Type;
        use lakespace_iceberg_write::actions::{RowPredicate, delete_cow, delete_mor};

        let writer = Coordinator {
            port: Arc::new(
                RestCommitPort::connect(&stack.catalog_config(WRITER))
                    .await
                    .unwrap(),
            ),
            store: IntentStore::postgres(&stack.engine_db_config())
                .await
                .unwrap(),
            profiles: StorageProfiles::new()
                .with_profile(LAKE_WRITE, stack.vended_profile(WRITER, None)),
            profile: LAKE_WRITE.into(),
        };
        let (_, physical_source) = source.split_once('.').unwrap();
        query(owner, &format!("CREATE TABLE {source} (amount BIGINT)"))
            .await
            .unwrap();
        query(owner, &format!("INSERT INTO {source} VALUES (2),(12)"))
            .await
            .unwrap();
        let invalid = format!(
            "CREATE DYNAMIC TABLE {target} TARGET_LAG = DOWNSTREAM REFRESH_MODE = INCREMENTAL AS SELECT SUM(amount) AS value FROM {source}"
        );
        assert_eq!(
            lakespace_code(owner, &invalid).await,
            "LAKESPACE_FEATURE_UNSUPPORTED"
        );
        let query_body = format!("SELECT amount * 2 AS value FROM {source} WHERE amount > 10");
        let make = |mode: &str| {
            format!(
                "CREATE DYNAMIC TABLE {target} TARGET_LAG = DOWNSTREAM REFRESH_MODE = {mode} AS {query_body}"
            )
        };
        let refresh = format!("ALTER DYNAMIC TABLE {target} REFRESH");
        let read = format!("SELECT value FROM {target} ORDER BY value");
        let receipt="SELECT r.run_id::text,r.state,r.refresh_mode,r.published_snapshot,r.source_snapshots,r.error_code,d.visible_snapshot
            FROM lakespace_engine.engine_dynamic_refreshes r JOIN lakespace_engine.engine_objects o ON r.object_id=o.object_id
            JOIN lakespace_engine.engine_dynamic_tables d ON d.object_id=o.object_id
            WHERE o.database_name||'.'||o.schema_name||'.'||o.object_name=$1 AND o.dropped_at IS NULL
            ORDER BY r.created_at DESC,r.run_id DESC LIMIT 1";

        async fn finished(
            pg: &tokio_postgres::Client,
            receipt: &str,
            target: &str,
            previous: &str,
        ) -> tokio_postgres::Row {
            tokio::time::timeout(std::time::Duration::from_secs(40), async {
                loop {
                    if let Some(row) = pg.query_opt(receipt, &[&target]).await.unwrap()
                        && row.get::<_, &str>(0) != previous
                        && matches!(row.get::<_, &str>(1), "failed" | "succeeded")
                    {
                        break row;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
                }
            })
            .await
            .expect("refresh occurrence did not finish")
        }

        for mode in ["INCREMENTAL", "AUTO"] {
            query(owner, &make(mode)).await.unwrap();
            let first = finished(pg, receipt, target, "").await;
            assert_eq!(
                (first.get::<_, &str>(1), first.get::<_, &str>(2)),
                ("succeeded", "full")
            );
            query(owner, &format!("INSERT INTO {source} VALUES (2),(11),(11)"))
                .await
                .unwrap();
            query(owner, &refresh).await.unwrap();
            let delta = finished(pg, receipt, target, first.get(0)).await;
            assert_eq!(
                (delta.get::<_, &str>(1), delta.get::<_, &str>(2)),
                ("succeeded", "incremental")
            );
            let stamps: serde_json::Value = delta.get(4);
            let id = stamps.as_object().unwrap().values().next().unwrap()["snapshot_id"]
                .as_i64()
                .unwrap();
            let reference = format!(
                "SELECT amount * 2 AS value FROM {source} AT (SNAPSHOT => {id}) WHERE amount > 10 ORDER BY value"
            );
            let expected = query(owner, &reference).await.unwrap();
            assert_eq!(expected, ["22", "22", "24"]);
            assert_eq!(query(owner, &read).await.unwrap(), expected);
            let elevens: RowPredicate = Arc::new(|batch| {
                let amounts = batch
                    .column_by_name("amount")
                    .unwrap()
                    .as_primitive::<Int64Type>();
                Ok(amounts
                    .iter()
                    .map(|amount| amount.map(|n| n == 11))
                    .collect())
            });
            if mode == "INCREMENTAL" {
                delete_cow(&writer, physical_source, elevens).await.unwrap();
            } else {
                delete_mor(&writer, physical_source, elevens).await.unwrap();
            }
            assert_eq!(
                query(owner, &format!("{query_body} ORDER BY value"))
                    .await
                    .unwrap(),
                ["24"]
            );
            query(owner, &refresh).await.unwrap();
            let changed = finished(pg, receipt, target, delta.get(0)).await;
            if mode == "INCREMENTAL" {
                assert_eq!(changed.get::<_, &str>(1), "failed");
                assert_eq!(changed.get::<_, &str>(5), "LAKESPACE_FEATURE_UNSUPPORTED");
                assert_eq!(changed.get::<_, Option<i64>>(3), None);
                assert_eq!(changed.get::<_, i64>(6), delta.get::<_, i64>(3));
                assert_eq!(query(owner, &read).await.unwrap(), expected);
            } else {
                assert_eq!(
                    (changed.get::<_, &str>(1), changed.get::<_, &str>(2)),
                    ("succeeded", "full")
                );
                assert_eq!(
                    query(owner, &read).await.unwrap(),
                    query(owner, &format!("{query_body} ORDER BY value"))
                        .await
                        .unwrap()
                );
            }
            query(owner, &format!("DROP DYNAMIC TABLE {target}"))
                .await
                .unwrap();
        }
        query(owner, &format!("DROP TABLE {source}")).await.unwrap();
    }

    async fn task_graph(
        owner: &mut FlightSqlServiceClient<Channel>,
        pg: &tokio_postgres::Client,
        schema: &str,
    ) {
        let root = format!("{schema}.nightly");
        let left = format!("{schema}.left_step");
        let right = format!("{schema}.right_step");
        let joined = format!("{schema}.joined");
        let finish = format!("{schema}.finish");
        let other = format!("{schema}.second_root");
        for sql in [
            format!("CREATE OR REPLACE TASK {root} SCHEDULE = EVERY 1 DAY AS SELECT 1"),
            format!("CREATE TASK {left} AFTER {root} AS SELECT 1"),
            format!("CREATE TASK {right} AFTER {root} AS SELECT 1"),
            format!("CREATE TASK {joined} AFTER {left} AS SELECT 1"),
            format!("ALTER TASK {joined} ADD AFTER {right}"),
            format!("ALTER TASK {joined} REMOVE AFTER {left}"),
            format!("ALTER TASK {joined} ADD AFTER {left}"),
            format!("CREATE TASK {finish} FINALIZER_OF = {root} AS SELECT 1"),
            format!("CREATE TASK {other} SCHEDULE = EVERY 1 DAY AS SELECT 1"),
        ] {
            query(owner, &sql).await.unwrap();
        }
        for sql in [
            format!("ALTER TASK {left} ADD AFTER {joined}"),
            format!("ALTER TASK {joined} ADD AFTER {other}"),
            format!("EXECUTE TASK {left}"),
            format!("DROP TASK {root}"),
        ] {
            assert_eq!(
                lakespace_code(owner, &sql).await,
                "LAKESPACE_INVALID_PROPERTY"
            );
        }
        for fail in [false, true] {
            if fail {
                query(
                    owner,
                    &format!(
                        "CREATE OR REPLACE TASK {left} AFTER {root} AS SELECT CAST('fail' AS INT)"
                    ),
                )
                .await
                .unwrap();
            }
            let rows = query(owner, &format!("EXECUTE TASK {root}")).await.unwrap();
            let id = rows[0].split('|').next_back().unwrap();
            let states = tokio::time::timeout(std::time::Duration::from_secs(45),async {
                loop {
                    let rows = pg.query("SELECT o.object_name,r.state FROM lakespace_engine.engine_task_runs r JOIN lakespace_engine.engine_objects o ON o.object_id=r.task_id WHERE graph_run_id=$1::text::uuid ORDER BY o.object_name",&[&id]).await.unwrap();
                    let states: Vec<(String,String)> = rows.iter().map(|r|(r.get(0),r.get(1))).collect();
                    if states.len()==5 && states.iter().all(|(_,s)|s!="running" && s!="pending"){break states;}
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                }
            }).await.expect("graph did not settle");
            let expected = if fail {
                ["skipped", "skipped", "failed", "succeeded", "succeeded"]
            } else {
                ["succeeded"; 5]
            };
            assert_eq!(
                states.iter().map(|(_, s)| s.as_str()).collect::<Vec<_>>(),
                expected
            );
            if !fail {
                let valid:bool=pg.query_one("SELECT bool_and(p.finished_at <= r.started_at) FROM lakespace_engine.engine_task_runs r JOIN lakespace_engine.engine_task_runs p ON p.graph_run_id=r.graph_run_id AND p.task_id=ANY(r.required_tasks) WHERE r.graph_run_id=$1::text::uuid",&[&id]).await.unwrap().get(0);
                assert!(valid);
            }
        }
        for name in [finish, joined, left, right, other] {
            query(owner, &format!("DROP TASK {name}")).await.unwrap();
        }
    }

    /// The state and reason of a finished task run.
    async fn finished_run(pg: &tokio_postgres::Client, id: &str) -> (String, Option<String>) {
        await_run(pg, id).await;
        let row = pg
            .query_one(
                "SELECT state, reason FROM lakespace_engine.engine_task_runs WHERE run_id=$1::text::uuid",
                &[&id],
            )
            .await
            .unwrap();
        (row.get(0), row.get(1))
    }

    /// NSQL-TASK-003: `WHEN STREAM s HAS DATA` skips a run while the stream
    /// has no events and runs once it has. NSQL-TASK-007: with
    /// `OVERLAP = SKIP`, a run admitted while another is open is skipped.
    async fn stream_condition_and_overlap(
        owner: &mut FlightSqlServiceClient<Channel>,
        pg: &tokio_postgres::Client,
        schema: &str,
        source: &str,
        feed: &str,
    ) {
        let gated = format!("{schema}.gated");
        let run_of = |rows: Vec<String>| rows[0].split('|').next_back().unwrap().to_owned();
        query(owner, &format!("CREATE TABLE {source} (amount BIGINT)"))
            .await
            .unwrap();
        query(owner, &format!("CREATE STREAM {feed} ON TABLE {source}"))
            .await
            .unwrap();
        query(
            owner,
            &format!(
                "CREATE TASK {gated} WHEN STREAM {feed} HAS DATA SCHEDULE = EVERY 1 DAY \
                 AS SELECT 1"
            ),
        )
        .await
        .unwrap();
        let empty = run_of(
            query(owner, &format!("EXECUTE TASK {gated}"))
                .await
                .unwrap(),
        );
        assert_eq!(
            finished_run(pg, &empty).await,
            ("skipped".into(), Some("EMPTY_STREAM".into()))
        );
        query(owner, &format!("INSERT INTO {source} VALUES (1)"))
            .await
            .unwrap();
        let fed = run_of(
            query(owner, &format!("EXECUTE TASK {gated}"))
                .await
                .unwrap(),
        );
        assert_eq!(finished_run(pg, &fed).await.0, "succeeded");

        // Two occurrences admitted back to back: the second finds the first
        // open and is skipped. The runner claims at most once a second, so
        // the first is still open unless it already finished, which is
        // checked and retried rather than assumed.
        let overlapped = format!("{schema}.overlapped");
        query(
            owner,
            &format!(
                "CREATE TASK {overlapped} SCHEDULE = EVERY 1 DAY OVERLAP = SKIP \
                 AS BEGIN SELECT 1; SELECT 2; SELECT 3; END"
            ),
        )
        .await
        .unwrap();
        let mut observed = false;
        for _ in 0..5 {
            let first = run_of(
                query(owner, &format!("EXECUTE TASK {overlapped}"))
                    .await
                    .unwrap(),
            );
            let second = run_of(
                query(owner, &format!("EXECUTE TASK {overlapped}"))
                    .await
                    .unwrap(),
            );
            assert_eq!(finished_run(pg, &first).await.0, "succeeded");
            let outcome = finished_run(pg, &second).await;
            if outcome == ("skipped".into(), Some("overlap".into())) {
                observed = true;
                break;
            }
            // Not skipped only when the first had finished before the second
            // was admitted.
            let apart: bool = pg
                .query_one(
                    "SELECT a.finished_at <= b.scheduled_at FROM lakespace_engine.engine_task_runs a, \
                     lakespace_engine.engine_task_runs b WHERE a.run_id=$1::text::uuid AND b.run_id=$2::text::uuid",
                    &[&first, &second],
                )
                .await
                .unwrap()
                .get(0);
            assert!(apart, "{outcome:?}");
            assert_eq!(outcome.0, "succeeded");
        }
        assert!(observed, "no overlapping occurrence in five attempts");
        for task in [gated, overlapped] {
            query(owner, &format!("DROP TASK {task}")).await.unwrap();
        }
        query(owner, &format!("DROP STREAM {feed}")).await.unwrap();
        query(owner, &format!("DROP TABLE {source}")).await.unwrap();
    }

    /// An `INSERT` that reads a stream consumes the range it read
    /// (NSQL-STRM-002, NOVA-CDC-001): `SELECT` never moves the offset, a
    /// committed `INSERT` moves it once to the snapshot it read up to, a
    /// failed one leaves it, a filtered one consumes the whole range, and two
    /// statements racing on one stream copy each event once.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore = "needs the catalog stack (engine/catalog-stack)"]
    async fn a_consuming_insert_moves_the_stream_offset_once() {
        let stack = CatalogStack::load();
        let writer = catalog::connect(&stack.catalog_config(WRITER))
            .await
            .unwrap();
        let c = Coordinator {
            port: Arc::new(
                RestCommitPort::connect(&stack.catalog_config(WRITER))
                    .await
                    .unwrap(),
            ),
            store: IntentStore::postgres(&stack.engine_db_config())
                .await
                .unwrap(),
            profiles: StorageProfiles::new()
                .with_profile(LAKE_WRITE, stack.vended_profile(WRITER, None)),
            profile: LAKE_WRITE.into(),
        };
        let ns = ::iceberg::NamespaceIdent::new(WRITE_NS.into());
        if !writer.namespace_exists(&ns).await.unwrap() {
            writer
                .create_namespace(&ns, Default::default())
                .await
                .unwrap();
        }
        let base = format!("consume_{}", uuid::Uuid::now_v7().simple());
        let (src_name, dst_name, feed_name) = (
            format!("{base}_src"),
            format!("{base}_dst"),
            format!("{base}_feed"),
        );
        let src_ident = fresh_table(&writer, &src_name, FormatVersion::V3).await;
        let dst_ident = fresh_table(&writer, &dst_name, FormatVersion::V3).await;
        let table = format!("{WRITE_NS}.{src_name}");
        let (src, dst, feed) = (
            format!("lake.{WRITE_NS}.{src_name}"),
            format!("lake.{WRITE_NS}.{dst_name}"),
            format!("lake.{WRITE_NS}.{feed_name}"),
        );
        let task = format!("lake.{WRITE_NS}.{base}_task");

        let dir = dir();
        let read = stack.catalog_config(PLANNER);
        let write = stack.catalog_config(WRITER);
        let upkeep = stack.catalog_config(MAINTENANCE);
        let text = serde_json::json!({
            "listen": "127.0.0.1:0",
            "coordinator": {"db":stack.engine_db_config(),"name":uuid::Uuid::now_v7().simple().to_string()},
            "databases": [{"name": "lake", "iceberg": {
                "uri": read.uri, "warehouse": read.warehouse,
                "credential": read.credential, "scope": read.scope,
                "lake_root": stack.lake_root(),
                "storage": {"s3.region": "us-east-1", "s3.path-style-access": "true"},
                "ddl_credential": write.credential,
                "maintenance_credential": upkeep.credential,
                "engine_db": stack.engine_db_config()}}],
            "users": [
                {"name": "alice", "salt": "0a0b", "password_sha256": password_hash("0a0b", "alice-pw"),
                 "default_role": "analyst", "roles": ["analyst"]},
                {"name": "cy", "salt": "0e0f", "password_sha256": password_hash("0e0f", "cy-pw"),
                 "default_role": "builder", "roles": ["builder"]}
            ],
            "roles": [
                {"name": "analyst",
                 "grants": [{"table": src, "row_filter": "region = 'north'", "masks": {"qty": "NULL"}},
                            {"table": feed}, {"table": dst}],
                 "privileges": [{"privilege": "insert", "on": dst}]},
                {"name": "builder", "grants": [{"table": src}, {"table": dst}, {"table": feed}],
                 "privileges": [{"privilege": "create", "on": format!("lake.{WRITE_NS}")},
                                {"privilege": "ownership", "on": src},
                                {"privilege": "ownership", "on": feed},
                                {"privilege": "create task","on":format!("lake.{WRITE_NS}")},
                                {"kind":"task","privilege":"ownership","on":task},
                                {"privilege": "insert", "on": dst},
                                {"privilege": "delete", "on": dst}]}
            ]
        });
        let path = dir.join("gateway.json");
        std::fs::write(&path, text.to_string()).unwrap();
        let (mut child, address) = start(&path);
        let channel = Channel::from_shared(format!("http://{address}"))
            .unwrap()
            .connect()
            .await
            .unwrap();
        let mut cy = FlightSqlServiceClient::new(channel.clone());
        cy.handshake("cy", "cy-pw").await.unwrap();
        let mut cy2 = FlightSqlServiceClient::new(channel.clone());
        cy2.handshake("cy", "cy-pw").await.unwrap();
        let mut alice = FlightSqlServiceClient::new(channel.clone());
        alice.handshake("alice", "alice-pw").await.unwrap();
        let objects = ObjectCatalog::connect(&stack.engine_db_config())
            .await
            .unwrap();
        let offset = || async {
            let o = objects
                .get(&ObjectName::new("lake", WRITE_NS, &feed_name))
                .await
                .unwrap()
                .unwrap();
            objects
                .stream(&o.id)
                .await
                .unwrap()
                .unwrap()
                .offset_snapshot_id
        };
        let head = |ident: ::iceberg::TableIdent| {
            let writer = &writer;
            async move {
                writer
                    .load_table(&ident)
                    .await
                    .unwrap()
                    .metadata()
                    .current_snapshot_id()
            }
        };
        let dst_snapshots = || async {
            writer
                .load_table(&dst_ident)
                .await
                .unwrap()
                .metadata()
                .snapshots()
                .count()
        };
        let events = format!("select id from {feed} order by id");
        let consume = format!("insert into {dst} select id, region, qty from {feed}");

        query(&mut cy, &format!("create stream {feed} on table {src}"))
            .await
            .unwrap();
        append(&c, &table, 0..4).await;

        // CDC-001: reading twice moves nothing.
        let four: Vec<String> = (0..4).map(|i| i.to_string()).collect();
        assert_eq!(query(&mut cy, &events).await, Ok(four.clone()));
        assert_eq!(query(&mut cy, &events).await, Ok(four));
        let start_at = offset().await;

        // A committed consuming INSERT moves the offset to the snapshot it
        // read up to, once; its snapshot names the batch.
        assert_eq!(query(&mut cy, &consume).await, Ok(vec!["4".into()]));
        assert_ne!(offset().await, start_at);
        assert_eq!(offset().await, head(src_ident.clone()).await);
        assert_eq!(query(&mut cy, &events).await, Ok(vec![]));
        let t = writer.load_table(&dst_ident).await.unwrap();
        let summary = t.metadata().current_snapshot().unwrap().summary().clone();
        assert!(
            summary
                .additional_properties
                .contains_key(lakespace_gateway::consume::MARKER),
            "{summary:?}"
        );

        // A failed one moves nothing and writes nothing.
        append(&c, &table, 4..8).await;
        let moved_to = offset().await;
        let bad = format!(
            "insert into {dst} select case when id = 5 then null else id end, region, qty from {feed}"
        );
        assert_eq!(
            lakespace_code(&mut cy, &bad).await,
            "LAKESPACE_CONSTRAINT_VIOLATION"
        );
        let overwrite = format!("insert overwrite into {dst} select id, region, qty from {feed}");
        assert_eq!(
            lakespace_code(&mut cy, &overwrite).await,
            "LAKESPACE_FEATURE_UNSUPPORTED"
        );
        assert_eq!(offset().await, moved_to);
        assert_eq!(dst_snapshots().await, 1);
        assert_eq!(query(&mut cy, &events).await.unwrap().len(), 4);

        // Under the source's policy alice copies the north row (4), masked;
        // the whole range is consumed.
        assert_eq!(query(&mut alice, &consume).await, Ok(vec!["1".into()]));
        assert_eq!(
            query(&mut cy, &format!("select id, qty from {dst} where id >= 4")).await,
            Ok(vec!["4|NULL".into()])
        );
        assert_eq!(query(&mut cy, &events).await, Ok(vec![]));
        // A range with nothing alice may see is consumed without a commit.
        append(&c, &table, 9..10).await;
        assert_eq!(query(&mut alice, &consume).await, Ok(vec!["0".into()]));
        assert_eq!(offset().await, head(src_ident.clone()).await);
        assert_eq!(dst_snapshots().await, 2);
        assert_eq!(query(&mut cy, &events).await, Ok(vec![]));

        // Two statements race on one stream: each event is copied once. A
        // loser is refused and, run again, consumes what is left (nothing).
        append(&c, &table, 10..20).await;
        let (a, b) = tokio::join!(query(&mut cy, &consume), query(&mut cy2, &consume));
        let copied: i64 = [&a, &b]
            .iter()
            .filter_map(|r| r.as_ref().ok())
            .map(|rows| rows[0].parse::<i64>().unwrap())
            .sum();
        for r in [&a, &b] {
            if r.is_err() {
                assert_eq!(query(&mut cy, &consume).await, Ok(vec!["0".into()]));
            }
        }
        let total = query(
            &mut cy,
            &format!("select count(*) from {dst} where id >= 10"),
        )
        .await
        .unwrap();
        assert_eq!(total, vec!["10".to_owned()]);
        assert!(copied == 10 || copied == 0, "{a:?} {b:?}");
        assert_eq!(query(&mut cy, &events).await, Ok(vec![]));

        let pg = engine_db().await;
        query(&mut cy,&format!("CREATE TASK {task} WHEN STREAM {feed} HAS DATA SCHEDULE = EVERY 1 MINUTE AS {consume}")).await.unwrap();
        let submit = format!("EXECUTE TASK {task}");
        let empty = query(&mut cy, &submit).await.unwrap();
        let id = empty[0].split('|').next_back().unwrap();
        assert_eq!(await_run(&pg, id).await, ("skipped".into(), None));
        let before = offset().await;
        append(&c, &table, 20..22).await;
        assert_eq!(before, offset().await);
        let nonempty = query(&mut cy, &submit).await.unwrap();
        let id = nonempty[0].split('|').next_back().unwrap();
        assert_eq!(await_run(&pg, id).await, ("succeeded".into(), None));
        assert_eq!(offset().await, head(src_ident.clone()).await);
        assert_eq!(
            query(
                &mut cy,
                &format!("SELECT id FROM {dst} WHERE id >= 20 ORDER BY id")
            )
            .await
            .unwrap(),
            ["20", "21"]
        );
        query(&mut cy, &format!("DROP TASK {task}")).await.unwrap();

        query(&mut cy, &format!("drop stream {feed}"))
            .await
            .unwrap();
        child.kill().ok();
        child.wait().ok();
        let logs = child.take_stderr();
        for (key, value) in stack.secrets() {
            assert!(!logs.contains(&value), "the gateway's output carries {key}");
        }
        std::fs::remove_dir_all(&dir).ok();
    }
}

/// One HTTP/1.1 GET on loopback; returns the status line and the body.
fn http_get(address: &str, path: &str) -> (String, String) {
    use std::io::{Read, Write};
    let mut socket = std::net::TcpStream::connect(address).unwrap();
    write!(socket, "GET {path} HTTP/1.1\r\nhost: {address}\r\n\r\n").unwrap();
    let mut response = String::new();
    socket.read_to_string(&mut response).unwrap();
    let (head, body) = response.split_once("\r\n\r\n").unwrap();
    (head.lines().next().unwrap().to_owned(), body.to_owned())
}

/// NSQL-GOV-009: refusals are audited and redacted. A refused sign-in and
/// a statement the active role may not run each produce an audit record
/// (`sign_in` `refused`; `statement` `error` with the principal, role and
/// `LAKESPACE_PERMISSION_DENIED`), and no record carries a password, a token
/// or a value the statement wrote: the statement only by its literal-free
/// text.
#[test]
fn serves_metrics_on_loopback_and_audits_as_json() {
    let dir = dir();
    let path = config(&dir, "127.0.0.1:0", "dept = 'eng'");
    let mut text: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    text["metrics_listen"] = "127.0.0.1:0".into();
    // Bob's statements run in a pool of their own.
    text["pools"] = serde_json::json!([
        {"name": "default", "max_concurrent": 4, "memory_bytes": 67108864},
        {"name": "small", "max_concurrent": 1, "memory_bytes": 16777216}
    ]);
    let users = text["users"].as_array_mut().unwrap();
    let bob = users.iter_mut().find(|u| u["name"] == "bob").unwrap();
    bob["pool"] = "small".into();
    std::fs::write(&path, text.to_string()).unwrap();
    let (mut child, address, before) = start_lines(&path);
    let metrics = before
        .iter()
        .find_map(|l| l.strip_prefix("lakespace-gateway metrics on http://"))
        .and_then(|l| l.strip_suffix("/metrics"))
        .unwrap_or_else(|| panic!("no metrics address in {before:?}"))
        .to_owned();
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
        query(&mut alice, "select name from emp").await.unwrap();
        query(&mut alice, "select name from emp").await.unwrap();
        assert!(query(&mut alice, "select nope from emp").await.is_err());
        // A result cancelled before it is read.
        let info = alice
            .execute("select name from emp".into(), None)
            .await
            .unwrap();
        let cancel = CancelFlightInfoRequest { info: Some(info) };
        let results: Vec<_> = alice
            .do_action(Action::new("CancelFlightInfo", cancel.encode_to_vec()))
            .await
            .unwrap()
            .try_collect()
            .await
            .unwrap();
        let result = CancelFlightInfoResult::decode(results[0].body.clone()).unwrap();
        assert_eq!(result.status, CancelStatus::Cancelled as i32);
        let mut bob = FlightSqlServiceClient::new(channel.clone());
        bob.handshake("bob", "bob-pw").await.unwrap();
        assert_eq!(
            query(
                &mut bob,
                "select count(*) from emp where name = 'bob-secret'"
            )
            .await,
            Err(Code::PermissionDenied)
        );
        let mut eve = FlightSqlServiceClient::new(channel);
        assert!(eve.handshake("alice", "wrong").await.is_err());
    });

    let (status, body) = http_get(&metrics, "/metrics");
    assert_eq!(status, "HTTP/1.1 200 OK");
    for line in [
        "lakespace_gateway_statements_total{role=\"analyst\",outcome=\"ok\"} 3",
        "lakespace_gateway_statements_total{role=\"analyst\",outcome=\"error\"} 1",
        "lakespace_gateway_statements_total{role=\"reader\",outcome=\"error\"} 1",
        "lakespace_gateway_statement_errors_total{role=\"reader\",code=\"LAKESPACE_PERMISSION_DENIED\"} 1",
        "lakespace_gateway_statement_seconds_count{role=\"analyst\"} 4",
        "lakespace_gateway_statement_seconds_bucket{role=\"analyst\",le=\"+Inf\"} 4",
        "lakespace_gateway_statements_cancelled_total{reason=\"client\"} 1",
        "lakespace_gateway_sign_ins_total{method=\"basic\",outcome=\"ok\"} 2",
        "lakespace_gateway_sign_ins_total{method=\"basic\",outcome=\"refused\"} 1",
        "lakespace_gateway_sessions_active 2",
        "lakespace_gateway_pool_running{pool=\"default\"} 0",
        "lakespace_gateway_pool_running{pool=\"small\"} 0",
        "lakespace_gateway_pool_rejected_total{pool=\"small\",reason=\"queue_full\"} 0",
        "lakespace_gateway_pool_timeouts_total{pool=\"default\"} 0",
    ] {
        assert!(body.lines().any(|l| l == line), "{line} not in:\n{body}");
    }
    assert!(
        !body.contains("alice") && !body.contains("select"),
        "{body}"
    );
    assert_eq!(http_get(&metrics, "/").0, "HTTP/1.1 404 Not Found");

    drop(rt);
    child.kill().unwrap();
    child.wait().unwrap();
    let stderr = child.take_stderr();
    let records: Vec<serde_json::Value> = stderr
        .lines()
        .filter_map(|l| l.strip_prefix("lakespace-gateway audit: "))
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    let of = |event: &str, outcome: &str| {
        records
            .iter()
            .filter(|r| r["event"] == event && r["outcome"] == outcome)
            .count()
    };
    assert_eq!((of("sign_in", "ok"), of("sign_in", "refused")), (2, 1));
    assert_eq!((of("statement", "ok"), of("statement", "error")), (3, 2));
    let cancelled = records
        .iter()
        .find(|r| r["event"] == "statement" && r["outcome"] == "cancelled")
        .unwrap();
    assert_eq!(cancelled["principal"], "alice");
    assert_eq!(cancelled["reason"], "client");
    assert_eq!(cancelled["pool"], "default");
    assert_eq!(cancelled["query_id"].as_str().unwrap().len(), 36);
    assert_eq!(of("statement", "cancelled"), 1);
    let denied = records
        .iter()
        .find(|r| r["event"] == "statement" && r["principal"] == "bob")
        .unwrap();
    assert_eq!(denied["role"], "reader");
    assert_eq!(denied["pool"], "small");
    assert_eq!(denied["code"], "LAKESPACE_PERMISSION_DENIED");
    let alices = records
        .iter()
        .find(|r| r["event"] == "statement" && r["principal"] == "alice")
        .unwrap();
    assert_eq!(alices["pool"], "default");
    assert_eq!(denied["session"].as_str().unwrap().len(), 32);
    assert!(denied["ts_ms"].as_u64().unwrap() > 0);
    assert!(denied["duration_ms"].is_u64());
    // Never a password or a token; a statement only by its literal-free text.
    assert!(!stderr.contains("alice-pw") && !stderr.contains("wrong"));
    assert!(!stderr.contains("Bearer"));
    assert_eq!(alices["statement_text"], "select name from emp");
    assert_eq!(
        denied["statement_text"],
        "select count(*) from emp where name = ?"
    );
    assert!(
        !stderr.contains("bob-secret"),
        "a refused statement's values"
    );
    for record in records.iter().filter(|r| r["event"] == "statement") {
        if let Some(text) = record["statement_text"].as_str() {
            assert!(!text.contains('\'') && !text.contains("pw"), "{text}");
        }
    }
    std::fs::remove_dir_all(&dir).ok();
}

/// A gateway with a metrics listener and `drain_secs`; returns it, its
/// Flight address and its metrics address.
fn start_draining(dir: &Path, drain_secs: u64) -> (Gateway, String, String) {
    let path = config(dir, "127.0.0.1:0", "dept = 'eng'");
    let mut text: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    text["metrics_listen"] = "127.0.0.1:0".into();
    text["drain_secs"] = drain_secs.into();
    std::fs::write(&path, text.to_string()).unwrap();
    let (child, address, before) = start_lines(&path);
    let metrics = before
        .iter()
        .find_map(|l| l.strip_prefix("lakespace-gateway metrics on http://"))
        .and_then(|l| l.strip_suffix("/metrics"))
        .unwrap_or_else(|| panic!("no metrics address in {before:?}"))
        .to_owned();
    (child, address, metrics)
}

fn terminate(child: &Child) {
    let pid = child.id().to_string();
    assert!(
        Command::new("kill")
            .args(["-TERM", &pid])
            .status()
            .unwrap()
            .success()
    );
}

/// The audit records a stopped gateway printed.
fn audit(child: &mut Gateway) -> Vec<serde_json::Value> {
    let stderr = child.take_stderr();
    stderr
        .lines()
        .filter_map(|l| l.strip_prefix("lakespace-gateway audit: "))
        .map(|l| serde_json::from_str(l).unwrap())
        .collect()
}

/// SIGTERM drains: the gateway turns not ready and takes no new statement,
/// while a result already admitted can still be read; once nothing runs it
/// stops without waiting out `drain_secs`.
#[test]
fn sigterm_drains_what_runs_and_admits_nothing_new() {
    let dir = dir();
    let (mut child, address, metrics) = start_draining(&dir, 30);
    assert_eq!(
        http_get(&metrics, "/ready"),
        ("HTTP/1.1 200 OK".into(), "ready\n".into())
    );
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let stopping = rt.block_on(async {
        let channel = Channel::from_shared(format!("http://{address}"))
            .unwrap()
            .connect()
            .await
            .unwrap();
        let mut alice = FlightSqlServiceClient::new(channel.clone());
        alice.handshake("alice", "alice-pw").await.unwrap();
        let kept = alice
            .execute("select name from emp order by name".into(), None)
            .await
            .unwrap();

        terminate(&child);
        let mut ready = http_get(&metrics, "/ready");
        for _ in 0..100 {
            if ready.0 != "HTTP/1.1 200 OK" {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            ready = http_get(&metrics, "/ready");
        }
        assert_eq!(
            ready,
            (
                "HTTP/1.1 503 Service Unavailable".into(),
                "not ready: draining\n".into()
            )
        );
        assert_eq!(
            query(&mut alice, "select name from emp").await,
            Err(Code::Unavailable)
        );
        let ticket = kept.endpoint[0].ticket.clone().unwrap();
        let batches: Vec<RecordBatch> = alice
            .do_get(ticket)
            .await
            .unwrap()
            .try_collect()
            .await
            .unwrap();
        assert_eq!(rows(&batches), ["ana", "bo"]);
        std::time::Instant::now()
    });
    drop(rt);
    assert!(exited(&mut child).success());
    assert!(
        stopping.elapsed() < std::time::Duration::from_secs(15),
        "waited out drain_secs: {:?}",
        stopping.elapsed()
    );
    let records = audit(&mut child);
    assert!(
        !records.iter().any(|r| r["outcome"] == "cancelled"),
        "{records:?}"
    );
    std::fs::remove_dir_all(&dir).ok();
}

/// What is still running when `drain_secs` ends is cancelled and audited
/// with reason `shutdown`.
#[test]
fn sigterm_cancels_what_outlasts_the_drain() {
    let dir = dir();
    let (mut child, address, _) = start_draining(&dir, 1);
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let query_id = rt.block_on(async {
        let channel = Channel::from_shared(format!("http://{address}"))
            .unwrap()
            .connect()
            .await
            .unwrap();
        let mut alice = FlightSqlServiceClient::new(channel.clone());
        alice.handshake("alice", "alice-pw").await.unwrap();
        let kept = alice
            .execute("select name from emp".into(), None)
            .await
            .unwrap();
        String::from_utf8(kept.app_metadata.to_vec()).unwrap()
    });
    let started = std::time::Instant::now();
    terminate(&child);
    assert!(exited(&mut child).success());
    assert!(started.elapsed() >= std::time::Duration::from_secs(1));
    drop(rt);
    let records = audit(&mut child);
    let cancelled = records
        .iter()
        .find(|r| r["event"] == "statement" && r["outcome"] == "cancelled")
        .unwrap_or_else(|| panic!("{records:?}"));
    assert_eq!(cancelled["reason"], "shutdown");
    assert_eq!(cancelled["query_id"], query_id.as_str());
    assert_eq!(cancelled["principal"], "alice");
    std::fs::remove_dir_all(&dir).ok();
}

/// A gateway recording its statements in the catalog stack's engine
/// database under instance `name`.
fn recording(dir: &Path, name: &str) -> PathBuf {
    let stack = lakespace_testkit::catalog_stack::CatalogStack::load();
    let path = config(dir, "127.0.0.1:0", "dept = 'eng'");
    let mut text: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    text["metrics_listen"] = "127.0.0.1:0".into();
    text["drain_secs"] = 1.into();
    text["coordinator"] =
        serde_json::json!({"db": stack.engine_db_config(), "name": name, "heartbeat_secs": 1});
    std::fs::write(&path, text.to_string()).unwrap();
    path
}

/// The engine database as its schema owner, for checking records.
async fn engine_db() -> tokio_postgres::Client {
    let stack = lakespace_testkit::catalog_stack::CatalogStack::load();
    let (client, connection) =
        tokio_postgres::connect(&stack.engine_db_owner_config(), tokio_postgres::NoTls)
            .await
            .unwrap();
    tokio::spawn(connection);
    client
}

/// A gateway killed without a stop leaves its statements open; the next
/// start of its name fences it, closes them (a read as `failed`, reason
/// `gateway_restarted`, never replayed) and audits them. A start while an
/// instance still runs fences that one, which then stops with an error.
#[test]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
fn a_restart_closes_what_a_killed_gateway_left_open_and_fences_it() {
    let dir = dir();
    let name = format!("t-{}", &uuid::Uuid::now_v7().simple().to_string()[20..]);
    let path = recording(&dir, &name);
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();

    let (mut first, address, before) = start_lines(&path);
    assert!(
        before
            .iter()
            .any(|l| l.starts_with("lakespace-gateway instance epoch ")),
        "{before:?}"
    );
    let left_open = rt.block_on(async {
        let channel = Channel::from_shared(format!("http://{address}"))
            .unwrap()
            .connect()
            .await
            .unwrap();
        let mut alice = FlightSqlServiceClient::new(channel);
        alice.handshake("alice", "alice-pw").await.unwrap();
        let kept = alice
            .execute("select name from emp".into(), None)
            .await
            .unwrap();
        String::from_utf8(kept.app_metadata.to_vec()).unwrap()
    });
    first.kill().unwrap();
    first.wait().unwrap();

    let (mut second, _, before) = start_lines(&path);
    let epoch_line = before
        .iter()
        .find(|l| l.starts_with("lakespace-gateway instance epoch "))
        .unwrap_or_else(|| panic!("{before:?}"))
        .clone();
    assert!(epoch_line.ends_with(": 1 statement(s) earlier instances left open were closed"));
    let (state, reason, epochs): (String, String, Vec<(i64, String)>) = rt.block_on(async {
        let db = engine_db().await;
        let r = db
            .query_one(
                "SELECT state, reason FROM lakespace_engine.gateway_queries
                 WHERE query_id = $1::text::uuid",
                &[&left_open],
            )
            .await
            .unwrap();
        let epochs = db
            .query(
                "SELECT epoch, state FROM lakespace_engine.gateway_instances
                 WHERE name = $1 ORDER BY epoch",
                &[&name],
            )
            .await
            .unwrap()
            .iter()
            .map(|r| (r.get(0), r.get(1)))
            .collect();
        (r.get(0), r.get(1), epochs)
    });
    assert_eq!(
        (state.as_str(), reason.as_str()),
        ("failed", "gateway_restarted")
    );
    assert_eq!(epochs, [(1, "fenced".into()), (2, "running".into())]);

    // A third start fences the running second one, which stops with an
    // error within a few heartbeats.
    let (mut third, _, _) = start_lines(&path);
    let fenced = exited(&mut second);
    assert!(!fenced.success());
    let records = audit(&mut second);
    let closed = records
        .iter()
        .find(|r| r["query_id"] == left_open.as_str())
        .unwrap_or_else(|| panic!("{records:?}"));
    assert_eq!(closed["outcome"], "failed");
    assert_eq!(closed["reason"], "gateway_restarted");
    assert_eq!(closed["principal"], "alice");

    terminate(&third);
    assert!(exited(&mut third).success());
    let states: Vec<String> = rt.block_on(async {
        let db = engine_db().await;
        let states = db
            .query(
                "SELECT state FROM lakespace_engine.gateway_instances WHERE name = $1 ORDER BY epoch",
                &[&name],
            )
            .await
            .unwrap()
            .iter()
            .map(|r| r.get(0))
            .collect();
        db.execute(
            "DELETE FROM lakespace_engine.gateway_instances WHERE name = $1",
            &[&name],
        )
        .await
        .unwrap();
        states
    });
    assert_eq!(states, ["fenced", "fenced", "stopped"]);
    std::fs::remove_dir_all(&dir).ok();
}

/// `CANCEL QUERY` by `accountadmin` of another user's statement is audited
/// `cancelled` with reason `accountadmin`, and counted.
#[test]
fn accountadmin_cancel_query_is_audited() {
    let dir = dir();
    let path = config(&dir, "127.0.0.1:0", "dept = 'eng'");
    let mut text: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    text["metrics_listen"] = "127.0.0.1:0".into();
    text["users"]
        .as_array_mut()
        .unwrap()
        .push(serde_json::json!({
            "name": "root", "salt": "0e0f", "password_sha256": password_hash("0e0f", "root-pw"),
            "default_role": "accountadmin", "roles": ["accountadmin"]
        }));
    text["roles"]
        .as_array_mut()
        .unwrap()
        .push(serde_json::json!({"name": "accountadmin", "grants": []}));
    std::fs::write(&path, text.to_string()).unwrap();
    let (mut child, address, before) = start_lines(&path);
    let metrics = before
        .iter()
        .find_map(|l| l.strip_prefix("lakespace-gateway metrics on http://"))
        .and_then(|l| l.strip_suffix("/metrics"))
        .unwrap()
        .to_owned();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let query_id = rt.block_on(async {
        let channel = Channel::from_shared(format!("http://{address}"))
            .unwrap()
            .connect()
            .await
            .unwrap();
        let mut alice = FlightSqlServiceClient::new(channel.clone());
        alice.handshake("alice", "alice-pw").await.unwrap();
        let mut root = FlightSqlServiceClient::new(channel);
        root.handshake("root", "root-pw").await.unwrap();
        let kept = alice
            .execute("select name from emp".into(), None)
            .await
            .unwrap();
        let id = String::from_utf8(kept.app_metadata.to_vec()).unwrap();
        assert_eq!(
            query(&mut root, &format!("cancel query '{id}'")).await,
            Ok(vec!["cancelled".into()])
        );
        id
    });
    let (_, body) = http_get(&metrics, "/metrics");
    assert!(
        body.lines()
            .any(|l| l == "lakespace_gateway_statements_cancelled_total{reason=\"accountadmin\"} 1"),
        "{body}"
    );
    drop(rt);
    terminate(&child);
    assert!(exited(&mut child).success());
    let records = audit(&mut child);
    let cancelled = records
        .iter()
        .find(|r| r["outcome"] == "cancelled")
        .unwrap_or_else(|| panic!("{records:?}"));
    assert_eq!(cancelled["query_id"], query_id.as_str());
    assert_eq!(cancelled["principal"], "alice");
    assert_eq!(cancelled["reason"], "accountadmin");
    std::fs::remove_dir_all(&dir).ok();
}
