# Statement analysis over Flight (R11)

Status: **stage 1 built, 5 December 2026.** It has the gateway action, the
Python client and the contract tests. The Engine Port exposes it as
`EngineSession.analyze`, on engines whose `analyzes_statements` holds.
Consumers move one at a time (Lane C, W5 R11); the checklist is in
W5_CUTOVER_PLAN.md, "App users of the SQL parser". The first to move is the
Studio assistant's `validate_sql`. Autopilot shapes use
`AnalyzeAutopilotQuery` (below); Autopilot has no query rewrite on LakeSpace,
and its materialized-view candidates become dynamic tables
(W5_CUTOVER_PLAN.md, "Autopilot materialized-view candidates on LakeSpace").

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
| `detail` | Only for statements the app still applies itself on LakeSpace (W5 R11). `user` for `CREATE`, `ALTER` and `DROP USER`: `action` (`create`, `set`, `unset`, `reset_password`, `rename`, `drop`, `other`), `name`, `properties` (upper-case keys, booleans and strings as JSON and anything else as written), `unset`, `if_exists`, `if_not_exists`, `or_replace` and `rename_to`. The app applies these through its user store. `task` for `CREATE TASK`: `name`, `language` (`sql` or `python`), `body` (the SQL statements as the engine prints them, or the Python code), `after`, `when` (`streams` and `connectives`), `properties`, `or_replace` and `if_not_exists`. The app scheduler keeps Python bodies and mixed graphs. `task_alter` for `ALTER TASK`: `action` (`resume`, `suspend`, `set`, `unset`, `add_after`, `remove_after`, `other`), `name`, `if_exists`, `properties`, `unset`, `after` and `resume_after`. `model` for `CREATE MODEL`: `name`, `or_replace`, `if_not_exists`, `properties` and `query` (the training query as the engine prints it); the app trains it after `AuthorizeCreateModel`. In `properties`, a list is a JSON array, `OPTIONS` is a JSON object and `SCHEDULE` is `{"every": "5 MINUTES"}` or `{"cron": ..., "timezone": ...}`. Nothing in it is bound |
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
not parse SQL statements. Autopilot's qualified names, snapshot mapping and
aggregate shapes come from `AnalyzeAutopilotQuery`. A transparent rewrite of
a query onto a dynamic table is a post-cutover item (C in
W5_CUTOVER_PLAN.md, "Autopilot materialized-view candidates on LakeSpace").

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

## Worksheet statements

On an engine whose `analyzes_statements` holds, `QueryService.execute` and
`execute_statements` (`app/modules/query/native.py`) parse nothing in the app.
Each statement is analysed with binding on the caller's gateway session; its
kind and effects decide the destructive confirmation (`confirmation_policy`)
and a stage-write refusal, and fill the result and the audit. The statement
then runs on that same session. A script is split by the app's lexical
splitter (`common/sql_guard.py`), the ACCOUNTADMIN guard runs on each part,
and every part is analysed without binding before the first one runs, so one
confirmation covers the script. Binding waits until each part runs.

The app keeps four intercepts, decided 6 December 2026:

- a `user` detail runs through the user store as the caller
  (`modules/auth/user_ddl.py`), with the Users page's authorization and audit;
  SQL carries no password;
- a task the app scheduler owns (a Python body, `AFTER` an app task, or
  `ALTER`, `DROP` or `EXECUTE TASK` of an app task) is applied through the
  scheduler from the `task` and `task_alter` details
  (`modules/task_orchestration/gateway_ddl.py`), as the caller;
- a `model` detail (`CREATE MODEL ... AS query`) is trained by the app's ML
  engine as the caller (`modules/ml_engine/gateway_models.py`), after the
  gateway's `AuthorizeCreateModel`;
- the app's own ML syntax (`CREATE ML_MODEL`, `ML_PREDICT`, `ML_FORECAST`,
  `ML_MATERIALIZE`), recognised lexically, is refused before analysis with
  `feature_unsupported`, an audit event and a hint to `CREATE MODEL`,
  `TABLE(PREDICT(...))`, `TABLE(FORECAST(...))` or `CREATE TABLE ... AS`
  over them.

