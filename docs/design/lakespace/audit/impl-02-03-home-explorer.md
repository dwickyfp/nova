# Implementation report: 02 Home and 03 Database Explorer

Agent slug `02-03-home-explorer`. Groups "02 Home" (9 frames) and "03 Data ·
Database Explorer" (28 frames) from [PAGES.md](PAGES.md). Built against the
Vite dev server at `127.0.0.1:5174` with `/api/**` mocked by a Playwright
harness copied to `frontend/.shot-02-03-home-explorer.mjs` (deleted at the end).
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

## Shared files changed

- `components/ui/page-header.tsx`: `pb-0.5`, removed inside a Header (2 px offset on every page).
- `components/ui/button.tsx`: padding 8/10 (sm 6/8) also without an icon (SPEC).
- `components/ui/dialog.tsx`: close button 16 px icon, top 14 (22 with a description).
- `components/ui/tabs.tsx`: active underline tab label 1 px higher (border inside the 32 px box).
- `styles/theme.css`: `--avatar-*` light tones from SPEC "Avatar".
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

## Checks

Round 2: `tsc -b` 1 error in `studio/studio-composer.tsx` (another session's file, not touched); eslint on changed files 0 errors; vitest dashboard, database-explorer, monitoring, components/ui 24 files, 124 passed (two regressions found and fixed: assistant provider and QueryClient in `ExplorerDetail`, duplicate trend text); docs 15 passed; backend ruff clean, `test_home_and_explorer_insights.py` 48 passed, `mypy app` 2 errors in unchanged agents files.

Round 1:

- Frontend: `tsc -b` clean (fixed 4 errors in `explorer-detail.tsx` and `home-pinnables.ts`); eslint on changed files: 0 errors (1 old warning in `button.tsx`); vitest dashboard, database-explorer, components/ui: 17 files, 82 passed.
- Backend: ruff on changed files clean; unit `test_home_and_explorer_insights.py` 28 passed; `mypy app`: 2 errors in unchanged `agents/memory.py` and `agents/capability_center.py` (not from this group).
