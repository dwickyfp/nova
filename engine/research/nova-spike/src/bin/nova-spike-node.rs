//! A spike cluster node as its own OS process.
//!
//!   nova-spike-node scheduler --warehouse DIR
//!       prints `SCHEDULER_URL=http://localhost:PORT`, then serves until killed.
//!   nova-spike-node executor --scheduler URL --warehouse DIR --label NAME --evidence FILE [--vcores N]
//!       prints `EXECUTOR_READY`, then serves until killed.
//!
//! The storage profile's private property comes from `NOVA_SPIKE_PROFILE_CANARY`
//! (a fake value in tests), never from a plan.

use std::path::PathBuf;

use nova_spike::cluster;

fn arg(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1).cloned())
}

fn required(args: &[String], name: &str) -> String {
    arg(args, name).unwrap_or_else(|| {
        eprintln!("missing {name}");
        std::process::exit(2)
    })
}

#[tokio::main(flavor = "multi_thread")]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let canary = std::env::var("NOVA_SPIKE_PROFILE_CANARY").unwrap_or_default();
    let warehouse = PathBuf::from(required(&args, "--warehouse"));
    let profiles = cluster::profiles(&warehouse, &canary);
    match args.get(1).map(String::as_str) {
        Some("scheduler") => {
            let url = cluster::start_scheduler(profiles, None)
                .await
                .expect("scheduler starts");
            println!("SCHEDULER_URL={url}");
        }
        Some("executor") => {
            let url = required(&args, "--scheduler");
            let label = required(&args, "--label");
            let evidence = PathBuf::from(required(&args, "--evidence"));
            let vcores = arg(&args, "--vcores")
                .and_then(|v| v.parse().ok())
                .unwrap_or(2);
            cluster::start_executor(&url, profiles, &label, &evidence, vcores, None)
                .await
                .expect("executor starts");
            println!("EXECUTOR_READY");
        }
        _ => {
            eprintln!("usage: nova-spike-node scheduler|executor ...");
            std::process::exit(2);
        }
    }
    // Serve until the parent kills this process.
    futures::future::pending::<()>().await;
}
