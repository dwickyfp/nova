# Engine workspace

Scope: `engine/`, the Rust engine and SQL layer. Root [AGENTS.md](../AGENTS.md)
rules apply; this guide adds the engine contracts.

- Not in the product path. Do not wire engine crates into `backend/`,
  `frontend/` or `docker/` without an approved cutover ADR. Read
  [ADR-001](../docs/architecture/native-engine/ADR-001-engine-strategy.md) and
  [ADR-002](../docs/architecture/native-engine/ADR-002-lakespace-sql-dialect.md)
  first.
- `lakespace-sql` implements ADR-002 only. No StarRocks dialect compatibility, no
  synonyms (`LAKESPACE_SYNONYM_NOT_ALLOWED` with a hint), lowercase folding, and an
  unsupported clause is an error before planning, never ignored.
- No fork of `sqlparser`, DataFusion, Ballista or iceberg-rust. Versions are
  pinned exactly in `Cargo.toml`; an upgrade is its own pull request and
  reruns the parser corpus and validator inventory. After reviewing the new
  output, regenerate the golden corpus with
  `LAKESPACE_UPDATE_GOLDEN=1 cargo test -p lakespace-sql --test it corpus::` and update
  `PINNED_SQLPARSER` in `tests/it/corpus.rs`.
- The admission validator (`src/validate.rs`) destructures every allowed
  upstream struct without `..`. Do not add `..` or a passing wildcard arm; a
  new field or variant is classified as handled, rewritten or rejected.
- Conformance claims live in `crates/lakespace-sql/conformance/registry.tsv`. Mark
  an ID `pass` only when its whole case passes, `frontend` when only the
  parser/validator half does.
- Keep the debug target lean: no release builds unless measuring.
- A crate has at most one integration-test binary: `tests/it/main.rs` with a
  module per area (`autotests = false` and one `[[test]] name = "it"`).
  Each extra `tests/*.rs` binary links the whole stack again (about 350 MB).
  Select a module with a name filter: `cargo test -p <crate> --test it
  <module>::`.
- Iceberg writes are LakeSpace code in `lakespace-iceberg-write` on public iceberg-rust
  core types; no upstream contribution and no vendored fork. Every commit
  persists its intent first, carries the transaction marker and requires
  `main` at its parent; an unknown outcome is reconciled from the table, never
  retried blindly.
- Plans and task messages carry storage profile names only. Credentials are
  resolved in each process from its own profiles; tests prove no secret
  reaches a serialized plan.
- Correctness oracle: Iceberg Java 1.12 (`fixtures/`). A scan or write change
  reruns the fixture and stack gates (`cargo test -- --ignored`).

Validation for any change here: `cargo fmt --all --check`,
`cargo clippy --workspace --all-targets --locked -- -D warnings`,
`cargo test --workspace --locked` and `cargo deny check`.
