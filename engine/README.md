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
