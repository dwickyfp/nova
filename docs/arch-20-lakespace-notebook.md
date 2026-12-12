# LakeSpace Notebook

Status: implemented on `feat/nova-notebook` (2026-11-10). Design source: <!-- rebrand-r8: keep (branch and spec names, history) -->
[spec](proposals/nova-notebook-spec.md). Evidence and pinned versions: <!-- rebrand-r8: keep (path of the historical spec) -->
[testing/notebook](testing/notebook/README.md).

A notebook is a Jupyter document in the user's Workspace whose Python and SQL
cells run in a governed, isolated runtime: one OpenSandbox container per active
notebook, a persistent Python kernel, and DuckDB connected natively to LakeSpace.
`con = lakespace.connect()` is that DuckDB with every catalog the user's role
sees attached (LakeSpace, Postgres, Snowflake), and it writes back to LakeSpace tables,
stages and, through governed write-back, Postgres and Snowflake tables.

## Shape

```
Workspaces UI (.ipynb tab) ──REST──► notebooks module ──► Redis queue + per-runtime lease
        ▲ SSE (Last-Event-ID)              │                         │
        └── Redis stream lakespace:nb:ev:<nb>@<person> ◄─┴── notebook runtime worker (lakespace-worker)
                                                    │ OpenSandbox SDK 1.2.0
                                                    ▼
                                  opensandbox-server (compose, only holder of docker.sock)
                                                    │ one container per active runtime
                                                    ▼
          lakespace-notebook-runtime: Jupyter kernel + execd + lakespace_runtime (+ egress sidecar)
      con = lakespace ── ATTACH lakespace, pg_shop, sf_… (TYPE mysql) ──► MySQL proxy :4406
                         one attach per catalog, notebook data token, as the user's role
      con.write / merge_into / put ── request file + stderr marker ──► worker (as the user)
                         LakeSpace: QueryService · stage: stage service · Postgres/Snowflake: write-back
```

