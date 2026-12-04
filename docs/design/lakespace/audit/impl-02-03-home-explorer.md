# Implementation report: 02 Home and 03 Database Explorer

Agent slug `02-03-home-explorer`. Groups "02 Home" (9 frames) and "03 Data ·
Database Explorer" (28 frames) from [PAGES.md](PAGES.md). Built against the
Vite dev server at `127.0.0.1:5174` with `/api/**` mocked by a Playwright
harness copied to `frontend/.shot-02-03-home-explorer.mjs` (deleted at the end).
Images are in `.lakespace-audit/shots/02-03-home-explorer/` as
`<frame>-<light|dark>.png`, with `<frame>-<theme>-comp.png` composites
(design left, built right).

No frame is marked `match`: every built frame still differs from its frame in
content the backend cannot supply, or in a recorded decision below. Statuses:
`built` = the frame's structure, states and geometry are in place with only the
recorded differences; `partial` = parts of the frame are missing;
`not built` = nothing new for the frame.

## Frames

| Frame | Final status | Measured (built vs design, 1440×900) | What was built | Images |
| --- | --- | --- | --- | --- |
| 01 Home | built | Header 70; metric cards 282×108 at y 127, r12, padding 12 14 8 14; Query volume card 786×266 at y 251; Pinned 360 wide at x 1051, y 251; Recent work title y 546 (design 547); Activity card y 533 (design 533). | Four figures from new `/home/summary`; Customize + New query actions; rows pair Query volume·Pinned and Recent work·Activity; Recent work segments All/Queries/Notebooks/Dashboards; Pinned and Activity from new endpoints. | 01-light/dark, -comp |
| 01a New menu | built | Menu 236 wide, right-aligned to the button, label Create; items SQL file, Notebook, Dashboard, Task, —, Upload to a stage, Ask Astro. | Added Notebook and Ask Astro. No `⌥N` / `⌘J` hints: no such shortcuts exist, so showing them would mislead (recorded). | 01a-light/dark, -comp |
| 01b Customize | built | Dialog 460 wide at y 120 (anchored), title/description, six rows 46 high with grip + switch, Metric period pill tabs, footer Reset to default / Cancel / Save. | New `CustomizeHome`; drag or arrow-key reorder; saves `/home/layout`. Sixth row reads "Start with a template" instead of "Astro suggestions" (no suggestion source; recorded). | 01b-light/dark, -comp |
| 01c Recent work · Queries | built | Columns Query / Run as / Rows / Time / Ran; rows 40. | "Run as" from the new `active_role` on `/query/history` items. | 01c-light/dark, -comp |
| 01d Metric card menu | built | Menu 210 wide under the ⋯ button; View queries, Open in …, —, Compare with (Yesterday ✓ / Same day last week), —, Hide from Home. | Hide from Home writes `hidden_metrics`. "Add to a dashboard" left out: no path adds a Home figure to a Dataviz dashboard (recorded). "Open in AI Monitoring" is per figure: Monitoring for queries/rows, Tasks for failed tasks, AI Monitoring for tokens. | 01d-light/dark, -comp |
| 01e Pin an item | built | Popover 320 wide under +, search row 36, Recent / Agents sections, rows 40 with 24 tiles and pin icon (filled when pinned), footer 38 "Only you see your pins ↵ Pin". | `PinPicker` resolves items from their owners (workspace tree, Dataviz dashboards, `/agents`, `/semantic-views`); arrow keys + Enter toggle a pin. | 01e-light/dark, -comp |
| P1 Phone · Home | partial | 2×2 metric grid and stacked sections at 390. | Shared top bar shows "Home" and the role; the page header still shows the desktop Customize / New query buttons and the desktop metric card; the frame has a compact phone card (no icon, trend under value) and no header buttons. | P1-light/dark, -comp |
| P1b Phone · Home, scrolled | partial | Same as P1 at scroll 700. | Pinned and Activity stack; same card differences. | P1b-light/dark, -comp |
| T1 Tablet · Home | partial | 820×1180: 2-column metric grid; sections stack below `lg`. | Frame keeps the 360 side column at tablet width; built stacks it (breakpoint is `lg`). | T1-light/dark, -comp |
| 04 Table insights | built | Header facts row y 110 (design 113); tabs y 142 (design 148); Insights title y 181 (design 190); cards Classification/Top queries/Top roles/Top people 2-col, Lineage/Storage/Changes 3-col, gap 12. | `InsightsTab` from new `/explorer/databases/{db}/tables/{t}/usage` (audit RLS) + catalog securable/lineage + Access rules. Missing: Owner fact, Popularity bars, "Last classified", avatars on Top people, "View all" link counts. | 04-light/dark, -comp |
| 04h Schema overview | not built | — | Database page unchanged (kind cards). Tabs Overview/Objects/Access/Changes/DDL not built. | — |
| 04r Tables in a schema | built | Search 240 wide; table columns Name/Model/Rows/Size/Queries/Readers/Last write/Owner/Policy; rows 34; footer "Showing 1–n of N" with prev/next. | `GroupTable` + new `/explorer/databases/{db}/usage`. Owner/Tag/Sensitive filter chips and Rows-per-page select not built; Create table not built. | 04r-light/dark, -comp |
| 04j View | partial | — | Existing view page; no Insights/Definition/Columns/Lineage/Access tabs. | — |
| 04k Materialized view | partial | — | Existing MV page; no tabs or Refresh now. | — |
| 04l Stream | built | Header with Readable badge, facts On source · mode · Owner · Consumed x ago; Read changes action. | New Streams group (backend `NATIVE_GROUPS` + objects) and `StreamDetail` from `/streams/{db}/{name}` (+ backlog, consumptions). Cards differ from the frame: Inserted/Updated/Deleted split and Changes per hour are not exposed by the stream service (it reports row changes before reduction); shows Changes waiting (row changes, commits), Bookmark, Consumers table. No tabs. | 04l-light/dark, -comp |
| 04m Pipe | partial | — | Existing pipe page; no tabs, Pause, Files/Errors cards. | — |
| 04n Routine load | built | Header with state badge, facts connection·topic, target, owner. | New Routine loads group and `RoutineLoadDetail` from new `/explorer/databases/{db}/routine-loads/{name}` (`SHOW ALL ROUTINE LOAD FOR` as the caller; target table must be visible). Loaded / Errors / Lag cards, Partitions table, Settings, DDL. No tabs or Pause action. | 04n-light/dark, -comp |
| 04o Task | partial | — | Group page now a table (`GroupTable`, columns from metadata). Task detail page unchanged (no Run now / Open in Tasks). | — |
| 04p Function | partial | — | Function page unchanged. | — |
| 04q Semantic view | partial | — | Group page is a table; detail unchanged. | — |
| 04i External catalog | partial | — | Catalog page unchanged. | — |
| 06 Stage files | partial | — | Unchanged (shared object header already used). | — |
| 07 Functions | partial | — | Group page is a table (Name + metadata columns). No All/SQL/Python/AI tabs, Calls 30 d or Owner columns. | — |
| 04a Columns | built | Tabs row shows Insights first; Columns table unchanged. | Tab order follows the frame. | 04a-light/dark, -comp |
| 04b Data preview | built | Preview grid unchanged. | — | 04b-light/dark, -comp |
| 04c Lineage | built | Canvas 898 wide, min 420 high, upstream · This table (220, lake ring) · downstream columns. | `LineageTab` from the catalog lineage API (one hop each way). Missing: connector lines, Column level, Depth chip, Fit; captions are statement kinds, not object types. | 04c-light/dark, -comp |
| 04d Access | built | Grants table rows 34, columns Role/Privileges/How/Members/Granted by; Rules table with Mask/Row filter pills, Except, Edited. | `AccessTab` from new `/explorer/.../access` (Ranger managed policies, `require`-free read; non-security roles see their own role). "Check access as…" not built. | 04d-light/dark, -comp |
| 04e DDL | built | Unchanged. | — | 04e-light/dark, -comp |
| 04f Right-click menu | built | Menu 230 wide: New query, Preview data, Ask Astro about, —, Copy name, Copy CREATE statement, —, Rename…, Truncate…, Drop table…. | Renamed "New query on x" to "New query"; added Rename/Truncate/Drop for LakeSpace tables. Frame shows `⌘↵` on New query: no such shortcut, left out. | 04f-light/dark, -comp |
| 04g Drop table | built | Dialog 480 wide, danger tile, title "Drop sales_db.orders?", rows count, dependents list (34 rows), restore note, typed-name input, Cancel / Drop table (destructive, disabled until the name matches). | `TableActionDialog` runs `DROP TABLE` as the caller through `/query/execute`, so the SQL frontend's ACCOUNTADMIN guards and Ranger refuse; the refusal shows in the dialog. Dependents come from catalog `used_by` + live downstream lineage. Restore note names "an administrator" rather than a role. | 04g-light/dark, -comp |
| P2 Phone · Database Explorer | partial | — | Unchanged phone layout. | P2-light/dark, -comp |
| P3 Phone · Table, Columns | partial | — | Not re-shot; tabs now scroll horizontally with more entries. | — |
| P4 Phone · Table, Data preview | partial | — | Not re-shot. | — |
| P5 Phone · SQL file | partial | — | Workspaces page, owned by group 05; not touched. | — |
| P6 Phone · Long-press | not built | — | Workspaces; not touched. | — |
| P7 Phone · Run all | partial | — | Workspaces; not touched. | — |
| T2 Tablet · Database Explorer | partial | 820×1180 | Table page with the new tabs at tablet width. | T2-light/dark, -comp |

