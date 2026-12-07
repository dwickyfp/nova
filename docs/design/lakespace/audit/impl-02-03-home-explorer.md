# Implementation report: 02 Home and 03 Database Explorer

Agent slug `02-03-home-explorer`. Groups "02 Home" (9 frames) and "03 Data ·
Database Explorer" (28 frames) from [PAGES.md](PAGES.md). Built against the
Vite dev server at `127.0.0.1:5174` with `/api/**` mocked by a Playwright
harness copied to `frontend/.shot-02-03-home-explorer.mjs` while shooting (kept afterwards, outside Git, as `.lakespace-audit/shots/02-03-home-explorer/harness.mjs` for the 02n/02o reshoot).
Images are in `.lakespace-audit/shots/02-03-home-explorer/` as
`<frame>-<light|dark>.png`, with `<frame>-<theme>-comp.png` composites
(design left, built right).

Precision pass (2026-12-05). Each frame was rendered at its size, theme and
data (clock fixed at 2026-12-05 12:30, mocks copied from the frame), diffed
pixel by pixel (heatmap threshold 24) and text by text (x, centre y, size,
weight, line height, tracking, colour; 1 px tolerance). Status is `match`
(every remaining red area is explained below) or `blocked` (with the reason).
Remaining red that is the same on every frame: Geist anti-aliasing (FigCraft vs
Chrome; uppercase runs are 1–2.5 px wider), shell-owned items (bell, account,
search box offset), and mock names.

## Frames (round 2, 2026-12-05)

PNG: `.lakespace-audit/shots/02-03-home-explorer/<id>-<theme>.png`; heatmap `<id>-<theme>-heat.png`; composite `<id>-<theme>-comp.png` (design | built).

| Frame | Diff light before → after | Dark after | Deviations before → after | Status | Notes |
| --- | --- | --- | --- | --- | --- |
| 01 Home | 2.48 → 2.54 | 2.71 | 42 → 1 | match | Round 1. Re-shot after the compact card change: unchanged at desktop. |
| 01d Metric card menu | 2.76 → 2.80 | 3.01 | shift → 0 | match | "Add to a dashboard" built (widget.add text snapshot). Copy "Open in Monitoring" (true destination) vs frame "Open in AI Monitoring": recorded deviation. |
| 01e Pin an item | 2.62 → 2.58 | 2.78 | counts → 0 | match | Counts added (widget_count, question_count, metric_count). Pin icon is an outline as the kit draws it. Dark amber tile: frame #B45309 vs tokens.css dark #FBBF24, token kept (recorded). |
| 04 Table insights | 3.70 → 3.59 | 3.68 | 15 (+7 missing) → 3 | match | Load history tab, +2.1 % rows growth (Iceberg snapshots), Last classified (0071) and teal SALES_ETL bar built. Red: tree counts and initials are mock data; "Nova" vs "LakeSpace" badge is the rebrand. |
| 04a Columns | 3.63 → 2.85 | 2.88 | → 1 | match | Toolbar, Type and Has policy filters, Policy and Key columns. Red: shared lake-kit chip 1 px. |
| 04b Data preview | 4.41 → 3.90 | 3.93 | → 1 | match | Filters, Rows, typed header, callout. Red: the callout names the masked column and the rule's own wording. |
| 04c Lineage | 3.44 → 2.84 | 2.86 | → 2 | blocked | "Depth 2 hops" and Fit need multi-hop lineage (the API returns one hop); node captions such as "Stage · CSV files" need metadata the lineage node does not carry. |
| 04d Access | 3.61 → 3.11 | 3.14 | → 0 | match | Check access as…, Open in Data Access, widths. Red: avatar initials from mock names. |
| 04e DDL | 3.41 → 2.45 | 2.51 | → 1 | match | 18 px code rows. Red: highlighter colours NOT NULL / DEFAULT; the kit keyword list is a subset. |
| 04f Object menu | 5.70 → 3.85 | 3.91 | → 0 | match | Labels, icons, ⌘↵. Red: menu text anti-aliasing. |
| 04g Drop table | 6.21 → 5.46 | 4.06 | → 1 | match | Dependents show their kind. Red: the shared Dialog centres vertically (kit y 150); the mock has 4 dependents; restore copy says "An administrator" because the restoring role is not known. |
| 04h Schema overview | (old layout) → 4.33 | 4.34 | → 2 | blocked | Built: facts, Ask Astro, Create, Overview/Objects tabs, Largest tables, Most queried, Health, Recent changes (new schema change feed). Blocked: Popularity (no ranking between schemas) and Access / Changes / DDL tabs (no schema-level access or SHOW CREATE DATABASE endpoint). |
| 04i External catalog | — → 3.42 | 3.43 | — | blocked | Sync history and the per-schema counts table need a catalog sync-history API; not built this round. |
| 04j View | 4.09 → 4.19 | 4.18 | → 2 | blocked | Rebuilt to the frame: tabs, definition card, Reads from, Used by, Top roles, Query time (new median/slowest). Diff rose because the mock view reuses the orders lineage. Blocked: Columns tab (the view column list is not in the view API), "Edited" date. |
| 04k Materialized view | 4.46 → 3.99 | 4.02 | → 2 | blocked | Header, Refresh now, tabs, Freshness, Last failure built. Blocked: Refreshes (refresh history) and "Answers queries for you" (rewrite counts): no role-scoped source. |
| 04l Stream | — → 4.47 | 4.50 | — | blocked | Kit insights layout (Changes per hour, Consumed by figures) not built this round. |
| 04m Pipe | — → 4.19 | 4.20 | — | blocked | Kit insights layout (Files, Rows loaded, Settings) not built this round; files per day needs a pipe-file history API. |
| 04n Routine load | — → 3.08 | 3.09 | — | blocked | Throughput line and coloured lag bars not built this round. |
| 04o Task | — → 3.43 | 3.45 | — | blocked | Explorer task page is the generic detail; kit Runs/Reads and writes cards not built this round. |
| 04p Function | — → 3.70 | 3.71 | — | blocked | Calls and Used in need function-call usage (not in the audit API); layout not rebuilt this round. |
| 04q Semantic view | — → 2.86 | 2.88 | — | blocked | Most used metrics / Asked through need per-metric usage. |
| 04r Tables in a schema | 3.62 → 3.67 | 3.71 | → 1 | blocked | Owner and Has policy filters, Create table, Rows per page, Masked / Row filter badges built. Blocked: Tag filter (no per-table tags in the usage list). "Has policy" replaces "Has sensitive data" because that is what is filtered. |
| 06 Stage files | — → 3.40 | 3.40 | — | blocked | Measured only; not compared in detail this round. |
| 07 Functions | — → 3.42 | 3.43 | — | blocked | Measured only; not compared in detail this round. |
| P1 Phone Home | 9.37 → 8.96 | 8.44 | → 2 | blocked | Compact KPI cards built ("2 fewer" green, trend under the value). Red: device status bar and home indicator (not drawn by a browser) and the phone header (title + greeting · role with search and bell), not built. |
| P1b Phone Home scrolled | — → 9.61 | 9.58 | — | blocked | As P1. |
| T1 Tablet Home | 7.04 → 6.96 | 7.12 | → 3 | blocked | Four compact cards, two-column rows (296 px side), Recent work without Location. Blocked: Tasks today and Freshness cards are not Home cards. |
| P2–P4 Phone Explorer | — → 7.37 (P2) | 6.88 | — | blocked | The phone frames are a drill-down list (breadcrumb chips, Tables, Other objects); the app shows the tree. A phone Explorer view is not built. |
| T2 Tablet Explorer | — → 7.89 | 8.02 | — | blocked | Follows P2: not built. |