| Piece | Owner | Notes |
|---|---|---|
| Document (`.ipynb`) | `backend/app/modules/notebooks/document.py`, `documents.py` | nbformat 4.5; stable cell ids; `metadata.lakespace` holds kind, result name, SQL engine, revision. Outputs are never saved in the file. Stored through `WorkspaceService` (single writer) with revision checks under a Redis lock. |
| Runtime state | `notebooks/runtime/state.py` | Redis only: live runtime hash, notebook → runtime, queues, leases, in-flight executions, cancel flags, events. |
| Worker | `notebooks/runtime/worker.py` | Runs inside `lakespace-worker`. Drains one FIFO queue per runtime under a lease; the only writer of runtime status and execution rows. Idle stop, lifetime cap, reconciliation of orphans and lost sandboxes. |
| Sandbox seam | `notebooks/runtime/provider.py`, `opensandbox_provider.py` | Only the adapter imports the SDK. It reads execd's raw event stream to keep MIME bundles (the pinned SDK keeps only text). |
| Kernel side | `docker/notebook-runtime/lakespace_runtime/` | Bootstrap (DuckDB, `lakespace` attach and the read-only earlier name, display capture), SQL bridge, `{{name}}` references, bounded table previews, variables, package installs. Tested inside the image. |
| Durable rows | `notebooks/repository.py` | `CONFIG_NOTEBOOK_RUNTIMES`, `CONFIG_NOTEBOOK_EXECUTIONS` (written once per execution), `CONFIG_NOTEBOOK_PACKAGES`. Output payloads are objects beside the Workspace (`.notebook-outputs/`). |
| Data tokens | `access_control/data_tokens.py` | Session-bound proxy passwords by purpose (`bi`, `notebook`, `task`). |
| Python tasks | `task_orchestration/python_task.py` | `CREATE TASK … LANGUAGE PYTHON` runs once per task run in its own sandbox from this image, with lakespace and the same write requests ([task manager](08-task-manager.md#script-and-python-tasks)). Its sandboxes (`task-…` runtime ids) are left alone by the notebook reconciler. |
| UI | `frontend/src/features/workspaces/notebook/` | Notebook tab in Workspaces. |
| Astro | `assistant/tools/notebook.py`, `client_capability.py`, `skill_library/notebook.md` | Reads the open notebook, proposes cells (with a title), runs cells and installs packages only with approval. |
| Kernel requests | `notebooks/runtime/rpc.py`, `lakespace_runtime/lakespace.py` | `con.write`, `con.merge_into`, `con.put`: the kernel asks, the worker does it as the user. |
| Write-back | `catalog/writeback.py`, `catalog/sources/writes.py`, `sources/postgres.py`, `sources/snowflake.py` | Governed writes to Postgres and Snowflake catalogs with a separate write credential. |

## Governance

- **Identity.** A runtime reads LakeSpace data as the signed-in user under their
  active role. The worker mints a *notebook data token* bound to the LakeSpace
  session (principal, role, security-context version) **and** to the runtime:
  it stops working when the runtime stops, the role changes, or the session
  ends. The proxy re-checks the binding before every command. On the gateway
  engine the proxy takes TLS logins only: the credential file also carries
  the certificate to trust, and DuckDB attaches with `SSL_MODE 'verify_ca'`
  (see [the user store](architecture/native-engine/USER_STORE.md#mysql-proxy-sign-in)).
- **Writes run as written.** A notebook token only logs in from
  `NOTEBOOK_SANDBOX_NETWORKS`. Running a cell is the request, as with any SQL
  client: what the role may change is the gateway's decision from the policy
  store, the SQL guard and
  `ACCOUNTADMIN` protections apply, and every statement is audited. Astro still
  needs the person's approval to run a cell.
- **Transactions.** DuckDB opens a transaction around writes. The proxy
  answers `START TRANSACTION`/`COMMIT`/`ROLLBACK` on a notebook connection
  itself and each statement commits as it runs (a `ROLLBACK` undoes nothing).
  This began because StarRocks explicit transactions refused DDL and MERGE;
  the proxy still behaves this way on the LakeSpace gateway.
- **No secret in the sandbox environment.** The Jupyter token is the only
  environment value. The data token travels in a one-time file the kernel reads
  and deletes; DuckDB redacts it in `duckdb_secrets()`. User code can still read
  its own kernel's memory — the token is the user's own, read-only identity,
  which is why enforcement lives in the proxy and the gateway, not in the kernel.
- **Role changes.** Before each run the worker compares the run's session and
  role with the runtime's token and re-attaches `lakespace` when they differ or the
  token passed half its lifetime.
- **Network.** Sandboxes run with egress deny-by-default (`dns+nft`): only the
  proxy's IP and port are open; the package index is opened for the duration of
  an approved install and closed after.
- **Isolation.** One container per runtime, non-root user, no Docker socket, no
  host binds, capability drop and `no_new_privileges` from the OpenSandbox
  server. On macOS this is Docker `runc` isolation — suitable for development
  and trusted users, not hostile tenants (see Limits).
- **Audit.** Runtime start/stop, every execution (source revision, not source),
  package installs, notebook proxy logins refused and statements refused.
- **Kernel names.** `db`, `duckdb` and `lakespace` are in every kernel; the
  image pins `pytz`, which DuckDB needs for TIMESTAMP WITH TIME ZONE values.
- **Shared notebooks.** A notebook in a shared workspace (see below) is one
  file, but each person who runs it gets their own runtime, queue, events and
  results: runtime keys are per notebook *and* person
  (`state.channel(notebook_id, username)`, a hash of the username). Nobody runs
  under another person's identity or sees their outputs. A person who may only
  view the workspace can still run the notebook under their own role; their
  runs leave no files in the workspace.

## Shared workspaces

The Workspaces sidebar is a file tree (`frontend/src/features/workspaces/explorer/`,
built on the AI Elements File Tree pattern in `components/ai-elements/file-tree.tsx`).
Its first root is **Personal Workspace**, the person's own files. Below it are
the shared workspaces they own or that are shared with one of their roles.

- **Storage.** A shared workspace is a namespace `~ws/<id>` in
  `CONFIG_WORKSPACE_ENTRIES.user_name`, so files, versions, notebooks and
  outputs reuse `WorkspaceService` unchanged. `CONFIG_WORKSPACES` holds its
  name and owner; `CONFIG_WORKSPACE_SHARES` holds role grants (`view` or
  `edit`).
- **Access.** `workspaces/spaces.py` (`SpaceService`) resolves every request:
  the owner manages it; a person sees it when **any** role assigned to them
  has a share (not only the active role), and gets the strongest permission
  among those roles. No access answers "not found"; a viewer who tries to
  change something gets 403. Only the owner shares, renames or deletes it.
  Roles offered for sharing are validated against the engine's roles.
- **Sharing is files only.** Queries and notebooks still run as the person
  who runs them, under their own active role; the gateway's policy store
  decides what data they see. The audit actor of a change in a shared workspace is the person
  (`workspaces/actor.py`), not the namespace.
- **UI.** The split button creates a SQL file (main half) or, from its menu, a
  notebook, a folder or a shared workspace, in the place last selected in the
  tree. Right-click (or the row's ⋯) opens create, rename, move, delete and,
  on a shared workspace the person owns, Share with roles. Files in a
  view-only workspace open read-only; notebooks there can be run but not
  edited.

## Catalogs and writes (lakespace)

- **Attaches.** At runtime start the worker lists the catalogs the role sees
  (`SHOW CATALOGS` as the user) and checks each external one
  (`SHOW DATABASES FROM <catalog>`, 20 s). The kernel attaches every catalog
  that answers, under its LakeSpace name (`lakespace` for `default_catalog`), each with
  the handshake database `<catalog>.`. A catalog that does not answer is
  listed in `con.catalogs()` with its error and not attached: DuckDB reads
  every attached catalog's schemas when it lists any, so one broken catalog
  would otherwise break them all. LakeSpace's tables are also attached
  read-only as `nova`, the name before R7d, so saved notebooks that read <!-- rebrand-r8: keep (the read-only earlier name old notebooks read) -->
  `nova.<database>.<table>` keep running; R8 decides when that name goes.
- **LakeSpace tables.** Plain DuckDB SQL writes through the attach
  (`INSERT INTO lakespace.db.t …`, `CREATE TABLE lakespace.db.t AS …`). `con.write` and
  `con.merge_into` hand larger data to the worker, which writes it as the user
  through QueryService: batched `INSERT` / `INSERT OVERWRITE`, and LakeSpace's
  `MERGE INTO` (primary-key tables) with a literal source, values rendered by
  the proxy's escaping `sql_literal`.
- **LakeSpace not attached.** When the runtime has no credential (no
  `NOTEBOOK_PROXY_ADDRESS`, no proxy CA, an ended session) or the kernel's
  attach fails, the runtime menu says why (`worker.NOT_SET_UP`,
  `NOT_REACHABLE`, `SIGN_IN_AGAIN`) and the kernel's raw attach error goes to
  the worker log only. A SQL cell or a `lakespace.connect()` call that names
  `lakespace` then fails with `LakeSpaceUnavailable` / `LakeSpaceError` and
  one plain message instead of DuckDB's catalog or binder error
  (UI QA 2026-12-11, D5).
- **Stages.** `con.put(data, "@stage/path/file.parquet|csv|json")` (or a local
  file) — the worker resolves the stage like SQL does, checks
  `check_stage_access(..., "write")` for the role, uploads through the stage
  service and audits (`notebook_put`).
- **Postgres and Snowflake.** A DuckDB write through a Postgres or Snowflake
  catalog attach is refused by the proxy with a pointer (the rule dates from
  StarRocks 4.1.4 JDBC catalogs, which refused every write), and `con.write` /
  `con.merge_into` go to **write-back** (`catalog/writeback.py`):
  1. The policy store first: `role_allows` reads the active role's effective
     access for the exact `catalog.schema.table` and action (INSERT to append;
     INSERT and UPDATE to merge; DELETE to overwrite or delete matches);
     anything that cannot be answered is a refusal.
  2. A separate **write credential** on the connection (security admin,
     Catalog → Connections → Notebook writes, stored encrypted in
     `lakespace_meta.catalog_connection_write_credentials`). The engine's catalog keeps its
     read credential. Without one, writes are refused.
  3. One transaction on the source: rows load into a session table (Postgres
     `COPY`, Snowflake bound inserts), then append, overwrite (delete and
     insert) or `MERGE` (Postgres 15+). Identifiers are quoted by the driver,
     values never spliced; duplicate keys refuse the merge.
  4. Audited (`catalog_writeback`) with row counts; driver errors are masked
     (the write credential's values and credential-shaped text removed).
- **Requests.** The kernel writes the data and a request file under
  `/tmp/lakespace/rpc/` and prints one stderr marker; the worker reading the cell's
  output strips it, does the request as the runtime's user (session re-checked)
  and writes the result file the kernel waits for. A request carries no
  identity, so a forged one is the user asking for their own rights.
  Limits: `NOTEBOOK_WRITE_MAX_ROWS` (1 M) and `NOTEBOOK_WRITE_MAX_BYTES`
  (200 MB) per request.

## Execution

1. The UI saves pending edits, then `POST /notebooks/{id}/executions` with the
   saved revision. The server freezes each cell's source from the document
   (never from the request) and queues one job per code cell.
2. The worker holding the runtime's lease runs, per cell: a trusted
   `begin` (start display capture), the cell (Python as is; SQL through
   `run_sql`), then `end` (captured displays and variables). stdout/stderr
   stream live as `cell.output` events.
3. Cancel sets a flag; the worker interrupts the kernel through execd. A cell
   past `NOTEBOOK_CELL_TIMEOUT_SECONDS` is interrupted, and a kernel that does
   not stop within the grace period is restarted (generation + 1).
4. The finished execution is one row plus one output object; the tab gets
   `cell.finished`. A reload reads the latest execution per cell and anything
   still in flight, then resumes the event stream — nothing re-runs.

SQL cells run in the kernel's DuckDB, with local files, every attached
catalog (filter pushdown through each attach) and `{{name}}` references to
earlier results or Python values (scalars bind as parameters, frames register
under generated names; nothing is spliced as text). LakeSpace-only SQL (stage
reads, LakeSpace functions) runs through `con.lakespace(sql)`. Notebooks saved with the
earlier per-cell engine choice keep running: an `engine: nova` cell still <!-- rebrand-r8: keep (engine value of notebooks saved before) -->
sends its statement to LakeSpace, and the cell offers to move to DuckDB.

A named SQL result is a lazy DuckDB relation in Python. Previews are bounded
(`NOTEBOOK_PREVIEW_ROWS`), never counted with an extra query.

## Proxy compatibility

DuckDB's `mysql` scanner needed these proxy changes:

- `COM_STMT_PREPARE` announces a query's columns, described through the
  governed pipeline as `SELECT * FROM (…) LIMIT 0` (`SHOW`/`DESCRIBE` are run
  to learn theirs). A statement the caller may not read is refused at prepare
  with the engine's own error, as a MySQL server does.
- `START TRANSACTION READ ONLY` is answered by the proxy (writes refused until
  `COMMIT`/`ROLLBACK`).
- On a notebook connection, the scanner's four catalog queries
  (`app/proxy/notebook_metadata.py`) follow LakeSpace's catalog rule instead of raw
  `information_schema`, which the engine can refuse to a role that may still read
  its own tables: schemas come from `SHOW DATABASES` (hidden databases
  removed); columns from the scanner's own query, or `SHOW FULL COLUMNS` per
  table when that is refused; indexes and size are answered locally.
- Binary columns (`VARBINARY`, BLOB) carry `BINARY_FLAG` (and `BLOB_FLAG`) as a
  MySQL server sends them; without it the scanner reads them as VARCHAR and
  refuses bytes that are not UTF-8.
- The scanner pushes timestamps down as `TIMESTAMP '...'`. LakeSpace's grammar
  accepts that literal and the native planner lowers it to `DATETIME '...'`,
  the engine's spelling (`app/sql_frontend/literals.py`).

## Packages and files

- Packages: allowlist (`NOTEBOOK_PACKAGE_ALLOWLIST`), installed with the kernel's
  own interpreter (`pip --user`), committed to the manifest only after a
  successful install and import, restored on every start. Removing a package
  takes effect on the next start.
- Files: uploads go to the notebook's Workspace folder (`data/`, `src/` for
  Python) with type, size and content checks; the folder is copied into
  `/workspace` at start and on upload. Files the code writes to
  `/workspace/outputs` are copied back when the runtime stops.

A worked example, `docs/examples/lakespace-tour.ipynb`, reads LakeSpace, Postgres
and Snowflake in one notebook, unions and aggregates them, upserts the result
into a LakeSpace primary-key table (created with `CALL mysql_execute('lakespace', ...)`)
and a Postgres table, and checks both match. Upserting again updates the same
rows.

## Astro and Dataviz

- The notebook registers the `workspace.notebook` surface: the open notebook,
  the selected cell, its last run and the runtime. Astro reads it with
  `notebook_context`, proposes cells through `notebook.propose_cell` (the
  person accepts, accepts and runs, or dismisses a diff), and runs a cell or
  adds a package only after approval each time.
- **Add to Dataviz** is offered for a SQL cell that reads only attached LakeSpace
  catalogs (no local files, Python values or `{{refs}}`). The kernel lists the
  tables the query reads (`duckdb.get_table_names`), rewrites the `lakespace`
  qualifier (or the earlier `nova`) to `default_catalog` with DuckDB's tokenizer, and the worker checks <!-- rebrand-r8: keep (the earlier qualifier old notebooks use) -->
  the statement in LakeSpace as the user (`SELECT * FROM (…) LIMIT 0`); only then
  does the table carry `lakespace_sql`. The Dataviz resolver (`thread_id`
  `notebook:<id>`) uses it when the cell is unchanged since the run and the
  role is the same. Other results report `NO_PROVENANCE`.

## The notebook page

- Cells are frameless: the active cell shows a thin accent on its left, the
  toolbar (run, move up, move down, more) shows on hover and stays on the
  active, running or failed cell. Code sits on a grey Monaco surface with line
  numbers; a static preview with the same gutter shows until a cell is edited.
- Each cell can have a title (`metadata.lakespace.title`, not part of what runs);
  titles feed the Outline in the side panel. A SQL cell's result name sits
  under it as `→ name`.
- Moves: drag handle, the toolbar, Ctrl/⌘+Shift+↑/↓, or the handle's arrow
  keys.
- Outputs: images, tables (Table/Chart), Markdown. HTML runs in a sandboxed
  frame with an opaque origin and a policy that loads nothing from the
  network; HTML that carries scripts (PyGWalker, plotly) may run its own inline
  scripts in that frame. The kernel shows `pygwalker.walk(df)` as its
  self-contained HTML and sets plotly to embed plotly.js. Libraries that load
  their code from a CDN (altair, bokeh, folium) do not render.

## Configuration

`backend/app/core/config.py`, section "LakeSpace Notebook runtimes". The required
deployment values are `OPENSANDBOX_API_KEY` (same as the server's
`LAKESPACE_OPENSANDBOX_API_KEY`) and `NOTEBOOK_PROXY_ADDRESS` (how a sandbox reaches
the proxy, as an IP). The rest are limits with bounded defaults: 3 runtimes,
2 per user, 1 CPU / 1 GiB each, 20 min idle stop, 4 h lifetime, 5 min per
cell. Without `OPENSANDBOX_API_KEY` notebooks open and edit, and starting a
runtime says runtimes are not set up.

## Limits and deferred work

- macOS Docker (`runc`) is not hostile-tenant isolation; production on Linux
  should validate gVisor or Kata with DuckDB, Arrow and pip.
- Notebooks are per user, like Workspace files: no sharing, viewer or runner
  roles yet.
- Notebook writes autocommit per statement; a write-back call is one
  transaction on the source, a LakeSpace `con.write` of many batches is not.
- Write-back needs the backend to reach the source's host. A host-run dev
  backend cannot reach compose-only hosts (the `catalog-test-postgres`
  fixture); the containerised backend can.
- Altair, bokeh and folium need CDN scripts, which output frames do not load.
- Not built: terminal, scratchpad, dependency graph, run descendants, Git,
  HTML export, Plotly rendering (Plotly figures show as their text form; use
  matplotlib), server-side filter/sort over a live result, real-time
  co-editing, an approval workflow for packages outside the allowlist,
  standalone `python main.py` bootstrap.
- External catalogs are reached through LakeSpace-engine SQL; the DuckDB `lakespace`
  attach lists the default catalog.
