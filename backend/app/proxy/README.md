# LakeSpace MySQL Protocol Proxy

Any MySQL client — the `mysql` CLI, JDBC, a Python driver, dbt — can connect to
LakeSpace on port **4406** and use LakeSpace's `@stage` dialect transparently.

```
mysql --host=127.0.0.1 --port=4406 --user=lakespace_admin --password=... --execute="SELECT * FROM @products.products_new.csv LIMIT 5"
```

## How to run it

**Embedded in the API** (the default). The FastAPI lifespan starts the proxy
whenever `PROXY_ENABLED` is true, so running the backend is enough:

```bash
cd backend
uv run uvicorn app.main:app --host 0.0.0.0 --port 8000
```

**Standalone**, for deployments that split the proxy into its own process
(`docs/arch-07-mysql-proxy.md` shows the compose shape):

```bash
cd backend
PROXY_ENABLED=true uv run python -m app.proxy
```

Standalone mode initialises the system connection pool itself and shuts down
cleanly on `SIGINT`/`SIGTERM`, draining in-flight queries before it exits.

## Configuration

Environment variables (all optional; defaults match the `proxy:` block in
`docker/lakespace.yaml`):

| Variable | Default | Meaning |
|---|---|---|
| `PROXY_ENABLED` | `true` | Start the proxy with the API lifespan |
| `PROXY_HOST` | `0.0.0.0` | Bind address |
| `PROXY_PORT` | `4406` | Bind port |
| `PROXY_MAX_CONNECTIONS` | `100` | Concurrent client limit; connections past it are refused at accept time |
| `PROXY_READ_TIMEOUT` | `300` | Seconds of client silence before the connection is closed |
| `PROXY_MAX_ROWS` | `0` | Largest result set returned for one statement; `0` means no limit. Results stream, so the limit is a policy choice, not a memory bound. A larger result is refused with error 1235, never truncated |

The proxy signs clients in against the user store and runs their statements
on the gateway, as the rest of the backend does.

## What it does

