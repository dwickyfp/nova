# Engine workspace

Scope: `engine/`, the Rust engine and SQL layer. Root [AGENTS.md](../AGENTS.md)
rules apply; this guide adds the engine contracts.

- Not in the product path. Do not wire engine crates into `backend/`,
  `frontend/` or `docker/` without an approved cutover ADR. Read
  [ADR-001](../docs/architecture/native-engine/ADR-001-engine-strategy.md) and
  [ADR-002](../docs/architecture/native-engine/ADR-002-nova-sql-dialect.md)
  first.
- `nova-sql` implements ADR-002 only. No StarRocks dialect compatibility, no
  synonyms (`NOVA_SYNONYM_NOT_ALLOWED` with a hint), lowercase folding, and an
  unsupported clause is an error before planning, never ignored.
- No fork of `sqlparser`, DataFusion, Ballista or iceberg-rust. Versions are
  pinned exactly in `Cargo.toml`; an upgrade is its own pull request and
  reruns the parser corpus and validator inventory.
- Conformance claims live in `crates/nova-sql/conformance/registry.tsv`. Mark
  an ID `pass` only when its whole case passes, `frontend` when only the
  parser/validator half does.
- Keep the debug target lean: no release builds unless measuring.

Validation for any change here: `cargo fmt --all --check`,
`cargo clippy --workspace --all-targets --locked -- -D warnings`,
`cargo test --workspace --locked` and `cargo deny check`.