## Backend and contract changes

- New module `backend/app/modules/home/` (router at `/api/v1/home`):
  `GET /summary?period=today|7d|30d&compare=previous|last_week&tz=` (own
  queries and rows from the audit log under RLS, own assistant tokens from
  `nova_meta.config_assistant_messages`, failed graph runs on visible graphs),
  `GET /activity` (grants, ML, task runs; scope `all` for ACCOUNTADMIN,
  SECURITYADMIN, user_admin, security_admin, otherwise own rows),
  `GET/PUT /pins`, `GET/PUT /layout` (preference store).
- `task_orchestration/router.py`: `failed_graph_runs(user, start, end)`.
- `query`: history items carry `active_role` (frame 01c "Run as").
- `explorer`: `update_time` on table summary/detail; streams and routine loads
  in database objects; `GET /databases/{db}/usage`,
  `GET /databases/{db}/tables/{t}/usage`, `GET /databases/{db}/tables/{t}/access`,
  `GET /databases/{db}/routine-loads/{name}`; new `usage.py`, `access.py`.
  Hidden relations are not read; usage is own-only for non-admin roles.
- `catalog/sources/__init__.py`: `NATIVE_GROUPS` adds `streams`, `routine_loads`.
- Tests: `backend/tests/unit/test_home_and_explorer_insights.py`.

## Needed PG migration (not written)

Add `home.pins` and `home.layout` to `nova_meta.preference_is_personal` (the
RLS key allowlist from migration 0002), as was done for
`dataviz.favorite_dashboards`. Until then `PUT /home/pins` and
`PUT /home/layout` answer 503 and the UI shows "could not be saved"; GET
returns the defaults.

## Decisions and disagreements recorded

- "Rows scanned" is not available per statement over the SQL protocol; the
  figure is "Rows returned" (rows returned or written).
- Failed tasks: a drop is green (P1 says "2 fewer" in green); frame 01 shows it
  red. Built follows P1 and RULES polarity.
- Pinned and picker captions show kind and edit time only; widget/question/
  metric counts have no source.
- Removed from Home (not in the frames): Quick actions card and the
  "Search work and docs" box (the shell's Search covers it). Templates stay as
  a hidden-by-default section.
- Access and Insights follow the access-control guide: Ranger policies and the
  audit log are read only for what the caller's role may see.
- Owner decisions relied on: dashboards follow roles, no person sharing (pins
  resolve dashboards from the role's list).

## Shared component findings

None needed for this group; no shared file under `components/ui`,
`components/layout`, `styles` or `lib` was edited.

## Checks

See the final section after the last run.
