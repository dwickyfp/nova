//! `lakespace-dr`: recovery drills on the single-host catalog stack.
//!
//! ```text
//! lakespace-dr checkpoint --stack-dir DIR --out DIR [--namespace NS]... [--table NS.NAME]... [--container ID]
//! lakespace-dr restore    --stack-dir DIR --checkpoint DIR --name NAME [--incident-at-ms EPOCH_MS] [--container ID]
//! lakespace-dr discard    --stack-dir DIR --name NAME [--container ID]
//! ```
//!
//! Prints the manifest or report as JSON. Exits 0 when the result is
//! `VERIFIED`, 2 when it is not (`UNRESOLVED`, `BROKEN`, `SAFE_HOLD`) and
//! 1 on a refusal or error.

use std::path::PathBuf;
use std::process::ExitCode;

use lakespace_dr::{Scope, Stack};

const USAGE: &str = "usage:
  lakespace-dr checkpoint --stack-dir DIR --out DIR [--namespace NS]... [--table NS.NAME]... [--container ID]
  lakespace-dr restore    --stack-dir DIR --checkpoint DIR --name NAME [--incident-at-ms EPOCH_MS] [--container ID]
  lakespace-dr discard    --stack-dir DIR --name NAME [--container ID]";

#[derive(Default)]
struct Args {
    stack_dir: Option<PathBuf>,
    out: Option<PathBuf>,
    checkpoint: Option<PathBuf>,
    name: Option<String>,
    incident_ms: Option<u64>,
    container: Option<String>,
    scope: Scope,
}

fn parse(mut it: impl Iterator<Item = String>) -> Result<Args, String> {
    let mut a = Args::default();
    while let Some(flag) = it.next() {
        let mut value = || it.next().ok_or(format!("{flag} needs a value"));
        match flag.as_str() {
            "--stack-dir" => a.stack_dir = Some(value()?.into()),
            "--out" => a.out = Some(value()?.into()),
            "--checkpoint" => a.checkpoint = Some(value()?.into()),
            "--incident-at-ms" => {
                a.incident_ms = Some(value()?.parse().map_err(|_| "invalid incident timestamp")?)
            }
            "--name" => a.name = Some(value()?),
            "--container" => a.container = Some(value()?),
            "--namespace" => a.scope.namespaces.push(value()?),
            "--table" => a.scope.tables.push(value()?),
            other => return Err(format!("unknown argument {other}")),
        }
    }
    Ok(a)
}

fn need<T>(v: Option<T>, flag: &str) -> Result<T, String> {
    v.ok_or(format!("{flag} is required"))
}

async fn run() -> Result<serde_json::Value, String> {
    let mut argv = std::env::args().skip(1);
    let command = argv.next().ok_or(USAGE.to_owned())?;
    let a = parse(argv)?;
    let stack = Stack::load(&need(a.stack_dir, "--stack-dir")?, a.container)
        .await
        .map_err(|e| e.0)?;
    match command.as_str() {
        "checkpoint" => lakespace_dr::checkpoint(&stack, &a.scope, &need(a.out, "--out")?)
            .await
            .map_err(|e| e.0),
        "restore" => {
            let dir = need(a.checkpoint, "--checkpoint")?;
            let name = need(a.name, "--name")?;
            match a.incident_ms {
                Some(ms) => lakespace_dr::restore::restore_at(&stack, &dir, &name, ms).await,
                None => lakespace_dr::restore(&stack, &dir, &name).await,
            }
            .map_err(|e| e.0)
        }
        "discard" => {
            let name = need(a.name, "--name")?;
            lakespace_dr::discard(&stack, &name)
                .await
                .map_err(|e| e.0)?;
            Ok(serde_json::json!({"discarded": name, "status": "VERIFIED"}))
        }
        _ => Err(USAGE.to_owned()),
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    match run().await {
        Ok(v) => {
            println!("{}", serde_json::to_string_pretty(&v).unwrap_or_default());
            if v["status"] == "VERIFIED" {
                ExitCode::SUCCESS
            } else {
                ExitCode::from(2)
            }
        }
        Err(e) => {
            eprintln!("lakespace-dr: {e}");
            ExitCode::FAILURE
        }
    }
}
