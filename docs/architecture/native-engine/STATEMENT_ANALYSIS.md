# Statement analysis over Flight (R11)

Status: **stage 1 built, 5 December 2026.** It has the gateway action, the
Python client and the contract tests. The Engine Port exposes it as
`EngineSession.analyze`, on engines whose `analyzes_statements` holds.
Consumers move one at a time (Lane C, W5 R11); the checklist is in
W5_CUTOVER_PLAN.md, "App users of the SQL parser". The first to move is the
Studio assistant's `validate_sql`. Autopilot shapes and rewrites are a later
stage.

The gateway is meant to be the only SQL parser (W5 decision R11). The app
classifies SQL through the `AnalyzeStatements` Flight action, which runs the
engine's own frontend (`lakespace-sql`, ADR-002) on the caller's gateway session.
Nothing runs and no data is read.

## Contract

The action is `AnalyzeStatements`, sent on a signed-in gateway session. The
request body is JSON:

```json
{"format": "lakespace-analyze-request/1",
 "sql": "with c as (select v from t) select * from c; delete from t where v = ?",
 "bind": false,
 "parameters": {"names": {"tbl": "sales.orders"}}}
```

The gateway refuses unknown fields, another format or a script over 1 MiB
with `INVALID_ARGUMENT`. A request without a session is `UNAUTHENTICATED`.

The answer is one result holding JSON in the `lakespace-analysis/1` format.
`engine/crates/lakespace-gateway/tests/fixtures/lakespace-analysis-1.json` is the
golden example, and both the gateway and the Python client test against it.
The top level has these fields:

| Field | Meaning |
|---|---|
| `database`, `schema` | The session's current database and schema; unqualified names resolve in them |
| `statements` | One entry per statement, in order |
| `error` | Present only for a parse error. The parser cannot find the next statement after one, so `statements` is then empty |

Each statement has these fields:

