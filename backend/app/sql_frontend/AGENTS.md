# SQL Frontend Agent Guide

Inherit the [root](../../../AGENTS.md) and [backend](../../AGENTS.md) contracts.
Read [current architecture](../../../docs/arch-13-sql-frontend.md) and inspect
the affected code/tests. Paths below are repository-relative; test commands run
from `backend/` unless marked otherwise.

## Extension path

LakeSpace owns syntax, meaning, policy, and routing; StarRocks owns physical query
planning and distributed execution. Preserve this direction:

```text
grammar -> central parser -> typed AST -> semantic analysis/binding
        -> registered planner -> ordered lowering rules -> execution plan
        -> executor -> StarRocks or existing LakeSpace service
```

- `backend/app/sql_frontend/` is the production extension point.
  `QueryService` owns request lifecycle, sequencing, history, metrics, and
  responses; new statement detection does not belong in service branches.
- Grammar and generated Python live in `backend/app/sql_dialect/grammar/`.
  Add syntax in marked LakeSpace regions, register typed AST builders and exact-type
  planners, and use the current effect/capability interfaces. Reject duplicate
  registrations and unsupported managed statements rather than forwarding them.
- Slice executable SQL from source spans. Do not rebuild it with parser
  `getText()`, regex routing, prefix matching, or string-based feature detection.
  Existing lexical guards, script splitting, and credential-lowering helpers
  retain their established purposes; this rule is not a blanket regex ban.
- Binding requests only the metadata needed, through caller-authorized adapters
  and request-local caches. Native forwarding must not introduce unnecessary
  metadata queries or broaden caller permissions.
- Planning may read authorized catalog metadata; it must not submit mutations,
  persist metadata, execute actions, or resolve storage/provider secrets.
  Keep passwords, resolved keys, connections, and private execution source out
  of serializable plans and diagnostics.
- Declare effects and destructive-confirmation requirements explicitly. Preserve
  semantic checks, rule effect constraints, capability checks, and executor
  confirmation. Composite execution must honor its declared behavior; never
  imply rollback or atomicity that the pinned engine/adapters cannot guarantee.
- Resolve stage references and authorize every selected scope before any storage
  secret is resolved. Preserve per-reference credential/configuration binding,
  native SQL semantics, and redacted results/audits/errors.
- Query API, proxy, EXPLAIN, assistant validation, and ML preparation use the
  common frontend interfaces appropriate to their paths. Keep their contracts,
  caller context, and audit behavior intact.

The parser APIs in `backend/app/modules/query/dialect/` and compact task/ML
parsers are compatibility APIs, not new production syntax detectors. Existing translator/injector helpers remain execution-time lowering
adapters; do not replace them with another storage or secret system.

## Engine Port

`backend/app/sql_frontend/engine/` is the app-to-engine boundary
(`docs/architecture/native-engine/ADR-001-engine-strategy.md`, step S4). It
opens sessions with the caller's own login and exposes execution, catalog
metadata, output schemas, capabilities and the transaction runner.
`current_engine()` (`selection.py`) returns the engine `LAKESPACE_ENGINE` names:
StarRocks by default, or LakeSpace over the Rust gateway, which fails closed on an
incomplete gateway configuration. The port holds no parser, binder or planner logic;
it receives SQL the frontend has already validated and authorized. New user-data
engine access goes through `current_engine()`, not `db.user_conn` or a driver
connect. `tests/unit/test_engine_port.py` lists the migrated modules and fails
if one of them opens a caller session past the port.

## Validation

Follow the backend unit/coverage, eval, changed-file Ruff, and real-engine gates
for SQL execution changes. Focused regressions additionally cover parsing/AST,
semantic rejection, binding/cache isolation, planning purity, capabilities,
effects/confirmation, execution failure, redaction, and actual consumers:

```bash
uv run pytest tests/unit/test_sql_frontend_parser.py tests/unit/test_sql_frontend_binding.py tests/unit/test_sql_frontend_planning.py tests/unit/test_sql_frontend_executor.py tests/unit/test_sql_frontend_consumers.py
```

For grammar or generated-artifact changes, run the CI drift check from `backend/`:

```bash
uv run python scripts/check_grammar_drift.py
uv run pytest tests/unit/test_sql_dialect_grammar.py
```

Regenerate with the canonical script from the repository root. ANTLR uses Java
17 at build time only; the generated runtime parser is Python. Never hand-edit
generated parser files. Stage the expected artifacts, then verify that a
fresh regeneration is byte-identical and creates no untracked grammar artifacts:

```bash
bash backend/scripts/generate_grammar.sh
git diff --exit-code -- backend/app/sql_dialect/grammar
git ls-files --others --exclude-standard -- backend/app/sql_dialect/grammar
```

After intentional generation, review/stage the expected grammar changes before
the repeat-generation comparison; a pre-existing intentional diff is not a
generator failure. CI performs the comparison against the committed tree.
Use the pin in the grammar, engine configuration, and patch tree for support
checks. New syntax needs accepted/rejected corpus cases and execution regressions
through an unchanged consumer, not only a parser unit test.
