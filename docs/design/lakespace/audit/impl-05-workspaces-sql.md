# Implementation report: 05 Workspaces · SQL, explorer and sharing

Agent: `05-workspaces-sql`, 2026-12-02. Not committed. Images are in
`.lakespace-audit/shots/05-workspaces-sql/` (`<frame>-<theme>.png`, composites
`<frame>-<theme>-comp.png` with the design on the left, `design/` for the
converted design frames). The harness mocked `/api/**` at 1444×900 against
the running Vite server.

## Counts

| State | Frames |
| --- | --- |
| Match in light and dark | 02m, 02q (2) |
| Built and shot in light and dark; differences wait on an owner decision listed below | 02, 02c, 02d, 02f, 02n, 02o, 02p (7) |
| Earlier `fixed`, not reworked here | 02e, 02i, 02j (3) |
| Partly built, not shot | 02k (Move to…, Delete file added) (1) |
| Not built | 02b, 02g, 02h, 02l, 02r, T3, 02s, 02t, 02u, 02v, 03 (11) |

None of the 24 frames is marked finished unless it reached `match`.

## Frames

| Frame | Status | Measured (built vs design) | Built |
| --- | --- | --- | --- |
| 02 SQL editor | Built, open decisions | Result toolbar: search x 1201, columns x 1229, time-split bar 1349,488 44×4, download x 1399. All four match the design. DECIMAL values keep their scale (`4,812,330.00`). | Result search, Columns menu, filter chips, compile/execute split bar with tooltip. Column kinds and decimal scale come from the engine column types. The status bar reads `Ln, Col · 1 problem · SQL · Spaces 2`. Not built: the keyboard-shortcuts button. |
| 02c Switch workspace | Built, open decisions | Rows and descriptions as designed | Each shared workspace says "Roles X, Y", "Not shared yet" or "Shared by owner with roles", read from its shares. Adds **Manage workspaces**, which opens a new Manage workspaces dialog (share, rename, delete for owners; Create workspace). Role member counts are not shown: see decisions. |
| 02d Create workspace | Built, open decisions | Dialog is 480 wide (match). It sits at y 120; the design has y 110, and the gap comes from the shared Dialog placement. Radio cards 52 high, member rows 40 high, footer 52 high: all match. | New `explorer/create-workspace-dialog.tsx`: Name, **Only me** or **Shared** radio cards, a Roles segment, **Add a role** with a default access, the member list (owner first, then roles with access and ×), the RULES §10 callout, and "You can change sharing later." with Cancel / Create workspace. Create workspace calls `createSpace` and then `setShares`. It replaces the old name-only dialog. |
| 02f Tab menu | Built, open decisions | Items and order match | Adds Duplicate, Copy link, Close saved tabs, Reveal in workspace and Pin/Unpin tab (pinned tabs sit first and survive Close other/all). Download is removed. Two gaps: the menu opens at the pointer rather than under the tab, and **Move to workspace** is missing (see decisions). |
| 02m File right-click | Match | Items, shortcuts and separators match. The open row keeps the lake ring. | Open, Open to the side (shown only when a split exists), Rename F2, Duplicate ⌘D, Move to…, Copy path, Download, Show history, Delete ⌫. Duplicate and Show history are wired. |
| 02n Query details | Built, open decisions | Title 853,486 and dl y 489 match the design | Properties (Query ID, Status, Run as, Database, Started, Rows returned). "Where the time went": a Compile / Execute / Read rows bar, stat cards, Copy query ID, Ask Astro why. |
| 02o Query running | Built, open decisions | Toolbar and status bar match | A **Stop** button, "Running X s" in the status bar, and **Keep running in the background**. The progress bar is indeterminate with no rows-scanned caption, because the API reports no progress. |
| 02p Query error | Built, open decisions | Card and facts match | A danger card with a plain title. "Line X, column Y. Did you mean Z?" comes from the column completions the role can read. Replace with Z, Ask Astro to fix, Copy error, then Query ID / Run as / Error code. The editor shows the problem underline, a gutter dot and a hover message. |
| 02q Result column menu | Match | Menu y 538 (match); width 220 (match); x 1065 against 1084, because the mock's column widths differ; height 248 against about 255 | The header label reads `REVENUE · DECIMAL(18,2)`, followed by Sort asc/desc with a check, Filter values…, Chart this column, Copy column, Copy name, Hide column. |
| 02k File menu | Partial | not shot | Adds **Move to…** and **Delete file** through the explorer dialogs. Missing: Save as task and Editor settings. |
| 02b, 02g, 02h, 02l, 02r, T3, 02s–02v, 03 | Not built | none | I ran out of time in this pass. 03 belongs with the `06-workspaces-notebook` agent. 02g also needs the audit decision below. |

