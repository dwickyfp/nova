# Nova engine

The Rust workspace for Nova's own analytical engine and SQL layer
([ADR-001](../docs/architecture/native-engine/ADR-001-engine-strategy.md) Q1,
Q12, Q13) and the Nova SQL dialect
([ADR-002](../docs/architecture/native-engine/ADR-002-nova-sql-dialect.md)).

Nothing here is in the product path. StarRocks stays the only product engine,
and `backend/app/sql_frontend/` stays the owner of today's SQL, until a later
ADR approves a cutover.

## Crates

| Crate | Owns |
|---|---|
| `nova-sql` | The Nova SQL frontend: error catalog, and in later changes the dialect, parser, admission validator, canonical names and planner hooks |
| `nova-iceberg` | Iceberg scan: pins a snapshot, plans row-group-aligned ranges with filter pruning, the distributed scan exec (deletion vectors, position/equality deletes, row lineage), Ballista codecs, per-process storage profiles (plans carry profile names, never credentials) and REST catalog resolution |
| `nova-iceberg-write` | Nova-internal Iceberg writes on iceberg-rust core types: snapshot producer, REST commit with outcome classification, durable intents, transaction coordinator (UNKNOWN_COMMIT reconciliation, recovery, orphan cleanup), distributed INSERT through Ballista, INSERT OVERWRITE, copy-on-write and merge-on-read DELETE/UPDATE (v3 deletion vectors, v2 position deletes), row lineage, compaction. Unpartitioned tables only so far |
| `nova-testkit` | Dev-only test support: Iceberg Java fixture manifests, the canonical row form shared with the Java reference reader, in-process Ballista clusters, distribution and secret-leak checks, Polaris + MinIO test stack access |

The workspace keeps a few modular crates and adds one only when it owns a
distinct contract.

## Build and check

The toolchain is pinned in `rust-toolchain.toml`; rustup installs it on the
first `cargo` call.

```sh
cd engine
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo deny check            # licenses, sources, bans and RustSec advisories
```

Tests that need the Iceberg Java fixtures or the Polaris + MinIO test stack
are `#[ignore]`d, so CI runs the rest. `engine/fixtures/` holds the Iceberg
Java 1.12 programs that write the test tables and act as the reference reader
(test-only, never used at runtime). They need a JDK 17:

```sh
fixtures/generate.sh                     # test tables + reference rows in target/fixtures
cargo test --workspace --locked -- --ignored
```

The stack tests (`write_append`, `write_distributed`, `write_gate`) run
against `engine/test-stack/`: Polaris and MinIO as their own Compose project
(`nova-engine-test`, ports 29110/29111 and 28191/28192 on 127.0.0.1). It never
touches the Nova `docker` project:

```sh
cd engine/test-stack
./init-env.sh                    # .env: generated secrets + connection settings (mode 600)
docker compose up -d
./bootstrap.sh                   # waits for Polaris, creates the catalog and namespaces
cd .. && cargo test --workspace --locked -- --ignored --test-threads=1
docker compose -f test-stack/compose.yaml down -v   # by project, never the Nova stack
```

Tests read the env file named by `NOVA_ENGINE_TEST_STACK_ENV` (default
`engine/test-stack/.env`). It holds secrets: keep it out of Git and never
print it. CI runs these gates in the `engine-stack` job. The stack is
test-only: Polaris keeps metadata in memory and runs as its bootstrap
principal; production Polaris is M1. `NOVA_ENGINE_FIXTURES` and
`NOVA_ENGINE_POLARIS_FIXTURES` point at fixtures in another directory.

CI runs the same commands in the `engine` job of `.github/workflows/ci.yml`
and uploads a CycloneDX SBOM per crate.

## Conformance

`crates/nova-sql/conformance/registry.tsv` lists every ADR-002 conformance ID
with its status (`pass`, `frontend` or `pending`) and the test file that
proves it. A test keeps the list identical to
[grammar/conformance.md](../docs/architecture/native-engine/grammar/conformance.md).
Print coverage per family with:

```sh
cargo test -p nova-sql --test conformance_registry coverage_report -- --nocapture
```
