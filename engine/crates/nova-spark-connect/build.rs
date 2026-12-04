//! Generates the Spark Connect messages and service from the pinned
//! protocol in `proto/` (see `proto/PINNED.tsv`).

use std::path::Path;

/// The pinned files; `base.proto` imports the rest.
const FILES: [&str; 10] = [
    "base.proto",
    "catalog.proto",
    "commands.proto",
    "common.proto",
    "expressions.proto",
    "ml.proto",
    "ml_common.proto",
    "pipelines.proto",
    "relations.proto",
    "types.proto",
];

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("proto");
    let files: Vec<_> = FILES
        .iter()
        .map(|f| root.join("spark/connect").join(f))
        .collect();
    for f in &files {
        println!("cargo:rerun-if-changed={}", f.display());
    }
    let descriptors = protox::compile(&files, [&root])?;
    tonic_prost_build::configure()
        // The protocol's comments hold Scala and Python fragments, which
        // rustdoc would run as doc tests.
        .disable_comments(["."])
        .build_server(true)
        .build_client(true)
        .compile_fds(descriptors)?;
    Ok(())
}