Predictions and forecasts run on the gateway: `TABLE(PREDICT(...))` and
`TABLE(FORECAST(...))` ([query.md §2.6](grammar/query.md)) plan the input
as the caller and ask the app's internal ML API
(`modules/ml_engine/engine_api.py`) under the caller's user, role, database
and query ID, as AI functions ask the app's AI API. The query an ML job
reads (training, batch prediction) is analysed with binding on the caller's
session and must be exactly one read; an unanswered check refuses, and the
app grammar parses none of it (`MLEngineService._gateway_read`). The app's ML
syntax stays on StarRocks until step 11.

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

## Semantic expressions

The `AnalyzeExpressions` Flight action reads the metric and field expressions of
a semantic model with the engine's grammar, so the ontology and semantic layer
need no parser of their own. It parses each expression on its own, with the
statement grammar's tokenizer and lexical rules (`!=` is refused, as in a
statement). Nothing is read or bound. The result is the same under any role,
and any signed-in session may ask.

The request format is `lakespace-expressions-request/1`, with `expressions`, a
list of at most 512 strings of at most 16,000 bytes each. The result format is
`lakespace-expressions/1`, with `dialect`, the version of the engine's answers
(`lakespace_sql::expression::DIALECT`, bumped with any change that can change
an answer), and one entry per expression, in order:

- `columns`: every column reference, with its name `parts` as written (without
  quotes), `quoted` for each part, and `start` and `end`, byte offsets into the
  UTF-8 expression (end exclusive). A field after `.` in a variant path and a
  date unit written as a function's first argument (`DATE_ADD(DAY, ...)`) are
  not columns.
- `aggregates`: the outermost aggregate calls, in order. Each has the
  registry's `function` name (a synonym such as `STDDEV` reads as
  `STDDEV_SAMP`), `distinct`, the call's `text` as the engine prints it, the
  indexes of the `columns` it reads, and, for a call with one argument whose top
  level adds or subtracts, that argument's operands as `terms`
  (`SUM(a - b + c)`: `a`, `b`, `c`).
- `whole`: the expression is one aggregate call, inside any parentheses.

An expression that parses but is not a semantic expression is
`{"refused": ...}`: `comment` (a comment or optimizer hint), `subquery`,
`variable` (a placeholder or variable) or `window` (an `OVER` clause). A
syntax error is `{"error": ...}`, in the format of a statement error. A
refusal never echoes the text. A malformed request or too many or too long
expressions is `INVALID_ARGUMENT`. The audit records the body's SHA-256 and the
number of expressions.

`lakespace_sql::expression` holds the analysis, with its unit tests. The golden
file `engine/crates/lakespace-gateway/tests/fixtures/lakespace-expressions-1.json`
is checked by the gateway's unit tests and read by the Python client's
(`backend/tests/unit/test_gateway_expressions.py`). The gateway's Flight test
`analyze_expressions_reads_semantic_expressions_for_a_session` covers a signed-in
session, a malformed request and an unauthenticated one.

## Column references

