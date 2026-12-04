//! `nova-migrate`: plan and verify the move of StarRocks tables to Nova
//! Iceberg v3 tables (ADR-003 D4) from an export, without StarRocks.
//!
//! ```text
//! nova-migrate plan   --export DIR
//! nova-migrate load   --export DIR --targets FILE
//! nova-migrate verify --export DIR --targets FILE
//! ```
//!
//! Prints the report as JSON. Exits 0 when the result is `EXACT` (plan),
//! `LOADED` (load) or `VERIFIED` (verify), 2 when it is `NOT_VERIFIED`, and
//! 1 on a refusal or error.

use std::path::PathBuf;
use std::process::ExitCode;

use nova_migrate::export::Export;
use nova_migrate::target::TargetsFile;

const USAGE: &str = "usage:
  nova-migrate plan   --export DIR
  nova-migrate load   --export DIR --targets FILE
  nova-migrate verify --export DIR --targets FILE";

#[derive(Default)]
struct Args {
    export: Option<PathBuf>,
    targets: Option<PathBuf>,
}

fn parse(mut it: impl Iterator<Item = String>) -> Result<Args, String> {
    let mut a = Args::default();
    while let Some(flag) = it.next() {
        let mut value = || it.next().ok_or(format!("{flag} needs a value"));
        match flag.as_str() {
            "--export" => a.export = Some(value()?.into()),
            "--targets" => a.targets = Some(value()?.into()),
            other => return Err(format!("unknown argument {other}")),
        }
    }
    Ok(a)
}

fn need<T>(v: Option<T>, flag: &str) -> Result<T, String> {
    v.ok_or(format!("{flag} is required"))
}

async fn run() -> Result<(serde_json::Value, bool), String> {
    let mut argv = std::env::args().skip(1);
    let command = argv.next().ok_or(USAGE.to_owned())?;
    let a = parse(argv)?;
    let export = Export::open(&need(a.export, "--export")?)?;
    match command.as_str() {
        "plan" => Ok(nova_migrate::verify::plan(&export)),
        "load" | "verify" => {
            let path = need(a.targets, "--targets")?;
            let text = std::fs::read_to_string(&path)
                .map_err(|e| format!("targets file {}: {e}", path.display()))?;
            // Only the position: a parse error may quote the input, and the
            // file holds a catalog credential.
            let file: TargetsFile = serde_json::from_str(&text).map_err(|e| {
                format!(
                    "targets file is not valid at line {} column {}",
                    e.line(),
                    e.column()
                )
            })?;
            if command == "load" {
                nova_migrate::load::load(&export, &file).await
            } else {
                nova_migrate::verify::verify(&export, &file).await
            }
        }
        _ => Err(USAGE.to_owned()),
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    match run().await {
        Ok((report, ok)) => {
            println!(
                "{}",
                serde_json::to_string_pretty(&report).unwrap_or_else(|_| report.to_string())
            );
            if ok {
                ExitCode::SUCCESS
            } else {
                ExitCode::from(2)
            }
        }
        Err(e) => {
            eprintln!("nova-migrate: {e}");
            ExitCode::FAILURE
        }
    }
}
