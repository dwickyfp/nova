//! `lakespace-worker scheduler|executor --config <file>`: one member of a
//! LakeSpace distributed cluster. Prints one line when it starts serving and
//! stops on SIGINT or SIGTERM. A configuration it cannot apply stops it with
//! exit status 2; the message names the setting, never a value.

use std::process::ExitCode;

use lakespace_worker::{WorkerConfig, run_executor, run_scheduler};

/// Planning recurses over the plan tree; the 2 MiB default stack overflows
/// on ordinary queries (as in the gateway).
const THREAD_STACK: usize = 16 << 20;

const USAGE: &str = "usage: lakespace-worker scheduler|executor --config <file>";

fn main() -> ExitCode {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .thread_stack_size(THREAD_STACK)
        .build();
    let result = match runtime {
        Ok(rt) => rt.block_on(run()),
        Err(_) => Err("the runtime cannot start".to_owned()),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("lakespace-worker: {e}");
            ExitCode::from(2)
        }
    }
}

async fn run() -> Result<(), String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (role, path) = match args.as_slice() {
        [role, flag, path] if flag == "--config" => (role.as_str(), path),
        _ => return Err(USAGE.into()),
    };
    let text = std::fs::read_to_string(path)
        .map_err(|_| "the configuration file cannot be read".to_owned())?;
    let config = WorkerConfig::parse(&text)?;
    match role {
        "scheduler" => run_scheduler(config).await,
        "executor" => run_executor(config).await,
        _ => Err(USAGE.into()),
    }
}