| Field | Meaning |
|---|---|
| `index` | Position in the script, from 0 |
| `span` | `start` and `end` are byte offsets into the UTF-8 text sent, end exclusive, without the `;`. `line` and `column` give where the statement starts. The text is never sent back: the caller slices its own copy |
| `kind` | `query`, `insert`, `update`, `delete`, `merge`, `create table`, `drop view`, `grant`, `use`, `begin`, `copy into`, ... A `WITH ... DELETE` reports as `delete` |
| `effects` | Exactly the backend's `PlanEffects` fields, in its order: `reads_data`, `writes_data`, `deletes_rows`, `changes_schema`, `changes_security`, `external_io`, `writes_metadata`, `updates_rows`, `replaces_data`, `drops_objects`, `exports_data` |
| `read_only` | `reads_data` and no mutation. A mutation is any effect except `reads_data` and `external_io` |
| `transaction_control` | `BEGIN`, `COMMIT`, `ROLLBACK`. Not an effect |
| `session_state` | `USE`, `ALTER SESSION`. Not an effect |
| `allowed_in_transaction` | Whether the statement may run between `BEGIN` and `COMMIT` |
| `carries_secret` | The statement sets a credential or secret property (for example a connection's `SECRET`). The caller must not log its text |
| `objects` | `{kind, written, name, access}`: the name as written and the resolved name (unquoted parts folded to lower case). For objects in a schema the resolved name is `[database, schema, name]`; it is `[database]`, `[database, schema]`, or `[name]` for a role, user or connection. `kind` is `relation` for something a query reads (a table or a view; only binding can tell them apart). CTEs are not objects. `access` is `read`, `write`, `create`, `alter`, `drop`, `grant`, `usage` or `execute` |
| `target` | Index in `objects` of what the statement writes, creates, alters or drops, for lineage. `null` for a query |
| `parameters` | `positional` is the number of `?` placeholders, or the highest `$n`. `named` lists the `IDENTIFIER(:name)` names |
| `columns` | Only with `bind: true`, and only for a query: `{name, type, nullable}` with the LakeSpace type name, from the session's catalog and its active role's policies |
| `error` | `{code, sqlstate, message, position, statement_index, hint}` when the statement fails validation or binding. The other statements are still analysed |

The analysis comes from the parse alone, so it reveals nothing about what
exists (NSQL-VAL-008). A binding failure reads the same whether the object
is missing or the active role may not use it: `LAKESPACE_OBJECT_NOT_FOUND`
with one fixed message, at the statement's start. Names resolve against the
session as it is now. A `USE` earlier in the script is reported, not applied.

The audit event is `analyze_statements`. It records the text's SHA-256 and
the statement count, never the text.

Outside this contract: the tokenizer and lexer uses (the Ranger policy
expression tokenizer, AI usage token counting) stay local, because they do
not parse SQL statements. Rewrites (Autopilot's qualified names, snapshot
pinning and materialized view shapes) are a later action, built when Lane C
moves Autopilot.

## Python client

```python
analysis = session.analyze(sql, bind=True, names={"tbl": "sales.orders"})
for s in analysis.statements:
    StatementAnalysis.text(sql, s), s.kind, s.effects.mutates, s.objects_with("write")
```

`app/sql_frontend/engine/analysis.py` reads the result into frozen
dataclasses: `effects` is a `PlanEffects` and `target` is the object itself.
It refuses a payload outside the format with `AnalysisFormatError`. A
transport error is a `GatewayFailure`. Nothing falls back to the ANTLR
grammar.

## Engine Port

`EngineSession.analyze(sql, bind=, names=)` (`app/sql_frontend/engine/port.py`)
answers on the caller's own session. `Engine.analyzes_statements` tells a
consumer whether to use it. The LakeSpace engine's session calls the gateway
and renews an expired session as for statements. A StarRocks session raises
`AnalysisUnavailable`, and nothing falls back to the app's grammar. A consumer
branches on that capability, never on the engine's name, and keeps its
current path on StarRocks until the grammar is deleted (W5 step 11).

## Tests

- `lakespace-sql/tests/it/analyze.rs`: effects named and ordered as `PlanEffects`,
  CTEs not objects, `WITH ... DELETE`, DML targets and parameters, DDL,
  security, session and transaction statements, secret flagging, byte spans
  with a multi-byte character.
- `lakespace-gateway/tests/it/flight_sql.rs`: a mixed script over Flight with
  spans, binding, and proof that nothing ran. Also parse and binding errors,
  the not-found wording, a secret not echoed, refused requests, no session,
  and the golden file.
- `backend/tests/unit/test_gateway_analysis.py` and
  `test_gateway_client.py`: the golden file read as typed statements, byte
  spans, errors, refused payloads, and the request sent over Flight.

## Autopilot structural analysis

`AnalyzeAutopilotQuery` accepts one read under the session's active role.
The JSON request has format `lakespace-autopilot-request/1`, the SQL text and,
for replay, the enrolled mapping and sandbox database. The gateway binds the
query and derives its output columns. It returns format `lakespace-autopilot/1`,
a SHA-256 family ID, resolved relations, output ordering keys, grouped aggregate
eligibility and the rewritten SQL when requested. Audit stores the source digest.
The app stores a sample only against the same enrollment revision.

A replay requires a single supported SELECT block with named catalog relations
and deterministic expressions. Each mapped target is a quoted object in the
sandbox. A two-part enrollment target means database and table in the public
schema. Ambiguous mappings fail. An unprovable ordering has null keys, an
unordered result has an empty list, and other results carry zero-based output
indexes. The app checks observed ties before certifying equivalence. Binding
failure and unsupported shapes never invoke the app parser.

## Verified semantic examples

The `VerifySemanticQuery` Flight action binds the compiled and supplied SELECT
in one session under the caller's active role. It compares the logical plans,
including join type and conditions, projection order, predicates, aggregation,
ordering and limits. The action never runs either query. The result discloses
only whether they match. A bind failure produces the same refusal for an absent
source and one the role cannot access. Wildcards, nested queries and sampled
sources are outside this contract.

The request format is `lakespace-verify-semantic/1`, with `expected` and
`supplied` SQL strings. The response format is `lakespace-semantic-verification/1`
with a boolean `equivalent`. Audit records the request digest.

### Worksheet execution

Each parsed statement includes worksheet requirements for destructive confirmation, stage export, the affected-row response and a standalone active-role change. The worksheet checks the whole script before executing any statement. It submits the original UTF-8 text for each admitted span on the same, non-renewing caller session. Session expiry ends the run. A parse failure carries a diagnostic command name drawn from grammar words. Protected commands use the app interface until their typed dispatch contracts land.