| Statement | Behaviour |
|---|---|
| `SELECT * FROM @stage.file.csv` | Rewritten to `FILES()` with injected credentials, then executed |
| `SELECT ...` / DDL / DML | Executed through `QueryService`, unmodified |
| `UPDATE` / `DELETE` / `TRUNCATE` / `DROP` | Executed directly: a MySQL client has no confirmation exchange, so the statement it sends is the explicit request. The guard, engine authorization and audit still apply |
| `SHOW DATABASES` | Executed, then the legacy system database, `information_schema`, `sys`, `_statistics_` are filtered out |
| `USE <db>` / `USE <catalog>.<db>` / `COM_INIT_DB` | Validated by the engine, then tracked in the proxy's session and re-selected before each statement |
| `USE 'catalog'` / `SET CATALOG <name>` | Executed; the previously selected database is no longer re-selected |
| `SET [SESSION] TRANSACTION ...` | Forwarded; the engine accepts it as a no-op |
| `BEGIN` / `START TRANSACTION` / `COMMIT` / `ROLLBACK` | Forwarded to the client's engine session; see [Transactions](#transactions) |
| `SET autocommit = 0` | Forwarded. StarRocks accepts it and keeps committing each statement, as it does on a direct connection |
| `SET NAMES utf8mb4 [COLLATE utf8mb4_*]` | Acknowledged; the proxy always speaks UTF-8. Other character sets are refused |
| `SET sql_dialect = <not StarRocks>` | Refused with 1235: LakeSpace parses StarRocks SQL only |
| `KILL [QUERY] <id>` | Forwarded. The handshake announces the engine's connection id, so `CONNECTION_ID()` and the id the mysql CLI kills on Ctrl+C name the session that runs this client's statements |
| `SET @var = value` | Tracked in the proxy's session; later `@var` references are substituted before the statement reaches the engine. Never sent to the engine as a `SET` |
| `SET ROLE <role>` | Tracked in the proxy's session and applied to each subsequent query. Refused inside a transaction, as StarRocks does |
| `PREPARE` / `EXECUTE ... USING` / `DEALLOCATE PREPARE` | Kept in the proxy's session; `EXECUTE` binds the values as literals and runs the statement through the same path as a typed one |
| `COM_STMT_PREPARE` / `COM_STMT_EXECUTE` | Binary prepared-statement protocol; see [Prepared statements](#prepared-statements) |
| `COM_FIELD_LIST` | Answered from `SHOW COLUMNS`, for clients that still list columns this way |
| `DROP ROLE ACCOUNTADMIN` / `REVOKE ... ACCOUNTADMIN` | Refused by the guard in `QueryService` |

Every statement goes through `QueryService.execute_statements`, so the
`@stage` → `FILES()` translation, credential injection, the ACCOUNTADMIN guard
and the audit write are the *same code* the HTTP API uses. The proxy adds
transport, session tracking and nothing else.

### Transactions

`BEGIN`, `START TRANSACTION`, `COMMIT` and `ROLLBACK` run on the client's own
engine session. Between `BEGIN` and `COMMIT`/`ROLLBACK` the proxy sends every
statement on that same session and does not re-select the role or database
before it, because StarRocks refuses `SET ROLE` inside a transaction. A
`SET ROLE` sent by the client in that window is refused for the same reason;
`USE` still works. StarRocks decides what a transaction may contain (it
supports `INSERT` into its own tables, for example), and its errors reach the
client unchanged. A failed `BEGIN` leaves the session outside a transaction.

### Prepared statements

`COM_STMT_PREPARE` checks the statement's syntax with the central parser and
answers with the placeholder count; `?` inside strings, quoted names and
comments is not a placeholder. `COM_STMT_EXECUTE` decodes the binary parameter
values, including values sent earlier with `COM_STMT_SEND_LONG_DATA`, binds them
as SQL literals and runs the statement through `QueryService`, so the guard,
stage translation, authorization and audit are the ones a text query gets.
Rows go back in the binary row format. Statement handles live on the proxy
connection and are dropped with `COM_STMT_CLOSE` or when the connection ends.
Cursor fetch (`COM_STMT_FETCH`) is not offered: results are sent in full, which
is what drivers do when they do not request a cursor.

The engine's own prepared protocol is not used because StarRocks 4.1.4 rejects
`INSERT` and unsigned parameter types through it.

A prepared read announces its result columns at prepare time, as MySQL does:
the statement is described through the governed path as
`SELECT * FROM (…) LIMIT 0` (a `SHOW`/`DESCRIBE` is run to learn its columns),
so no rows are read. A statement the caller may not read is refused at prepare
with the engine's error. Clients that bind results at prepare time (DuckDB's
`mysql` scanner, server-side-prepare JDBC) depend on both.

### Notebook connections

