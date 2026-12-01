# engine/research/ (Track B research spike, do not merge)

The R1/R2 research for a Rust query engine on DataFusion 56, Ballista 56 and
Apache Iceberg (format v3). The product crates live in `engine/crates/`; this
directory holds only the research that tested them. `nova-spike` is a member
of the engine workspace, depends on the product crates by path and follows the
workspace lints. Nothing under `backend/`, `frontend/` or `docker/` uses it.

- Decision record: [docs/ADR-001-engine-crate-matrix.md](docs/ADR-001-engine-crate-matrix.md)
- Phase R1 results, v3 status and the R2 proposal: [docs/R1-REPORT.md](docs/R1-REPORT.md)
- Phase R2 progress and the write spike: [docs/R2-REPORT.md](docs/R2-REPORT.md)
- Redacted gate evidence: [docs/evidence/](docs/evidence/)

The reports and evidence were recorded on the research branch before it was
moved here. Paths in them point at the new layout; numbers were not rerun.

## Layout

| Path | What it is |
| --- | --- |
| `nova-spike/` | Fixtures, canonical row form, cluster start-up, G2-lite, plan-safety, pruning and write-gate tests; `nova-spike-node` and `tpch-bench` binaries |
| `research-stack/` | Separate Compose project `nova-engine-research`: Polaris 1.9.1 and MinIO on 127.0.0.1 |
| `bench/tpch/` | The 22 TPC-H queries as DataFusion 56 ships them (Apache-2.0), `analyze.py`, `after-run.sh` |
| `matrix/` | Compile-matrix probe crates and `run-matrix.sh` |
| `docs/` | ADR-001, the R1 and R2 reports, evidence |

The Iceberg Java fixture programs are the product's: `engine/fixtures/`.

## Run

From `engine/`. The fixture tests need a Java 17 JDK and no services:

```sh
fixtures/generate.sh                                  # writes target/fixtures
cargo test -p nova-spike --test g2_lite --test g2_lite_processes \
  --test plan_safety --test plan_size --test pruning -- --ignored --test-threads=1
```

Set `NOVA_R1_FIXTURES` to use fixtures from another directory. The gate tests
write their JSON reports to `target/r1-evidence/`.

The R2 tests that need Polaris and MinIO (`polaris_s3`, `write_append`,
`write_distributed`, `write_gate`) run against the research stack, its own
Compose project, never the Nova `docker` project. CI does not start it:

```sh
cd research/research-stack
./init-env.sh                                   # writes .env (mode 600), prints no secrets
docker compose -p nova-engine-research up -d
./bootstrap.sh                                  # catalog, principal grants, namespaces
cd ../.. && . research/research-stack/java-env.sh   # point the Java programs at this stack
fixtures/generate.sh --polaris   # target/fixtures-polaris (replaces the test stack's copy)
cargo test -p nova-spike --test polaris_s3 -- --ignored --test-threads=1   # one binary at a time
docker compose -p nova-engine-research down -v  # teardown, by project name only
```

TPC-H on the research stack (`nova-spike/src/bin/tpch-bench.rs`). Data comes
from `tpchgen` and is written by Nova's writer into `tpch_sf<N>_v2` and
`tpch_sf<N>_v3`. The delete-heavy variant is two merge-on-read DELETE rounds
on `orders` and `lineitem`:

```sh
cargo build --release -p nova-spike --bin tpch-bench
B=target/release/tpch-bench
$B load --sf 10 && $B delete --sf 10 && $B sizes --sf 10
$B run --sf 10 --reps 5        # results checked against plain Parquet, 95% CIs
$B profile --sf 10             # operator profile, Ballista stage count
```

Output goes to `target/r1-evidence/tpch/`. The run keeps one snapshot
manifest per scale factor, so `load` and `delete` can be rerun safely.

To rerun the compile matrix (slow; one clean build per cell):

```sh
research/matrix/run-matrix.sh   # results in research/matrix/results/
```