In every built frame the design omits the Query history panel while the page
keeps it open. This moves the results panel up in 02n, 02o and 02p.

## Backend and contract changes

- `backend/app/modules/query/column_types.py` (new): `display_type(s)` turns the
  driver's `(type_code, length, scale)` into SQL names such as `DECIMAL(18,2)`,
  `BIGINT` and `VARCHAR`.
- `backend/app/modules/query/router.py`: `QueryResponse` gains
  `engine_roundtrip_ms`, `fetch_ms` and `column_types: list[str] = []`, filled
  from the existing `QueryResult`. These are additive, optional fields.
- `backend/tests/unit/test_query_column_types.py` (new): the type mapping and an
  execute-endpoint contract test.
- Frontend `QueryResponse` type: adds the optional `column_types`, `total_ms`,
  `nova_ms`, `engine_roundtrip_ms`, `fetch_ms`, `nova_execution_id` and
  `engine_query_ids`.

## Migration needed (not written)

1. **People sharing (02d "People" segment):** the
   `nova_meta.config_workspace_shares` table needs a principal column with a
   kind (`role` | `user`), plus RLS for it. Shares are role-only today.
2. **Workspace edit history with who/role (02g):**
   `config_workspace_file_versions.user_name` stores the namespace, not the
   editor. This needs either an `editor_principal`/`editor_role` column on
   versions, or an audit RLS policy that lets workspace members read version
   audit rows for that workspace.
3. **Pinned tabs across devices:** these are stored per browser today. They
   would need a per-user preference row.

## Owner decisions needed

- **02n:** the design's Queue stage does not apply, because Nova refuses work
  instead of queueing it. Engine counters (rows scanned, bytes, cache, peak
  memory) and Open query profile need a profile capture on every worksheet run.
  Accept the gap, or approve capture.
- **02o:** a determinate progress bar needs engine progress in the API.
- **02c/02d:** role member counts need admin reads of `sys.role_edges`, so they
  are not exposed to callers. Accept "Everyone with this role".
- **02f:** **Move to workspace** needs an atomic cross-workspace move in
  `backend/app/modules/workspaces/`.
- **02f:** should the context menu open at the pointer or anchored under the tab?

## Shared component findings

- The `components/ui/dialog.tsx` placement anchors at y 120; the 02d design has
  y 110.
- `ContextMenuShortcut` text becomes part of the item's accessible name. I
  worked around it with `aria-label` on Close. An `aria-hidden` shortcut in
  the primitive would fix it everywhere.

## Docs

`frontend/src/features/docs/content/sql/01-sql-workspace.md` now covers the
following:

- Stop and Keep running in the background;
- the time split;
- the result search, filters, hidden columns and column menu;
- Query details;
- the new error card and Replace with;
- the file, row and tab menus, including pinned tabs;
- the Create workspace flow and Manage workspaces, with the rule that sharing
  gives access to files, not data.

## Commands and results

| Command | Result |
| --- | --- |
| `pnpm exec tsc -b --noEmit` (frontend) | No errors in `features/workspaces`. The remaining errors are in other agents' files (native-dataviz, notebook-editor). |
| `pnpm exec eslint <11 changed files>` | 0 errors, 14 warnings (react-refresh exports, plus older `any` in index.tsx) |
| `pnpm exec vitest run --maxWorkers=2 src/features/workspaces` | First run: 2 failed. The causes were `locateEntry` with a mock that has no `spaces`, and a Close item whose accessible name included `⌘W`. After fixing both: 130 of 131 passed, then `workspace-tab-strip.test.tsx` passed 7/7 on rerun. |
| `uv run pytest tests/unit/test_query_column_types.py tests/unit/test_query_success_contract.py` | 31 passed |
| `uv run ruff check` on the changed backend files | passed |
| `uv run mypy app` | 12 errors in 7 files, none in `app/modules/query/` (they are in workspaces/studio_files, viz/favorites and agents/capability_center, owned by others) |