A LakeSpace Notebook's DuckDB logs in with a notebook data token
(`access_control/data_tokens.py`) from `NOTEBOOK_SANDBOX_NETWORKS` only: on
StarRocks as a `mysql_native_password` response, on the gateway engine as the
password of the TLS login (`engine_login.open_token_session`). Every
statement on that connection must be read-only (MySQL error 1792 otherwise,
audited), and `START TRANSACTION READ ONLY` is answered by the proxy. The
scanner's catalog queries follow LakeSpace's catalog rule rather than raw
`information_schema` (`notebook_metadata.py`); see
[the notebook architecture](../../../docs/arch-20-lakespace-notebook.md#proxy-compatibility).

### User variables

`SET @x = 1` is stored on the session and `@x` is substituted into later
statements by `session.substitute_user_variables`, which is what drivers and
ORMs (`pymysql`, SQLAlchemy, dbt, MySQL Shell) rely on to keep a value across
queries on one connection. The substitution is a tokenizer, not a regex pass, so
it only rewrites references that are really references:

* `'@x'` inside a string literal is data and is left alone;
* `-- @x` and `/* @x */` are comments and are left alone;
* `@@version` is a system variable and is left to the engine;
* `@stage1.data.csv`, and `@stage1` where the position makes it a stage
  (`FROM`/`JOIN`/`INTO`/`LIST`), are stage references and are left to the dialect
  engine — **even when a session variable has the same name.** On the
  LakeSpace engine the gateway names the stages: when a stored variable's name
  appears, `session.gateway_stage_names` analyses the statement on the
  caller's session without binding, and a name it reports as a stage is left
  alone. The gateway's grammar has no `@name` in an expression, so a statement
  that also uses a variable cannot be analysed; every stored variable is then
  substituted, and a stage read under a variable's name fails at execution.

A reference with no stored value is left verbatim, and the engine answers for an
unset variable in its own way (`NULL`).

Values the engine reports with the `STRING` wire type — `ARRAY`, `MAP`,
`STRUCT`, `JSON` and `LARGEINT` — are not turned into quoted literals, which
would make them `VARCHAR`. The assignment runs on the client's engine session
instead (`SET @a = [1,2,3]`), and later `@a` references are left for the engine,
which resolves them with their original type. The engine's own limits apply
(it refuses `MAP` user variables, for example).

The reference name accepts the same characters `handle_set_statement` does,
`$` included (`[A-Za-z_][\w$]*`). The two must agree: `SET @x$abc = 'V'` stores
the key `x$abc`, so a reader that stopped at `@x` would both splice that value
into the middle of a live token (`SELECT @x$abc` → `SELECT 'V'$abc`) and make
the stored variable unreadable. `$` is common in client-side names such as
`@col$sum`, so this is a real shape rather than a curiosity.

The last rule is decided by the *same* classifier the dialect engine uses
(`parser._classify_at_token`), not by the presence of a dot. A name that is both
a session variable and a stage is ambiguous, and the stage wins: substituting
the variable would rewrite `SELECT * FROM @stage1` into `SELECT * FROM 'CSV_FILE'`
and lose the stage, while leaving it lets the client's stage resolve. An earlier
revision read the stored value first and only checked for a dot afterwards, so
`SET @stage1 = 1; SELECT * FROM @stage1` substituted — the defect fixed here.

### Stage or variable: context decides

`@x` and `@stage1` are spelled the same way, so the dialect engine classifies
each `@name` by **position**, not by the presence of a dot:

* a stage is introduced by `FROM`, `JOIN`, `INTO` or `LIST`, or is written with
  a dotted path or a trailing `/` — `SELECT * FROM @stage1`,
  `LIST FILES @stage1`, `@stage1/`, `@stage1.data.csv`;
* a variable is an expression operand — after an operator, comma or opening
  paren — so `SELECT @x`, `1 + @n` and `SET @my_stage = 1` are all variables,
  including when the name happens to match a stage.

Getting this wrong in either direction is a silent failure: reading `@x` as a
stage breaks `SET @x; SELECT @x`, and reading `@stage1` as a variable sends
`SELECT * FROM @stage1` to the engine untouched. Comments are skipped when the
classification happens, because the engine skips them too.

## Authentication

The proxy signs a client in against the LakeSpace user store, the same check
as the web sign-in, so lockout, audit and timing match
(`engine_login.py`; [USER_STORE.md](../../../docs/architecture/native-engine/USER_STORE.md),
"MySQL proxy sign-in"). It accepts TLS connections only and offers
`caching_sha2_password` with full authentication; a client that does not
upgrade is refused before it sends a credential. A notebook or task sandbox
may sign in with a data token instead of a password. The signed-in client
gets its own gateway session with one active role. There is no StarRocks
relay and no other way in.

## Security notes

* **TLS.** Every connection is TLS; the certificate and key come from
  `PROXY_TLS_CERT_FILE` and `PROXY_TLS_KEY_FILE`, and the proxy does not start
  without them.
* **Credentials never leave the process.** Storage credentials are injected into
  `FILES()` for the engine and redacted everywhere else: the audit row, the
  result set, and engine error messages are all run through
  `redact_sql_credentials` before they reach the client.
* **No password is stored, logged or transmitted by LakeSpace.** See the
  authentication section above.

## Layout

| File | Responsibility |
|---|---|
| `protocol.py` | Wire codec: framing, handshake, OK/ERR/EOF, result sets. No I/O. |
| `auth.py` | The signed-in client's identity (`AuthenticatedUser`). |
| `engine_login.py` | TLS, the user-store sign-in, data tokens and the client's gateway session. |
| `session.py` | Per-connection `SET`/`USE`/database context, statement splitting. |
| `executor.py` | Bridges statements to `QueryService` and results back to the wire. |
| `connection.py` | One client connection, handshake to `COM_QUIT`. |
| `server.py` | Accept loop, connection limit, lifecycle. |
| `__main__.py` | Standalone process entry point. |

## Limitations

* **Write stage globs after a dot (`@stage1.*.csv`).** `/*` opens a SQL block
  comment, so the `mysql` CLI strips `@stage1/*.csv` before sending it. When
  `/*` reaches LakeSpace glued to a stage path, the statement is refused instead of
  reading the stage root.
* **No server-side cursors.** `COM_STMT_FETCH` is refused with 1235; a
  prepared statement's result is sent in full.
* **Sequential per connection.** MySQL's text protocol carries one in-flight
  command per connection; concurrency comes from more connections, bounded by
  `PROXY_MAX_CONNECTIONS`.
* **No connection pooling to StarRocks.** Each client connection holds one
  upstream session. Full pooling and richer session tracking are separate
  roadmap items.
* **`SET @@global.x` is refused** rather than accepted and ignored — a client
  that believes it changed a server-wide setting and did not is worse off than
  one that gets an error.
* **Multi-statement commands answer one result per statement.** Clients that
  negotiate `CLIENT_MULTI_RESULTS` read each result set or OK in order, flagged
  with `SERVER_MORE_RESULTS_EXISTS`; execution stops at the first error, which
  ends the response. A client without multi-results receives the final response
  only. A script is checked as a whole before its first statement runs, so a
  syntax or policy error in a later statement stops it before anything runs.
  `USE`, `SET CATALOG`, `SET ROLE` and user variables inside a script apply to
  the statements after them.
* **Errors keep the engine's number.** An engine failure reaches the client
  with StarRocks' own code (for example 5502 for an unknown table); proxy and
  LakeSpace refusals use 1064, or 1235 for unsupported features.
* **Result sets stream.** Rows are read from the engine and written to the
  client in batches of 1000, so memory stays bounded whatever the result size.
  An engine error after rows were sent ends the result with that error.
* **Stage paths are shown as stages.** `LIST @stage` rows and storage errors
  name `@stage/...`, not the bucket path, and the storage endpoint is replaced
  by `<storage endpoint>`.
* **An unset user variable is passed through, not rejected.** `SELECT @never_set`
  reaches the engine and returns `NULL`, which is what StarRocks itself does.

## Tests

```bash
cd backend
uv run pytest tests/unit/test_mysql_proxy_protocol.py \
              tests/unit/test_mysql_proxy_session.py \
              tests/unit/test_mysql_proxy_executor.py \
              tests/unit/test_mysql_proxy_wire.py \
              tests/unit/test_proxy_engine_login.py \
              tests/unit/test_proxy_token_tls_login.py
```

The unit tests need no engine, no Docker and no network — `protocol.py` is pure
bytes, and the other layers fake their collaborators.

Against a real gateway, CI's gateway jobs run
`tests/integration/test_mysql_gateway_transactions.py`.