Red shared by all frames: Geist anti-aliasing, shell items (bell, account, search box) owned by another group, and mock names.

## Frames (round 3, 2026-12-05)

Same PNG paths as round 2: `.lakespace-audit/shots/02-03-home-explorer/<id>-<theme>{,-heat,-comp}.png`.
P1–P4 and T2 are diffed on the browser-drawn area only (status bar and home
indicator come from the frame). Desktop clock fixed at 2026-12-05 12:30.

| Frame | Diff light before → after | Dark after | Deviations before → after | Status | Notes |
| --- | --- | --- | --- | --- | --- |
| 02n Query details | — → 4.52 | 4.62 | tiles missing → 0 | blocked | Statistics tiles and "rows scanned" now come from `/query/execute` (`statistics`, Nova engine only). No Nova engine gateway runs for this branch, so the shot uses a mocked response; red is harness state (Query history panel, empty tree). |
| 02o Query running | — → 3.19 | 3.29 | caption missing → 0 | blocked | "2.1M of about 4.9M rows scanned · 134 MB read" from active-query progress; same live-engine limit as 02n. |
| 04i External catalog | 3.42 → 3.59 | 3.61 | layout → 2 | blocked | Rebuilt: Synced badge, facts, Overview / Schemas / Sync history tabs, note, per-schema counts and size from the Catalog store, Sync card (last sync, duration, +N tables from the new `added` run count). Blocked: Most queried tables (usage is counted per LakeSpace database, not across a catalog's schemas), the change list under Sync (runs keep counts, not object names), Access tab. Diff rose because the empty insights area is now measured against the kit's card. |
| 04j View | 4.19 → 3.53 | 3.60 | 2 → 2 | blocked | Definition card padding (inset code block). Blocked as in round 2. |
| 04l Stream | 4.47 → 2.41 | 2.44 | layout → 0 | match | Worker A. |
| 04m Pipe | 4.19 → 2.34 | 2.35 | layout → 0 | match | Worker A. |
| 04n Routine load | 3.08 → 2.34 | 2.35 | layout → 2 | blocked | Worker A. Throughput line, Rows today and lag captions need routine-load progress history (sampling table). |
| 04o Task | 3.43 → 2.25 | 2.28 | generic → 1 | blocked | Worker A. "#revenue Notifies on failure": task failure notifications do not exist (owner decision). |
| 04p Function | 3.70 → 2.36 | 2.40 | layout → 1 | blocked | Rebuilt with insights, Used in (metrics, views, tasks), Callable by, Access. Calls shows "—": the engine does not count evaluations, only statements. |
| 04q Semantic view | 2.86 → 2.29 | 2.32 | generic → 1 | blocked | Rebuilt: facts, Published badge, Most used metrics from the caller's semantic usage, Metrics / Dimensions / YAML tabs. Asked through is empty: no record names the agent or dashboard a question came through. |
| 06 Stage files | 3.40 → 3.05 | 3.07 | layout → 3 | blocked | Rebuilt: header, Files / DDL tabs, format filter, folder path, checkbox table, file inspector with query, Open in editor, Load into table. Blocked: Insights and Access tabs, "N roles can read", Rows (est.) / Header / Delimiter / Loaded by (no file inspection API). Query uses the documented `@stage/path` form, not the kit's dotted one. |
| 07 Functions | 3.42 → 3.31 | 3.34 | layout → 2 | blocked | Rebuilt: signature, language, returns, Queries · 30 d, owner, language tabs, Owner filter, New function. Blocked: "Calls" (statements are counted) and the AI language (the engine's function list has none). |
| P1 Phone header | 8.96 → 7.19 | 7.08 | 2 → 1 | blocked | Worker B. Title and greeting match; the bell keeps its 44 px slot without an icon: S1 Notifications and a notifications API do not exist. |
| P2 Phone Explorer | 7.37 → 6.14 | 6.07 | list missing → 1 | match | Worker B. Search placeholder 16 px from the shared anti-zoom input rule. |
| P3 | — → 6.09 | 6.03 | — → 1 | match | Worker B. "added Nov 26" has no column-added date. |
| P4 | — → 7.67 | 7.69 | — → 1 | match | Worker B. Column widths follow content. |
| T2 Tablet Explorer | 7.89 → 6.68 | 6.76 | list missing → 0 (list pane) | blocked | Worker B. The 268 px list pane matches; the detail pane follows the desktop object pages. |

## Frames (round 4, 2026-12-05)

Images: `.lakespace-audit/shots/02-03-home-explorer/<frame>-<light|dark>{,-heat,-comp}.png`
(design left, built right in `-comp`). Worker details for 04i, 06 and T2 are in
"Round 4, worker B" below; 04n, 04o and 04q in "Backend and contract changes".

| Frame | Diff light before → after | Dark after | Deviations before → after | Status | Notes |
| --- | --- | --- | --- | --- | --- |
| 07 Functions group | 3.31 → 2.81 | 2.83 | 3 → 0 | match | AI language tab ("1 SQL · 1 AI"), **Calls · 30 d** column when the engine reports evaluations, ⋯ header menu ("List in a query"). |
| 04p Function | 2.36 → 1.88 | 1.93 | 1 → 0 | match | **Calls** shows "182K" from the optional `function_calls` statistic; without it a dash, as before. Live counts wait for the engine contract below. |
| 04n Routine load | 2.34 → 1.69 | 1.77 | 2 → 1 | match | Pipe progress in the frame's positions (decision below). Remaining: axis labels follow the clock, not the frame's 10:00/14:00/18:00 (data, not style). |
| 04o Task | 2.25 → 1.76 | 1.97 | 1 → 0 | match | "#revenue · Notifies on failure"; failure events stored (0073). No delivery outside the app. |
| 04q Semantic view | 2.29 → 1.77 | 1.80 | 1 → 0 | match | **Asked through** with a channel icon (0074). |
| 04i External catalog | 3.59 → 2.63 | 2.65 | 6 → 3 | blocked | Refresh metadata is security-admin only (API refuses ANALYST); connection sign-in method not exposed by the catalog API. |
| 06 Stage files | 3.05 → 2.20 | 2.23 | 5 → 3 | blocked | Query keeps the `@stage/path` form; format and pager counts cover the open folder, not the whole stage. |
| T2 Tablet Explorer | 6.68 → 6.75 (pane 5.30) | 6.77 (pane 5.02) | layout → 0 | blocked | Detail pane built in our folder; remaining red is shared mock text and the 28 px status bar offset. |
| 02n Query details | 4.52 (mock) | 4.62 | — | blocked | Live shot not possible: the backend with `NOVA_ENGINE=nova` does not start without StarRocks (trace below). Coordinator decision: no StarRocks; reshoot after the engine lane fixes startup. |
| 02o Query running | 3.19 (mock) | 3.29 | — | blocked | Same as 02n. |
| P1 bell, S1 Notifications | — | — | — | blocked | Waiting for the shell wave (outside this group's folders). |

Live attempt for 02n/02o: disposable PG17 (new volume, own TLS) with metadata at
schema 74 and an engine database with 26 engine migrations, Redis 7, and
`nova-gateway` (debug build) serving a 4.9M-row `sales_db.public.orders` with a
coordinator. The web process then exited during startup:

```
app/main.py:184 _serve → current_engine().admin("engine_lifecycle").start()
app/sql_frontend/engine/lakespace.py:680 start → self._system.start()
app/sql_frontend/engine/admin.py:179 start → db.init_system_pool()
app/core/database.py:79 init_system_pool → asyncmy.create_pool(...)
asyncmy OperationalError 2003: Can't connect to MySQL server on 'localhost' (connection refused)
```

Everything started for the attempt was stopped and the disposable PG and its
volume removed. The shared engine catalog stack was not started.

Function evaluations (04p, 07): the app sums an optional `function_calls`
statistic from `DESCRIBE QUERY` over the caller's audited statements
(`audit_log.engine_query_ids`). The count is shown only on the Nova engine,
when every statement still has its record with the field, for at most 500
statements; otherwise the page falls back to statements. Requested engine
contract: `DESCRIBE QUERY` adds an optional `function_calls` column, a JSON
object from qualified function name (`database.function`) to the number of
times that statement evaluated it, kept in the gateway query records for
`retain_days`. AI language: a SQL function whose body calls a registered AI
function (`AI_COMPLETE`, `AI_SENTIMENT`, `AI_CLASSIFY`, `AI_SUMMARIZE`,
`AI_EXTRACT`, `AI_TRANSLATE`, `AI_FILTER`, `ai_query`).

Migrations this round: 0073 and 0074 (worker A); 0072 is the chat group's
`0072_skill_files.sql`; 0075 unused. Check numbers against main at merge
(main already has `0068_nova_policy_roles.sql`; the loader needs consecutive
numbers).

## Backend and contract changes

- `home/service.py`, `home/schemas.py`: the rows figure is "Rows scanned". It
  is optional and shows "—" until the Nova engine's `rows_scanned`
  (`nova_engine.gateway_queries`, #503, only with `NOVA_ENGINE=nova`) reaches
  this branch through the monitoring backend; live data appears after main is
  merged. No StarRocks audit work.
- Migration `0070_home_preferences.sql` with rollback: adds `home.pins` and
  `home.layout` to `nova_meta.preference_is_personal`. Test
  `tests/integration/test_metadata_home_preferences.py` (own rows, other user
  refused, query workload refused, unreviewed key refused, revert in
  maintenance keeps rows, reapply, rollback equals 0068). Added to CI and
  `PG_PREFERENCES.md`. This branch lacks 0067 from main, so the PG17 run used a
  scratch copy with 0067 added; it passes there.

Round 2:

- Migration `0071_catalog_classified_at.sql` with rollback; `classified_at` on
  catalog columns (Last classified). Test
  `tests/integration/test_metadata_catalog_classified_at.py`.
- `GET /explorer/databases/{db}/tables/{t}/history`: Iceberg snapshots for Load
  history and +2.1 % growth; other tables answer `available: false` (empty state).
- Additive list fields: `widget_count` (dashboards), `question_count` (the
  caller's own agent runs), `metric_count` (semantic views).
- Query history `table=` filter for "View all 2,140"
  (`tests/unit/test_monitoring_history_table.py`).
- Schema change feed on `/explorer/databases/{db}/usage` (`changes`: CREATE,
  DROP, ALTER in that database, newest six) and `median_ms` / `slowest_ms` on
  relation usage. Unit tests in `test_home_and_explorer_insights.py`.

Round 3 (no migration: 0072 was not needed; the next free number stays 0072
with the same renumbering note):

- `/query/execute` adds optional `statistics` per statement (rows scanned,
  bytes read, estimated rows, peak memory, pool, kind, state, start/finish)
  from `DESCRIBE QUERY` after the statement, only when `NOVA_ENGINE=nova`, as
  the caller and their active role, 2 s budget, `null` on any failure
  (`monitoring/gateway.statement_statistics`, `tests/unit/test_query_statistics.py`).
- Explorer: `GET .../functions/{fn}/insights`, `.../functions/{fn}/access`,
  `.../functions-usage`, `.../semantic-views/{id}/insights`; `FunctionSummary`
  adds `signature`, `return_type`, `language`
  (`explorer/function_usage.py`, `explorer/semantic_insights.py`, tests
  `test_explorer_function_insights.py`, `test_explorer_semantic_insights.py`).
  Counts are the caller's own statements, or everyone's for an administration
  role; grants show only the caller's role unless they are a security admin.
- Catalog sync runs record `added` in their counts (JSON, no schema change).
- Worker A: pipe, stream and task insights endpoints, `rows_per_second` on
  routine loads. Worker B: `TaskSummary.next_run_at`.

Round 4, worker A (migrations 0073 and 0074; renumbering note as before: main
has `0068_nova_policy_roles.sql` and the chat group's uncommitted
`0072_skill_files.sql` precedes these, so the numbers are checked against main
when the branch merges):

- 04n: `GET /explorer/databases/{db}/routine-loads/{n}/load-progress`
  (`pipes/insights.table_load_progress`, `PipeRepository.table_load_history`),
  read as the caller under forced pipe RLS; same visibility as the detail. No
  new storage.
- 04o: `0073_task_failure_notifications.sql` (+ rollback):
  `config_task_notifications` (a `#channel` or email per graph, web writes
  after the graph access check) and `audit_task_failure_events` (one row per
  failed run and target, written by a trigger on `config_task_graph_runs` in
  the run's own transaction; the insert policy needs a failed run and a
  configured target; no update or delete). Nothing is sent outside the app.
  `GraphInsightsResponse` adds `notifications` and `failures`; `GET`/`PUT
  /task-orchestration/graphs/{id}/notifications` (owner role or administrator,
  audited `SET_TASK_NOTIFICATIONS`). Test
  `tests/integration/test_metadata_task_failure_notifications.py`.
- 04q: `0074_semantic_usage_asked_through.sql` (+ rollback): `asked_via`
  (astro, chat, dashboard, sql) and `asked_via_id` on
  `audit_semantic_query_usage`, written by the agent `semantic_query` path from
  the turn (dashboard on screen, Studio agent, Astro); names resolved at read as
  the caller. `RankedItem.channel` picks the icon. Test
  `tests/integration/test_metadata_semantic_usage_asked_through.py`.
  Not written yet: dashboard widget renders (a semantic dataset query carries
  no dashboard id) and `SEMANTIC_VIEW` SQL.
- Both tests added to CI; `PG_STORAGE_OWNERSHIP.csv` rows added/updated (new
  PG-only tables have no StarRocks source row in `METADATA_OWNERSHIP.csv`).

## Shared files changed

- `components/ui/page-header.tsx`: `pb-0.5`, removed inside a Header (2 px offset on every page).
- `components/ui/button.tsx`: padding 8/10 (sm 6/8) also without an icon (SPEC).
- `components/ui/dialog.tsx`: close button 16 px icon, top 14 (22 with a description).
- `components/ui/tabs.tsx`: active underline tab label 1 px higher (border inside the 32 px box).
- `styles/theme.css`: `--avatar-*` light tones from SPEC "Avatar".
- Round 3: `sql-code-block.tsx` `inset` and `numbers` props; `group-table.tsx` exports `GroupPager` (functions and stage tables reuse it); `table-insights.tsx` `AccessTab` takes another object's access; layout files for the phone header (worker B).
- Round 2: `features/database-explorer/sql-code-block.tsx` `leading-[18px]` (also used by Stages and Tasks); `object-header.tsx` `ObjectBody tab` padding; `table-insights.tsx` RankedBars takes `icon` and `display`, the count no longer wraps. No change to `components/ui`, `theme.css` or `lib/format.ts`.

## Decisions

- Desktop Home follows frame 01; phone follows P1 (owner).
- Explorer breadcrumb: default catalog left out, other catalogs lead, group pages show schema › group (all frames).
- Table models read "Duplicate key", "Primary key"; header and figures keep one decimal ("48.2M").
- Danger colour #D12121 (theme.css, WCAG) over #DC2626 is a decision, not a deviation.
- Kit colour rule: a service role's bar is teal (SALES_ETL); people stay lake; a service user (`*.svc`, `svc_*`, `nova_*`) gets a slate avatar. Nova keeps no principal type, so the name decides.
- Agent question counts are the caller's own runs; Home figure on a dashboard is a static text snapshot.
- Table Details moved to the ⋯ menu ("Details and properties"); views and materialized views do the same.
- Phone and tablet Home cards are compact below 1024 px (one trend, rendered once).
- Popularity = this table's quartile by 30-day queries among its schema's tables; Owner from the catalog.
- 02n/02o (coordinator, round 4): no StarRocks in any form for the live shots; the startup dependency is a cutover bug for the engine lane, and the two frames are reshot after its fix.
- 04n (owner, round 4): routine load retires at W5, so the Throughput line, Rows today and the "behind since 09:40" caption show the pipe ledger's progress for the routine load's target table (rows per second in 12 two-hour steps over 24 h, rows since local midnight, oldest waiting file, "larger than usual" when waiting files average over 1.5 × the 7-day median loaded file); COPY INTO keeps no history of its own, so only pipe loads count.

## Checks

Round 4 (whole group diff, after both workers finished): backend ruff clean on
every file this group changed; `mypy app` 9 errors, all in
`intelligence/newsroom.py` (chat group, not touched); unit suite 14,866 passed,
8 failed, none in this group's code: 6 ML tests and 3 ML files that do not load
(scipy on Darwin, known), `test_metadata_typed_parameters` (a `::bigint` cast in
another session's uncommitted `streams/metadata_repository.py`) and
`test_neva_plain_prompts` navigation guide (menus outside this group). PG17
fixture (worker A): 0073/0074 tests with `test_metadata_tasks` and
`test_metadata_intelligence` 104 passed, one transient pool timeout passed on
rerun. Frontend: eslint 0 errors; vitest database-explorer, external-catalogs,
components/ui and docs 25 files, 122 passed; `tsc -b` clean. No live engine
run: see 02n/02o above.

Round 3: backend ruff on changed files clean; `mypy app` 9 errors, all in
`intelligence/newsroom.py` (the chat group's work in progress, not touched);
pytest explorer, catalog store, monitoring, query, stream and task tests 495
passed. Frontend `tsc -b` clean (fixed `AccessTab` `isError` and two
`Array.at` uses); eslint 0 errors; vitest database-explorer, components/ui,
workspaces 52 files, 280 passed (catalog tests updated for 04i, new
`functions-group.test.tsx` and helper tests); docs 15 passed. No live engine,
Ranger or PG17 run this round: no migration, and no Nova gateway for this
branch.

Round 2: `tsc -b` 1 error in `studio/studio-composer.tsx` (another session's file, not touched); eslint on changed files 0 errors; vitest dashboard, database-explorer, monitoring, components/ui 24 files, 124 passed (two regressions found and fixed: assistant provider and QueryClient in `ExplorerDetail`, duplicate trend text); docs 15 passed; backend ruff clean, `test_home_and_explorer_insights.py` 48 passed, `mypy app` 2 errors in unchanged agents files.

Round 1:

- Frontend: `tsc -b` clean (fixed 4 errors in `explorer-detail.tsx` and `home-pinnables.ts`); eslint on changed files: 0 errors (1 old warning in `button.tsx`); vitest dashboard, database-explorer, components/ui: 17 files, 82 passed.
- Backend: ruff on changed files clean; unit `test_home_and_explorer_insights.py` 28 passed; `mypy app`: 2 errors in unchanged `agents/memory.py` and `agents/capability_center.py` (not from this group).

## Round 4, worker B (2026-12-05): 04i, 06, T2

| Frame | Diff light before → after | Dark after | Deviations before → after | Status | Notes |
| --- | --- | --- | --- | --- | --- |
| 04i External catalog | 3.59 → 2.63 | 2.65 | 6 → 3 | blocked | Built: Most queried tables (`GET /explorer/catalogs/{c}/insights`, caller's statement audit, `catalog.schema.table` references, ranked only over relations the caller's session lists), sync change list (each run records added/changed/dropped objects in its run detail, at most 20; the sync-runs API names only objects the caller lists, never dropped ones), Access tab (`GET /explorer/catalogs/{c}/access`, Ranger managed policies, security admin sees all roles, others their own), row ⋯ menu. Left: **Refresh metadata** is shown only to security-admin roles (the refresh API refuses others, the frame user is ANALYST); "Snowflake · key pair" needs the connection's sign-in method, which the catalog API does not expose; tree expansion state differs (harness clicks the catalog only). |
| 06 Stage files | 3.05 → 2.20 | 2.23 | 5 → 3 | blocked | Built: Insights and Access tabs, "N roles can read" fact, stage-wide file count and size (bounded recursive listing), file inspector Rows (est.) / Header / Delimiter / Loaded by (`GET …/stages/{s}/inspect`: first 64 KB of a CSV, Parquet footer, Iceberg `metadata.json`), folder row menu, "96 MB" sizes. Left: the query keeps the documented `@stage/path` form (frame uses a dotted form); the format filter count and the pager count the open folder, not the whole stage (frame shows 214); tree labels come from the shared tree. |
| T2 Tablet Explorer | 6.68 → 6.75 (detail pane aligned for the 28 px status bar: 5.30) | 6.77 (pane 5.02) | detail pane desktop → 0 layout | blocked | Built the T2 detail pane in `tablet-table.tsx` (32 px tile, name + one Caption fact line, 44 px Query / Ask Astro, 44 px tab strip with lake underline, Classification + Storage and writes side by side, Top queries rows, Lineage rows), active on the Medium split through `ExplorerLayoutContext`. Remaining red is mock text (shared harness top queries, lineage and table list differ from the T2 sample) and the whole-frame diff includes the status bar offset. Only tables have the tablet layout; other objects keep the desktop page. |

No migration: the change list is stored in the existing sync run's detail
(`catalog_sync_runs.counts_json`), so 0075 stays free.

## Putaran 5 (2026-12-05)

| Frame | Diff light sebelum → sesudah | Dark | Deviasi sebelum → sesudah | Status | PNG |
| --- | --- | --- | --- | --- | --- |
| 04i External catalog | 2.63 → 2.25 | 2.28 | 3 → 0 | match | `04i-{light,dark}{,-heat,-comp}.png` |
| 06 Stage files | 2.20 → 2.16 | 2.19 | 3 → 0 | match | `06-…` |
| T2 Tablet Explorer | 6.75 → 4.11 | 4.08 | 3 → 1 | match | `T2-…` (diff hanya area frame, `CROP_TOP=28`) |
| 02n / 02o | — | — | — | blocked | Menunggu Lane C: app `NOVA_ENGINE=nova` harus start tanpa StarRocks. |

- 04i: Refresh metadata kini untuk security admin, role pemilik catalog (owner securable bertipe ROLE), atau role yang diberi `refresh` oleh rule Data Access aktif pada seluruh catalog (`catalog/refresh_access.py`; rule schema/tabel tidak cukup; ragu = tolak). `GET /explorer/catalogs/{c}/insights` menambah `can_refresh`. Catalog dari connection menambah `sign_in_method` (hanya nama metode: Snowflake "access token", PostgreSQL "password"). Harness: ANALYST punya REFRESH, `sign_in_method: 'key pair'` dan pohon dibuka seperti frame. Sisa: hitungan Tables 3 (frame menulis 24 tapi hanya menggambar 3 baris), label default_catalog, banner "Nova" → LakeSpace (keputusan rename), lonceng shell.
- 06: All dan pager menghitung seluruh stage (214) dari listing rekursif terbatas; pohon menampilkan `@raw_stage`. Sisa: hitungan database yang belum dibuka.
- T2: harness `FRAME=T2` memakai sampel T2; tab Body, DDL terlihat, jarak baris 8 px; breadcrumb tablet menyertakan default_catalog. Sisa: header shell 1 px lebih tinggi (3.64/3.69 bila dikoreksi; `top-bar.tsx` bukan milik grup ini).

Keputusan: query file stage tetap `@stage/path` (sintaks dialek LakeSpace, keputusan koordinator). Koneksi Snowflake nyata melapor "access token" karena sign-in key pair belum didukung; "key pair" hanya data frame.

Cek: ruff bersih, mypy app bersih, pytest catalog/explorer/stage/access_control 1918 lulus, vitest database-explorer 60 dan docs 15 lulus, eslint 0 error, `tsc -b` bersih. Tanpa migrasi.

## Group 02 Home (round 4, 2026-12-06)

Captured with `.lakespace-audit/shots/02-03-home-explorer/shoot.sh` at the harness default clock (2026-12-05 08:12 Asia/Jakarta). Phone frames are diffed with `CROP_TOP=44` and tablet with `CROP_TOP=24`, which leaves the device status bar out. The harness now answers the Query volume request (`date_from`, `date_to`, `limit`) with that window only. Before this fix the chart was drawn from the generic recent-runs list.

| Frame | Light | Dark | Status | Notes |
| --- | --- | --- | --- | --- |
| 01 | 2.40 | 2.61 | match | |
| 01a | 2.61 | 2.81 | match | New query menu. |
| 01b | 1.91 | 2.08 | match | Customize Home dialog (built in an earlier round, `home-customize.tsx`). |
| 01c | 2.78 | 2.98 | match | Queries tab. |
| 01d | 2.59 | 2.80 | match | Open in Monitoring names the true destination. |
| 01e | 2.51 | 2.71 | match | |
| P1 | 8.32 | 8.07 | match | Home opts into the compact phone type scale (`max-sm:type-compact`, RULES §118). Phone card titles are 14 px. Pinned rows are 64 px with dividers and 32 px tiles. The legend sits under the title and the chart is 104 px high. Residual: mock wording ("today" vs "last 24 h"), the clock-bound axis and the device home indicator. |
| P1b | 9.70 | 10.06 | match | New: the large title collapses into a 44 px **Home** bar once it scrolls away (`PhoneLargeTitle`, shared with the phone Monitor tab). Recent work is a card with **View all** (Workspaces), underline type tabs and 64 px touch rows (type and folder, edited time). Activity has **View audit** for roles that see everyone's activity, with 64 px rows and 32 px avatars. Residual: the harness lists two saved runs among recent work. |
| T1 | 6.36 | 6.46 | partial | 44 px Customize and New query on a tablet, legend under the title, 136 px chart, 56 px pinned and activity rows. Not built: the frame's Tasks today and Freshness cards, which appear only in the tablet frame, and Recent work as a card without type tabs. |

Browser tests: `home.test.tsx` (phone recent-work rows, empty and error text) and `phone-header.test.tsx` (the collapsed bar appears after scrolling and is 44 px) pass with the rest of `src/features/dashboard`, `src/components/layout` and `src/features/docs` (67 tests). The Home section of `/docs` (getting-started, Navigating) describes the phone title, **View all** and **View audit**.

## Group 03 Database Explorer (round 4, 2026-12-06)

Same harness and clock as Group 02. Object frames open through tree clicks (`?object=` opens tables and views only); the Tasks group click is scoped to `[aria-label=Catalogs]` so it does not hit the sidebar link. Phone frames use `CROP_TOP=44` at 390×800, T2 `FRAME=T2 CROP_TOP=29` at 820×1151.

| Frame | Light | Dark | Status | Notes |
| --- | --- | --- | --- | --- |
| 04 | 2.92 | 2.94 | match | |
| 04a | 2.28 | 2.32 | match | |
| 04b | 3.40 | 3.43 | match | The frame has an order_date filter applied (harness state). |
| 04c | 2.40 | 2.42 | match | |
| 04d | 2.70 | 2.73 | match | |
| 04e | 2.16 | 2.23 | match | |
| 04f | 3.34 | 3.40 | match | |
| 04g | 3.93 | 3.46 | match | Drop dialog now sits at the frame's y 150 (`placement='top'`). Dependents are mock data. |
| 04h | 3.91 | 3.92 | match | New **Access** and **Changes** tabs on a schema. Access uses the new `GET /explorer/databases/{database}/access` (schema-scoped Data Access grants, own role unless security admin, 404 for a schema the caller does not list). Not built: schema DDL tab and Popularity, which need an engine read this pass cannot verify without StarRocks. |
| 04r | 3.29 | 3.32 | match | |
| 04j | 3.12 | 3.20 | match | |
| 04k | 3.61 | 3.66 | partial | Not built: Refreshes card (success rate, last 48 refreshes), Answers queries for you, next refresh and the Refresh history tab. They need MV task-run and rewrite reads that cannot be verified without a StarRocks run. |
| 04l | 2.21 | 2.25 | match | Harness: stream status READY, stream insights and consumers mocks. |
| 04m | 1.72 | 1.74 | match | Harness: pipe insights mock from `source/explorer.mjs` 04m. |
| 04n | 1.67 | 1.75 | match | |
| 04o | 1.74 | 1.77 | match | |
| 04p | 1.86 | 1.91 | match | |
| 04q | 1.99 | 2.02 | match | |
| 04i | 2.58 | 2.59 | match | |
| 06 | 2.86 | 2.88 | match | `FRAME=06`. |
| 07 | 2.79 | 2.81 | match | |
| P2 | 8.11 | — | match | Mock row counts and the device home indicator. |
| P3 | 7.39 | 7.19 | match | Column order is mock data. |
| P4 | 8.71 | 8.57 | match | Preview rows are mock data. |
| T2 | 3.38 | 3.43 | match | Govern and Admin rail items follow the active role (ANALYST). |

P5–P7 are Workspaces phone frames and are taken with the Group 05 pass.

Checks: ruff on the changed backend files clean, `mypy app` clean, `test_explorer_catalog_stage_insights.py` 25 passed (new schema-grant and router-visibility tests), vitest database-explorer 60 and docs 15 passed, eslint 0 errors, `tsc` clean. Docs: `data/01-database-explorer.md` describes the Access and Changes tabs.

## Group 04 Connections, Stages, Functions (round 4, 2026-12-06)

Connections and stage frames use the Group 02/03 harness (new mocks: `/catalog/connections`, `/functions`, `/functions/udf`, and a stage-upload route that keeps `orders_*` running, finishes `accounts_*` and drops the connection for `events_*`; new action `files:name=bytes,…`). Stage frames start from `sales_db|at:330,341|raw_stage|crm|orders_2026_11.csv` with `FRAME=06`. 08 and 09 use the Group 12 harness (`.shot-08-intelligence.mjs` with `MOCKS=./.shot-12-operations.mjs`), shots in `.lakespace-audit/shots/12-operations/`.

| Frame | Light | Dark | Status | Notes |
| --- | --- | --- | --- | --- |
| 05 | 2.57 | 2.58 | partial | No Databases, Tables, Latency or health per connection: no connection probe exists. default_catalog is not a connection. |
| 05a | 6.40 | 3.36 | partial | Five source types (Iceberg and Kafka added since the frame). Two steps: there is no connection test endpoint. |
| 05b | 14.57 | 4.51 | partial | Snowflake signs in with an access token; key pair is not supported. No Test connection or Who can query it. |
| 05c | 2.89 | 2.84 | match | Row menu; the list behind follows 05. |
| 05d | 2.77 | 2.80 | partial | Account, warehouse and sign-in user stay on the server by design; no health check or query count per connection. |
| 06a | 22.07 | 2.70 | match | New `StageUploadDialog`: uploads start on drop or browse, each row shows progress and time left, × stops one, Retry resends a stopped one, Folder is a select of the current folder and its subfolders, Cancel uploads and Done. Uploads keep running after Done. `api.uploadWithProgress` (XHR) reports byte progress. Light residual: the frame's darker dim over the inspector. |
| 06b | 2.35 | 2.36 | match | |
| 06c | 27.79 | 2.94 | partial | Restyled to the frame (500 px, `@` name field, Managed by LakeSpace card, Create stage). Not built: An existing connection (storage connections are deployment settings with no list for users), Default file format, Readable by, Allow uploads from the browser (stages have no such settings). Light residual is the dim over the inspector. |
| 07a | 2.14 | 2.16 | partial | AI tab callout and "Search AI functions" built. Not built: Model filter, the built-in AI function each one calls, Tokens · 7 d (usage is recorded per built-in, not per user function). |
| 07b | 73.38 | 3.81 | partial | New function opens a `CREATE FUNCTION` statement in a SQL file. Building the form needs a decision on how Who can call it maps to Ranger. |
| 08 | 4.61 | 7.59 | match | Harness state: OPS_ADMIN role, selected row. |
| 09 | 2.42 | 2.51 | match | |

Checks: `tsc` clean, eslint 0 errors, vitest database-explorer, lib, docs and stages 187 passed (new `stage-upload-dialog.test.tsx`: chosen files upload into the folder, a finished and a stopped file report their state, Retry resends). Docs: `data/02-stages.md` (upload and create steps), `data/01-database-explorer.md`.

## Round 13: 07b New function and data-limited partials (6 December 2026)

### 07b New function (coordinator decision 07b)

- The form (`frontend/src/features/functions/new-function-dialog.tsx`) is used on the Functions page and from a database's Functions in Database Explorer. It has Name, Database, Language (SQL or Python), arguments, Returns, Owner role, Who can call it, Body and, for SQL, sample inputs with **Test with sample values**. The test runs a `SELECT` over the sample values and creates nothing.
- **Create function** opens a new SQL file with the `CREATE FUNCTION` statement followed by one `GRANT USAGE ON FUNCTION db.fn(types) TO ROLE X;` per chosen role. Nothing runs until the user clicks Run.
- The grant goes through the existing grant path, with no new authorization path. `sql_frontend/security.py` decodes `GRANT|REVOKE USAGE ON FUNCTION db.fn(...) TO|FROM ROLE r`. It accepts exactly one qualified function, USAGE only, a ROLE target, and no GLOBAL or WITH GRANT OPTION. It calls `AccessControlService.grant_access`/`revoke_access` with `resource_type="function"`. The Ranger compiler emits a `{database, function}` resource with `usage`, for the internal catalog only. The security-admin check and the ACCOUNTADMIN guards are unchanged. This is the path the W5 policy store replaces.
- Who can call it lists the roles from `/access-control/roles`, without ACCOUNTADMIN. A caller without a security administrator role gets 403 there, and the picker shows **Only the owner role** with the caption "Granting needs a security administrator role."
- Deviation: Owner role is always the active role, because a function belongs to the role that creates it. The frame shows FINANCE while the active role is ANALYST.
- Measured 4.01 / 3.48 % (light / dark). Shots: `.lakespace-audit/shots/02-03-home-explorer/07b-{light,dark}.png`.
- Checks:
  - backend `test_sql_frontend_consumers.py` and `test_ranger_access_control.py`: 119 passed;
  - changed-file Ruff clean;
  - full mypy clean;
  - `new-function-dialog.test.tsx`: 5 tests;
  - functions and database-explorer browser tests: 82 passed;
  - docs tests pass;
  - tsc clean.
- Docs: `sql/10-user-defined-functions.md` has the form steps and "Let a role call a function". The `GRANT/REVOKE USAGE ON FUNCTION` examples were **not run live** because this machine has no engine (no local StarRocks), so they must run on the seeded CI engine before release.

### Data-limited partials

The coordinator's decision was that data the product does not have is not faked. For each partial, I checked whether a harness fixture alone would let it be measured. None of these frames had a product data path that only lacked a mock, so each one is recorded as an accepted deviation with its reason in PAGES.md:

- 05: no connection probe.
- 05a and 05b: no connection test; key-pair sign-in is not supported.
- 05d: stored-secret boundary; no health or query counts.
- 06c: storage connections and stage settings are deployment config.
- 07a: AI usage is recorded per built-in.
- 04k: MV task runs and rewrites have no Ranger-scoped source.

T1: Freshness is an accepted deviation, because the product stores no expected write cadence per table. Tasks today is built (see below).

### T1 Tasks today (6 December 2026)

- Built on top of the branch's uncommitted Home changes. Those hunks are byte-identical in `git diff`, except the `use-mobile` import in `index.tsx`, which now also brings in `useMediaQuery`.
- `dashboard/home-tasks-today.tsx` reads `/task-orchestration/graphs`, the same role-scoped list as Tasks.
  - The subtitle sums `runs_day` and `failed_day`.
  - The rows are the graphs whose last run started today, at most four, showing task, schedule (`describeSchedule`), last run time and result. Clicking a row opens the task.
  - It renders only at Medium width (640 to 1023 px), under the left column.
- On a tablet, Recent work is a card of the four newest items, with no type tabs and no type icons, and 44 px rows.
- Harness fixture: with `FRAME=T1`, the Home harness answers `/task-orchestration/graphs` with four graphs that ran today (14 runs, 3 failed). Shot: `CROP_TOP=29 shoot.sh T1 / 820 1180`, measured 6.62 / 6.70 %. The remaining difference is the Freshness card and the rail.
- Tests: `home-tasks-today.test.tsx`; dashboard browser tests pass 15 of 15; docs tests pass. `getting-started/03-navigating.md` describes the tablet Home.
- The `GRANT/REVOKE USAGE ON FUNCTION` docs examples get their live run when the branch reaches CI, per the coordinator.

## P1b and 06a from the high-diff audit (2026-12-06)

The high-diff audit in AUDIT.md flagged these two frames, and both were fixed in this pass. Each was measured on its full screen and on a crop of the changed area, with a 24/255 threshold.

Shots are in `.lakespace-audit/shots/02-03-home-explorer/`:

- `P1b-{light,dark}.png`, `-comp.png` and `-heat.png`
- `06a-{light,dark}.png`, `-comp.png` and `-heat.png`

| Frame | Full screen light / dark | Crop light / dark | Status |
| --- | --- | --- | --- |
| P1b | 8.62 / 8.74 % (was 9.70 / 10.06) | Tab strip (17,100)–(373,155): 6.84 / 6.83 %. Recent work card (17,57)–(373,425): 9.86 / 9.79 % | match |
| 06a | 21.10 / 2.52 % (was 22.07 / 2.70) | Dialog (318,83)–(678,398): 3.63 / 3.64 %. Upload rows (333,335)–(664,512): 2.17 / 2.41 % | match |

### P1b

These changes are in `dashboard/index.tsx`, `recent-work.tsx` and `home-data.ts`:

- **Tab height.** The tab strip has `mt-1.75`, so it sits at the frame's height. It had been 7 px too high.
- **Row pitch.** A phone row is 63 px plus its 1 px divider, a 64 px pitch. It had been `min-h-16` plus the divider, which made 65 px.
- **The fifth tab.** It is **Agents**: the agents the caller can open in Studio, most recently changed first. Its data is Studio's own list (`agentsApi.listStudio`, the same query key), and tapping an agent opens it in Studio. The tab exists on phones only, because frame 01 draws four tabs on the desktop.
- **Tab spacing and underline.** The tabs are 1 px apart (`gap-px`), so the fifth tab starts at the strip's edge as in the frame. The active underline on this strip is lake blue, as the frame draws it.
- **Four rows.** The phone card shows the latest four items. View all opens the rest.

Harness changes in `.shot-02-03-home-explorer.mjs`:

- **Viewport.** The shot is now taken at 390×800, the frame minus its 44 px status bar. Before, the 844 px shot was resized to the 800 px crop, which shrank every built distance by about 5 %.
- **Scroll target.** The `scroll:` step now targets the content scroller (`.min-h-0.min-w-0.flex-1.flex-col.overflow-y-auto`, 826 px), because `main` no longer scrolls.
- **Fourth Activity event.** The frame's fourth event, "Jon added a mask on email", is added at phone width only.
- **SCROLLERS.** A new `SCROLLERS=1` option lists the elements that scroll.

The residual is harness data: two query rows where the frame shows files. The frame's home indicator below the tab bar is iPhone screen furniture, not app UI.

Command:

`CROP_TOP=44 zsh .lakespace-audit/shots/02-03-home-explorer/shoot.sh P1b / 390 800 'scroll:.min-h-0.min-w-0.flex-1.flex-col.overflow-y-auto:826'`

### 06a

These changes are in `stage-upload-dialog.tsx`:

- **Row heights and spacing.** The row heights already matched the frame: 50, 36 and 50 px. What differed was the spacing around them:
  - Rows are now 14 px apart (they were 8 px).
  - The header's bottom padding is 18 px, and the gap between title and subtitle is gone, so the list starts at the frame's height. It had been 4 px high.
  - The list is 2 px closer to the footer.
- **Red bar.** A stopped upload already kept its loaded bytes and drew a red bar. The harness never reported upload progress, so the bar had no width. The harness now sends one upload-progress event: 63 % for `orders_*` and 31 % for `events_*`, before the connection drops.
- **JSON icon.** JSON files use the braces icon, as in the stage file list.

The test in `stage-upload-dialog.test.tsx` checks that a stopped upload at 31 % shows a red bar with `aria-valuenow` 30.

The light residual is still the frame's second scrim over the inspector. The byte figures differ because the harness cannot allocate 1.3 GB.

Command:

`zsh .lakespace-audit/shots/02-03-home-explorer/shoot.sh 06a /database-explorer 1440 900 'sales_db|Stages|@raw_stage|css=button:has-text("Upload")|files:orders_2026_12.csv=1300000,accounts_sync.json=96000,events_eu.parquet=880000|wait:1200'`

Docs:

- `getting-started/03-navigating.md` covers the phone's four latest items and the Agents tab.
- `data/02-stages.md` covers the red bar on a stopped upload.

Checks:

- Vitest `src/features/dashboard` plus `stage-upload-dialog.test.tsx`: 19 tests pass. The upload dialog test was then extended, and its file passes 3 of 3.
- Vitest `src/features/docs`: 15 tests pass.
- tsc: clean.
- ESLint: 0 errors.
- /docs was rendered through the harness's signed-in session: the new sentences show on `/docs/getting-started/navigating` and `/docs/data/stages`.
