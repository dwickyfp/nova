//! `lakespace-migrate`: plan and verify the move of StarRocks tables to LakeSpace
//! Iceberg v3 tables (ADR-003 D4) from an export, without StarRocks, and
//! recreate its views and materialized views in LakeSpace SQL.
//!
//! ```text
//! lakespace-migrate plan        --export DIR
//! lakespace-migrate load        --export DIR --targets FILE
//! lakespace-migrate verify      --export DIR --targets FILE
//! lakespace-migrate plan-views  --export DIR --names FILE
//! lakespace-migrate apply-views --export DIR --names FILE --gateway URL --user NAME [--ca FILE]
//! lakespace-migrate plan-tasks  --tasks FILE --names FILE
//! ```
//!
//! `apply-views` signs in as `--user`, the owner of the new objects, with
//! the password in `LAKESPACE_MIGRATE_PASSWORD`.
//!
//! Prints the report as JSON. Exits 0 when the result is `EXACT` (plan),
//! `LOADED` (load), `VERIFIED` (verify), `TRANSLATED` (plan-views, plan-tasks) or
//! `APPLIED` (apply-views), 2 when it is `NOT_VERIFIED` or `NOT_COMPLETE`,
//! and 1 on a refusal or error.

use std::path::PathBuf;
use std::process::ExitCode;

use lakespace_migrate::export::Export;
use lakespace_migrate::target::TargetsFile;
use lakespace_migrate::views::apply::FlightSession;

const USAGE: &str = "usage:
  lakespace-migrate plan        --export DIR
  lakespace-migrate load        --export DIR --targets FILE
  lakespace-migrate verify      --export DIR --targets FILE
  lakespace-migrate plan-views  --export DIR --names FILE
  lakespace-migrate apply-views --export DIR --names FILE --gateway URL --user NAME [--ca FILE]
  lakespace-migrate plan-tasks  --tasks FILE --names FILE";

/// The owner's password for `apply-views`.
const PASSWORD_ENV: &str = "LAKESPACE_MIGRATE_PASSWORD";

#[derive(Default)]
struct Args {
    export: Option<PathBuf>,
    targets: Option<PathBuf>,
    names: Option<PathBuf>,
    tasks: Option<PathBuf>,
    gateway: Option<String>,
    user: Option<String>,
    ca: Option<PathBuf>,
}

fn parse(mut it: impl Iterator<Item = String>) -> Result<Args, String> {
    let mut a = Args::default();
    while let Some(flag) = it.next() {
        let mut value = || it.next().ok_or(format!("{flag} needs a value"));
        match flag.as_str() {
            "--export" => a.export = Some(value()?.into()),
            "--targets" => a.targets = Some(value()?.into()),
            "--names" => a.names = Some(value()?.into()),
            "--tasks" => a.tasks = Some(value()?.into()),
            "--gateway" => a.gateway = Some(value()?),
            "--user" => a.user = Some(value()?),
            "--ca" => a.ca = Some(value()?.into()),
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
    if command == "plan-tasks" {
        let names = lakespace_migrate::views::read_names(&need(a.names, "--names")?)?;
        let file = lakespace_migrate::tasks::read_tasks(&need(a.tasks, "--tasks")?)?;
        return Ok(lakespace_migrate::tasks::plan(&file, &names));
    }
    let export = Export::open(&need(a.export, "--export")?)?;
    match command.as_str() {
        "plan" => Ok(lakespace_migrate::verify::plan(&export)),
        "plan-views" => {
            let names = lakespace_migrate::views::read_names(&need(a.names, "--names")?)?;
            lakespace_migrate::views::plan(&export, &names)
        }
        "apply-views" => {
            let names = lakespace_migrate::views::read_names(&need(a.names, "--names")?)?;
            let user = need(a.user, "--user")?;
            let password = std::env::var(PASSWORD_ENV)
                .map_err(|_| format!("{PASSWORD_ENV} must hold the password of {user}"))?;
            let mut session = FlightSession::connect(
                &need(a.gateway, "--gateway")?,
                &user,
                &password,
                a.ca.as_deref(),
            )
            .await?;
            lakespace_migrate::views::apply::apply(&export, &names, &mut session).await
        }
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
                lakespace_migrate::load::load(&export, &file).await
            } else {
                lakespace_migrate::verify::verify(&export, &file).await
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
            eprintln!("lakespace-migrate: {e}");
            ExitCode::FAILURE
        }
    }
}