`AnalyzeStatements` with `"bind": true` and `"references": true` adds
`references` to each query that binds: one entry per table it reads, with the
table's full name and `columns`, the columns of it the query uses in the
select list, a filter, a join, a grouping, an ordering or a subquery, with
`*` expanded. They come from the plan, not from names: the gateway plans the
query as the session's active role, authorizes it as a run would, narrows each
scan to the columns used above it (DataFusion's projection pass) and reads the
scans, before row access and masking policies apply, so a policy's own
columns are never reported (`LakeSpaceSession::column_references`). An output
alias is not a column: `SELECT salary AS name` uses `salary`.

It fails closed. `references` without `bind` is `INVALID_ARGUMENT`. A query
the role may not run carries its binding `error` and no `references`. A query
over a view (whose expansion would name what the view reads) or a stage
carries `references_error` instead of a partial list. A scan the projection
pass does not narrow is reported with every column of its table. The agent's
`table_query` check compares these lists with its bound tables and columns.

The same query carries `functions`: every function the plan calls (scalar,
aggregate and window, and `unnest`) in any clause or subquery, sorted, by its
canonical name, so an alias such as `length` reports the function it stands
for. They are read from the authorized plan before row access and masking
policies apply, so a policy's functions are never reported, and before the
projection pass, so a call whose result is unused still counts. When the
functions cannot all be told, the query carries `functions_error` instead: a
table function in `FROM` (`FLATTEN`, `TABLE(...)` and the like), or a step
the engine adds to the plan, such as an `ASOF JOIN`'s. `table_query` keeps
its approved-function list on LakeSpace (decided by the coordinator, 7
December 2026): role authorization alone would allow AI or external-effect
functions. It checks `functions` against that list and refuses a query with
`functions_error` or without `functions`. The list keeps the StarRocks
spellings of `read_queries._READ_FUNCTIONS`; `read_queries.ENGINE_READ_FUNCTIONS`
holds each one by the name the engine reports (`length` and `char_length` as
`character_length`, `substring` as `substr`, `trim` as `btrim`, `year` and
the other date parts as `date_part`, `date_add` as `lakespace$date_add`), and
`date_sub`, `monthname` and `concat_ws` approve nothing and are left out
on purpose (decided 7 December 2026): LakeSpace has no function under those
names, so an agent's query that writes them fails in the engine. The
read-only window functions the StarRocks grammar let through are approved
by their engine names (`read_queries.ENGINE_WINDOW_FUNCTIONS`: `row_number`,
`rank`, `dense_rank`, `percent_rank`, `cume_dist`, `ntile`, `lag`, `lead`,
`first_value`, `last_value`, `nth_value`), and an approved aggregate used as
a window reports its own name; `unnest` stays refused. The engine's
`TIMESTAMPTZ` session-zone helpers, `lakespace$to_local` and
`lakespace$from_local` (no other form), are approved only with an approved
date function (`read_queries.ENGINE_DATE_FUNCTIONS`). `functions` is a flat
list, so "with" means the same query calls one; the list is read before the
analyzer rule that adds these helpers runs, so today they are not reported.
Tests: the gateway's `analyze.rs` `reference_tests`; the app's
`test_gateway_references_and_audit_text.py`; the gateway end-to-end
`test_table_query_checks_functions_by_the_gateways_canonical_names`, which
asserts the reported names of window, `TIMESTAMPTZ` date and string
functions and one refused function against the gateway binary.

## Literal-free audit text

`lakespace_sql::audit_text::literal_free` gives one statement's text with
every value written `?`: numbers, strings of any quoting, `TRUE`, `FALSE`,
`NULL` and parameters. Comments and whitespace become one space each; a
`GRANT` or `REVOKE` keeps its text up to `TO` or `FROM` and hides the
grantee. These are the rules of the app's display
(`monitoring/audit_projection.py`). It answers nothing ("Statement hidden")
for text over 8,192 bytes, text that is not exactly one statement, a statement
other than a query, `INSERT`, `UPDATE`, `DELETE`, `GRANT`, `REVOKE` or
`EXPLAIN`, one that carries a credential or names a stage, and any token it
does not know whose text holds a quote or a digit.

The `AnalyzeAuditText` Flight action applies it to stored text:
`lakespace-audit-text-request/1` with `statements` (at most 512) answers
`lakespace-audit-text/1` with one text or `null` per statement, in order.
It is syntax only, so the syntax analysis service may ask it, and the audit
records the body's SHA-256 and the number of statements. The gateway's
`statement` audit record also carries `statement_text`, the literal-free text
of the statement it ran, when there is one. Tests: `audit_text.rs` and the
gateway's `reference_tests`.

## Join discovery

The `AnalyzeJoins` Flight action reads the column equalities between named
tables that statements write, so the ontology's join discovery counts joins in
query history without a parser of its own. `FROM a JOIN b ON a.x = b.y` and
`FROM a, b WHERE a.x = b.y` both count. Only an `=` whose two sides are
two-part column references (`q.column`) naming two different tables counts. A
qualifier that names a subquery, a CTE, a stage or a table function does not.
A one-part table name takes the statement's default database as written, with
no lookup; without one it does not count. A three-part name drops its catalog.
Nothing is bound or read, and the answer is the same under any role.

The request format is `lakespace-joins-request/1`, with `statements`, a list of
at most 512 entries of `sql` and an optional `database`, in a body of at most
1 MiB. The result format is `lakespace-joins/1`, with `dialect` (as for
expressions) and one entry per statement, in order: `pairs`, each with
`left_table` and `right_table` (`database.table`) and `left_column` and
`right_column`, or `{"error": ...}` for a statement that does not parse. The
audit records the body's SHA-256 and the number of statements.

`lakespace_sql::joins` holds the analysis, with its unit tests. The gateway's
Flight test `analyze_joins_reads_equalities_between_named_tables` covers a
signed-in session, a statement error and a malformed request. In Python,
`GatewaySession.analyze_joins` batches under the statement and size limits, and
answers a statement that alone exceeds the size limit as a syntax error,
unasked (`app/sql_frontend/engine/joins.py`). `EngineSession.analyze_joins`
raises `AnalysisUnavailable` on StarRocks.

`ontology/evidence/discovery.history_joins` reads the caller's own Query
Autopilot families, filtered to the caller's principal, active role and
security-context version before anything is asked. On the LakeSpace engine it
asks `syntax.analyze_joins`, which uses the syntax analysis service and a
process-wide cache keyed by the dialect, the default database and the text. On
StarRocks, `app/sql_frontend/analysis/joins.py` answers until W5 step 11.
`backend/tests/unit/test_gateway_joins.py` checks the format, batching, the
service and its cache, and history read with the app grammar disabled.

### The syntax analysis service

The app asks as the syntax analysis service principal, `svc_syntax`
(`LAKESPACE_SYNTAX_ANALYSIS_PRINCIPAL`), never as a caller or another service.
It signs in with a `service` assertion with the purpose `syntax_analysis` and
the role `syntax_analysis` (`LAKESPACE_SYNTAX_ANALYSIS_ROLE`), which holds no
privilege. The gateway needs one named active role on every session; this one
grants nothing. On a session of that purpose, the gateway answers only
`AnalyzeExpressions`, `AnalyzeJoins`, `AnalyzeAuditText` and `CloseSession`. It refuses every other Flight and
Spark Connect request with `PERMISSION_DENIED` and an audit record with the
reason `syntax_analysis_only`. The engine bootstrap adds the service to the
operator policy file when the file does not name it. A governance script holds
the roles itself, so it must create the role and grant it to `svc_syntax`, with
no privilege.

Rule: analysis that binds against the catalog (names, types, privileges) uses
the caller's session and never this principal. Decided by the coordinator under
the owner's delegation on 6 December 2026 (W5 R11).

`app/sql_frontend/engine/syntax.py` asks for the expressions this process has
not analysed yet and keeps the answers in a process-wide cache keyed by the
dialect and the text. Sync code reads the cache with `cached_expression`. A new
dialect drops the earlier answers. An expression over 16,000 bytes is a syntax
error without asking. On StarRocks, `analyze_expressions` raises
`AnalysisUnavailable`, with no fallback.

The gateway test `the_syntax_analysis_service_may_only_analyse_syntax` signs in
as that service. It checks that `AnalyzeExpressions` answers, and that a query,
`AnalyzeStatements`, `VerifySemanticQuery` and the metrics are refused and
audited. `backend/tests/unit/test_syntax_analysis_service.py` covers the
principal, purpose and role, the cache and its dialect, and StarRocks.

In Python, `GatewaySession.analyze_expressions` sends the expressions in batches
of 512 and reads the result into `ExpressionAnalysis`
(`app/sql_frontend/engine/expressions.py`); `ExpressionAnalysis.replace_columns`
rewrites column spans in the encoded text. In the Engine Port,
`EngineSession.analyze_expressions` answers where the engine `analyzes_statements`
and raises `AnalysisUnavailable` on StarRocks.

### Consumers

`app/modules/agents/semantic/expressions.py` `parse_expression` returns one
structure for an expression: its columns (character offsets), its outermost
aggregates with their terms, and whether it is one aggregate. Where the engine
`analyzes_statements`, the structure comes from the cached `AnalyzeExpressions`
answer, and the app grammar is not used. Sync code that finds no answer asks
with `syntax.require_expression`, which waits at most 30 seconds. A refused
comment, another refusal and a syntax error read as the semantic layer's
existing errors. On StarRocks the app grammar answers until W5 step 11.
`qualify_expression`, `referenced_datasets`, `ontology/derived.metric_components`
and `ontology/lint.aggregate_columns` read that structure.
`backend/tests/unit/test_semantic_expressions_on_gateway.py` checks them on the
gateway path with the app grammar disabled.

## Local parse paths kept until step 11

Checked against the source on 7 December 2026, after the LakeSpace redesign
branch (#618): every consumer that runs on the LakeSpace engine asks
`analyze`, `AnalyzeExpressions`, `AnalyzeAutopilotQuery`,
`VerifySemanticQuery` or `AnalyzeAuditText`, and no LakeSpace path calls the
app grammar. "Allow for this chat" scopes (`assistant/chat_grants.scopes_as_caller`)
and a task graph's read and write tables (`task_orchestration/router._table_uses`)
ask `analyze` on the caller's session; a statement the engine cannot analyse
is never covered and adds no table. An agent's `table_query`
(`agents/tools/table_query.check_on_engine`) asks `analyze` with `bind` and
`references` on the caller's session and compares each table's database and
table parts and its columns with the binding, and each function it calls
with the approved read-only built-ins by canonical name; a query with no
`references` or no `functions` (a view, a stage, a table function, a step the
engine adds, a refusal, or more than one statement, a write, an external
effect or a credential) is refused. The Audit screen's statement display
(`monitoring/audit_projection.audit_statements`) asks `AnalyzeAuditText` as
the syntax analysis service, hides text over 8,192 bytes or with a credential
without sending it, and hides every statement when the gateway cannot answer.
Each other local parse is kept until the grammar is deleted at W5 step 11 for
one of these reasons.

| Reason | Consumers |
|---|---|
| Behind an engine capability; the LakeSpace branch asks the gateway | Worksheet `execute` and `execute_statements` (`query/service.py`, `analyzes_statements`); assistant SQL check (`validate_sql.py`) and tool policy (`classify_as_caller`); custom tools and agent routes; ML stream reads (`ml_engine/service.py`); join discovery (`ontology/evidence/discovery.py`); semantic expressions and verification (`verifies_semantic_queries`); Dataviz sources and binding (`viz/dataset_service.py`, `studio_publish.py`, `binds_dataset_queries`); MySQL proxy prepare, read checks and stage names (held gateway session); Autopilot shapes, samples and snapshot mapping (`native_structure()`, `analyzes_autopilot`; Lane C owns the rewrites) |
| Only on the app's own StarRocks executor or planner | `streams/sql.py`, `task_orchestration/lowering.py`, `task_orchestration/ddl.py` and `stream_when.compile_when` (LakeSpace task DDL comes from the `task` and `task_alter` details), `query/dialect/`, the destructive-confirmation parse in `sql_pipeline.py` (LakeSpace callers turn the check off or confirm), held worksheet runs and remembered settings (`worksheet_session.py`; a LakeSpace script discards remembered state) |
| StarRocks data or tools that retire with StarRocks | Ranger policy migration tokenizer, AI function UDF comparison (R9), the legacy catalog lineage harvester and drain (sealed before the switch), the Migration Connector's `FILES()` allowance, Autopilot patched-FE acceptance, the `ai_usage.py` lexer (LakeSpace counts `AI_FUNCTION` audit events) |
| R8 | `pipes/definition.py`, `sql.py`, `storage.py`, `views.py`: pipes run on the gateway through `pipes/gateway.py` |
| Only on engines that do not analyse statements | `assistant/chat_grants.call_scopes` (LakeSpace: `scopes_as_caller`), `task_orchestration/router._grammar_table_uses` (LakeSpace: `_gateway_table_uses`), `bound_select.validate_bound_select` for `table_query` (LakeSpace: `check_on_engine`), `monitoring/audit_projection.audit_statement` (LakeSpace: `audit_statements`) |
| Imports a name model or helper only; parses nothing | `agents/resources.py` (the `TableName` model and system schema names; columns come from the engine's catalog provider), `viz/calculated.py` (the backtick quoting helper) |
| Load, not call | The API and the MySQL proxy import the grammar at start through the StarRocks engine adapter and `sql_frontend/parameters.py`; `warm_parser` runs only on StarRocks |

`backend/tests/unit/test_app_parser_users.py` lists every module outside
the parser that imports a parsing entry point, with its gate or reason. A new
importer fails that test until it is recorded there and here.
