# SQL Frontend Agent Guide

Inherit the [root](../../../AGENTS.md) and [backend](../../AGENTS.md) contracts.
Paths below are repository-relative; test commands run from `backend/`.

## What lives here

The app has no SQL grammar (W5 R11). The LakeSpace engine parses, binds,
plans and runs every statement; its dialect is in `engine/crates/lakespace-sql`
and documented under `docs/architecture/native-engine/grammar/`. New syntax is
an engine change (read the [engine guide](../../../engine/AGENTS.md)), never a
parser, regex router or prefix match in the app.

`backend/app/sql_frontend/` keeps the app-to-engine boundary and the shared
types around it:

- `engine/` is the Engine Port (ADR-001, step S4). `current_engine()`
  (`selection.py`) returns `LakeSpaceEngine` over the Rust gateway and fails closed on
  an incomplete gateway configuration. Sessions open with the caller's own
  identity. New user-data access goes through `current_engine()`, never a driver
  connect.
- Statement analysis: `EngineSession.analyze` (the caller's session, which
  binds names, types and privileges) and `engine/syntax.py`
  (`syntax.analyze_*`, syntax only, as the service principal `svc_syntax`).
  Use the caller's session as soon as analysis needs the catalog. See
  [STATEMENT_ANALYSIS.md](../../../docs/architecture/native-engine/STATEMENT_ANALYSIS.md).
- `analysis/effects.py` holds statement effects and confirmation policy;
  `binding/` holds the column, table and type descriptions the engine returns.

## Rules

- Do not add an app parser, tokenizer or SQL rewrite. Ask the engine. A
  statement the engine refuses is reported to the caller, not routed elsewhere.
- Keep plans, analyses and results credential-free. Authorize every stage and
  connection scope before a secret is resolved, and keep errors and audit text
  redacted (`analyze_audit_text` gives literal-free audit text).
- Declare effects and destructive confirmations explicitly; never imply
  rollback or atomicity the engine does not provide.

## Validation

Follow the backend unit, eval, changed-file Ruff and full mypy gates. Tests whose
logic needs the gateway's analysis carry the `requires_gateway` marker; they run
in CI with `LAKESPACE_GATEWAY_BIN` (`tests/unit/conftest.py`).
`tests/unit/test_app_parser_users.py` fails if an app module imports a SQL
grammar again.
