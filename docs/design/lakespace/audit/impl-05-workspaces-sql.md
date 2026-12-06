# Implementation report: 05 Workspaces · SQL, explorer and sharing

Agent: `05-workspaces-sql`, sixth pass 2026-12-05 (fifth, fourth, third and
second passes below it). Nothing is committed.

## Sixth pass (2026-12-05, round 6)

Owner decisions applied: per-group editor state (02s–02v, 02m), the 02b Astro
panel in the assistant module, the T3 rail following `SPACE_RAIL`, preferred
names of share members, aggregate role member counts, and rename, access and
Astro events in History. Shots: `.lakespace-audit/shots/05-workspaces-sql/`,
`<frame>-<theme>-comp.png` (frame | app) and `<frame>-<theme>-diff.png`.

| Frame | Diff % light | Diff % dark | Status | Note |
| --- | --- | --- | --- | --- |
| 02b Astro edit review | 6.95 → 6.11 | 7.06 → 6.21 | blocked | Built: file header (lake tile, **Sees this file · as ANALYST**, **Astro**, + and ×), lake question bubble, change card (file, **+2 −1**, **Reject**, **Accept**), one-row composer **Ask about this file**. Remaining: panel 352 px (frame 300; the A-series minimum is 320, inkonsistensi antar set frame), the dry-run line (no dry run exists), History button kept, grid histograms |
| 02s Split right | — → 8.67 | — → 8.49 | blocked | Group B role pill: frame FINANCE, but one session has exactly one active role (identity contract); 244 px panel vs 220 in the ws_astro kit (s1 frames use 244); simplified group toolbar in the kit; **Spaces 2** in the status bar |
| 02t Resize groups | — → 8.56 | — → 8.30 | blocked | As 02s; the lake guide spans the groups box, not the full height |
| 02u Drag a tab out | — → 6.37 | — → 6.05 | blocked | As 02s for the toolbar; drop target follows the editor's proportions |
| 02v Split down + editor menu | — → 4.80 | — → 4.72 | blocked | Menu, labels and shortcuts match. Remaining: FINANCE role in group B (as 02s); the frame's top group is about 324 px, under the 360 px group minimum of 02t; distribution strip and Query history bar in group B; times are data |
| 02m File right-click | 3.99 → 3.94 | 4.05 → 4.03 | blocked | **Open to the side** built. Remaining: frame shows an unsaved dot on margin_by_plan.sql and Ln 9, Col 34 (harness state), extra forecast_q4.ipynb row and user card are data |
| T3 Tablet | 3.71 → 3.51 | 3.86 → 3.66 | blocked | Rail now Home, Workspaces, Explorer, Agents, Semantics, Monitor, Govern, Admin. Remaining: avatar 24 vs 32 px, tree row pitch |
| 02d Create workspace | 5.52 → 5.55 | 4.78 → 4.81 | blocked | Content now matches (**12 people with this role**, **5 people with this role**). Remaining: the dialog sits 8 px lower and is 4 px taller than the frame |
| 02g Edit history | 5.87 → 6.35 | 6.00 → 6.48 | blocked | Events built (renamed, changed access, created, shared, **accepted an Astro edit in**). Remaining: the harness opens the personal workspace (frame: Sales analytics), 12-hour times, one event per shared role (frame joins SALES_READ, FINANCE), footer copy (no 90-day retention exists), avatar tones |

### Sixth-pass changes

- **Editor groups:** `editor-groups.ts` (per-group state, refs and setters,
  at most two groups, 360 px minimum), `group-splitter.tsx`,
  `tab-drop-overlay.tsx`; `workspace-tab-strip.tsx` (Split right/down,
  **Editor menu**, group commands, tab drag-out); `index.tsx` (each group owns
  its tabs, run, results and Run all; one global Monaco instance follows the
  focused group; shortcuts ⌘\, ⌘K ⌘\, ⌃⌘→, ⌘K W); explorer **Open to the side**
  and **A**/**B** badges; history file column and **Current file**.
- **Astro (assistant module):** `assistant-panel.tsx` gets a file-review mode
  used only while a workspace file is bound (`fileReview`); `assistant-composer`
  `compact`; `message-list` marks the user bubble; the provider carries the
  open file's pending change (`fileChange`). Home and other pages keep the A1
  panel, and Studio has its own chat (checked visually).
- **People, counts and events (0068):** `workspace_member_names()` (members
  only), `config_workspace_events` filled by triggers, `edit_source` on
  versions; endpoints `/role-member-counts` and `/spaces/{id}/events`.
- **Result grid (notebook request):** numbers of five characters or fewer fit
  their header (frame 03: CHURN_RATE 120, SEATS 90); frame 02 widths stay.
- **Shared files:** `components/ai-elements/file-tree.tsx` (`trailing` slot),
  `components/layout/app-sidebar.tsx` and `data/sidebar-data.ts` (T3 rail and
  menu items that open in a new tab).
- **Fixed:** the create dialog crashed when the counts response had no
  `counts`.
- **Docs:** `sql/01-sql-workspace.md` (two files side by side, the Astro card,
  History events, names and counts) and `getting-started/03-navigating.md`
  (tablet rail).

### Sixth-pass checks

- PG17 fixture (`native-dataviz-pg-20261113`, 55433): people tests 11/11
  twice, after one transient `MetadataOutcomeUnknown` in the preferred-names
  test; workspaces, files and service suites 96 passed. 0067 from `origin/main`
  was copied in for these runs and removed afterwards.
- Backend: ruff and mypy clean for workspaces; unit `test_workspace*.py` 69
  passed. `test_ml_boundary_hardening` fails to import scipy on Darwin 27
  (environment, unrelated).
- Vitest (`--maxWorkers=2`): workspaces, components/layout, components/ui,
  docs and assistant: 68 files, 488 tests passed. One earlier full run failed
  the new result-grid header test (canvas text width depends on font loading);
  the width now comes from fixed per-character sizes and the rerun passed.
  The same earlier run caught the create-dialog crash, now fixed.
- ESLint on changed files: 0 errors. `tsc`: only 3 errors in
  `database-explorer/explorer-detail.tsx` (another group's file).
- 0068 is still the next number: `origin/main` ends at 0067.
- Screens judged in light, dark and phone (Astro beside a file); Home with
  Astro open and Studio checked unchanged.

## Fifth pass (2026-12-05, round 5)

Same images and rules as the fourth pass. Device chrome (the phone and tablet
OS status bar and the phone home indicator) is pasted from the frame in the
harness, because it is not app UI.

| Frame | Diff % light | Diff % dark | Status | Note |
| --- | --- | --- | --- | --- |
| 02d Create workspace | 5.52 | 4.78 | blocked | Owner row now shows the owner's preferred name ("Dwicky F.", **DF**). Remaining: other people's names (preferences are personal by RLS; reading them needs a policy change outside the allowed migration) and role member counts (admin-only) |
| 02g Edit history | 5.87 | 6.00 | blocked | Added **+N −M** per version and initials from the name ("Sara M." → **SM**). Remaining: rename, access-change and Astro events. Audit rows deliberately hold no file names, paths or permission values (0014), so this needs an audit-contract change, not only a migration |
| T3 Tablet | 3.71 | 3.86 | blocked | Built: 76 px rail with 72×56 items and 52×30 indicator, 52 px top bar with the trail over the title, 44 px **Search** and **Astro**, **Files** in the top bar, drawer over the content. Remaining: rail sections (frame: Workspaces, Explorer, Agents… as links; app: Home, Studio, Develop… with menus) are a shell IA decision; rail avatar 24 vs 32; tree row pitch |
| P7 Phone | 6.75 | 6.66 | blocked | Built: full-screen Run all results (summary, chips, **Results 2 of 5**, touch rows, failure note, **Run all again**, **On failure**). Remaining: a 1 px offset from the frame's phone outline and text rasterization; the frame's dark icons for back and the On failure chevron are missing (inkonsistensi data frame) |
| 02b Astro edit review | 6.95 | 7.06 | blocked | Built: review bar, inline diff with both line numbers, changed-text mark, per-change **Reject**/**Accept**, **Accept all**/**Reject all**, results note, **Reviewing Astro changes**, **Unsaved changes**. Remaining: the Astro panel (header, 300 px width, bubble colour, change card with dry-run line) belongs to the assistant panel; the grid's column histograms are drawn off in the frame |
| 02s–02v Split editors | — | — | blocked | Not built. The page keeps one editor, one result set, one Run all state and one history in `features/workspaces/index.tsx`; two groups need that state per group (an editor-group owner), which is its own piece of work |
| 02m File right-click | 3.99 | 4.05 | blocked | **Open to the side** waits for 02s–02v |

Other frames are unchanged from the fourth pass.

### Fifth-pass changes

- **Migration renumbered to 0068** with its rollback, PG17 test
  (`test_metadata_workspace_people.py`) and `METADATA_OWNERSHIP.csv` note.
  **The number must be checked against `main` when this branch merges:** PR #478
  holds `0067_proxy_sign_in.sql`, and the loader requires consecutive numbers, so
  0068 loads only once #478's 0067 is present. Tested with #478's 0067 copied in
  temporarily (people, workspaces, files and service PG tests: 104 passed), then
  removed.
- **Workspaces:** `phone-run-all.tsx` and `run-all-text.ts` (P7);
  `inline-rewrite-review.tsx` and `reviewLines` in `rewrite-blocks.ts` (02b,
  replacing the floating card in the SQL editor; notebooks keep `RewriteReview`);
  accepting some changes applies only those hunks; History **+/−** counts;
  preferred name in the create dialog.
- **Shared files (components/layout):** `top-bar.tsx` (Medium trail over title,
  action slot, 44 px Search and Astro, role pill hidden on Medium),
  `app-sidebar.tsx` (Medium rail items), `authenticated-layout.tsx` (76 px
  rail), new `top-bar-actions.ts`.
- **Docs:** `sql/01-sql-workspace.md` covers the phone Run all screen, review of
  Astro's changes, History +/− and the tablet **Files** button.

### Fifth-pass checks

- Vitest (`--maxWorkers=2`): workspaces, components/layout, components/ui and
  docs: 39 files, 231 tests passed; new tests for the phone view, inline review,
  top-bar slot and preferred name passed.
- ESLint on changed files: 0 errors. `tsc`: no errors in changed files; the
  remaining errors are in database-explorer, native-dataviz and
  `notebook/insert-point.ts` (other groups, pre-existing).
- Ruff on changed backend files: passed.
- Screens judged light, dark and phone; Home, Dashboards and Studio checked at
  tablet width after the shell change.

## Fourth pass (2026-12-05, round 4)

Images: `.lakespace-audit/shots/05-workspaces-sql/<frame>-<theme>-comp.png`
(design left, build right) and `<frame>-<theme>-diff.png`. "inkonsistensi data
frame" marks a frame whose own data disagrees with itself (owner decision); the
harness data follows the frame where it can.

| Frame | Diff % light | Diff % dark | Status | Note |
| --- | --- | --- | --- | --- |
| 02 SQL editor | 3.70 | 3.78 | match | inkonsistensi data frame: **Tables 5** with 3 listed; shell user name |
| 02c Workspace switcher | 3.86 | 3.98 | match | People sharing built: "Roles SALES_READ, FINANCE · 1 person", "Priya R., Dwicky F. and 2 others". Display names are user names in the harness (inkonsistensi data frame); results panel under the menu is harness state |
| 02d Create workspace | 5.52 | 4.78 | blocked | Built: **Roles 2 · People 1** tabs, **Add a person by user name**, people shares. Remaining: owner row shows the user name (there is no display-name store), role rows say "Everyone with this role" (no member counts are readable by a non-admin) |
| 02e Rename tab | 2.71 | 2.84 | match | Unchanged |
| 02f Tab menu | 3.13 | 3.30 | blocked | **Move to workspace** works (backend, edit rights in both workspaces). It opens a submenu of workspaces, so the item shows a chevron the frame does not draw |
| 02g Edit history | 5.86 | 5.99 | blocked | Built: editor and role per change ("Sara M. edited", "as SALES_READ", version bar "Sara M. edited this file"). Remaining: +/− counts, rename, share and Astro events and the shared-workspace context need an audit feed beyond file versions |
| 02i Run options | 3.78 | 3.77 | blocked | Unchanged; **No limit** note is the owner's decision |
| 02j Database picker | 4.27 | 4.40 | match | inkonsistensi data frame: 5 databases vs 3 in the explorer. "Slow" is not shown: there is no catalog latency data, so it is not invented |
| 02k File menu | 4.46 | 4.59 | match | Unchanged |
| 02l Add new | 4.17 | 4.33 | match | Unchanged |
| 02m File right-click | 3.99 | 4.05 | blocked | **Open to the side** waits for split editors (02s–02v), not built |
| 02n Query details | 4.68 | 4.85 | blocked | Engine statistics; contract below |
| 02o Running | 3.40 | 3.57 | blocked | Engine progress; contract below |
| 02p Unknown column | 3.64 | 3.80 | match | inkonsistensi data frame: column 15 vs reference at 12, "Saved just now" |
| 02q Column menu | 3.70 | 3.84 | match | The header arrow is hidden while the column menu is open; the checked **Sort descending** shows the order (owner decision) |
| 02h Chart view | 10.96 | 10.55 | blocked | Unchanged |
| 02y Run all | 4.26 | 4.19 | blocked | Built to the frame: chip strip, Results · History · Chart, summary and **Export**. Remaining: 244 px panel vs the frame's 220, "sales_db" label, breadcrumb, tab widths, status bar text |
| 02z Run all failed | 4.84 | 4.76 | blocked | As 02y, plus **Fix with Astro** as a secondary button |
| T3 Tablet | 10.88 | 4.58 | blocked | Shell status bar, rail and top-bar **Files** action not built this pass |
| P7 Phone | 12.92 | 12.40 | blocked | Run-all results view not built this pass |
| 02b, 02s–02v | — | — | blocked | Not built this pass |

### Fourth-pass changes

- **PG migration 0068** (renamed from 0067 in the fifth pass; `backend/metadata_migrations/0068_workspace_people_and_editors.sql`,
  reversal in `rollback/`): `principal_kind` (`role` | `user`) on
  `config_workspace_shares` with the key `(workspace_id, principal_kind,
  role_name)`; `workspace_permission` grants a user share to that principal
  whichever role is active; a share with the owner and a kind change are
  refused; audit keys carry the kind. `edited_by` / `edited_role` on
  `config_workspace_file_versions`, set by the trigger from the actor context
  (not client-writable). `workspace.pinned_tabs` joins the personal preference
  keys. Existing rows keep their values; the reversal removes only user shares,
  whose audit history stays.
- **Backend:** `SpaceService.set_shares` takes `role` or `user` shares and
  checks each exists; `POST /workspaces/move-to-space` moves a file in one
  metadata transaction (edit rights checked on both workspaces by the service
  and by RLS); versions return `edited_by` / `edited_role`; workspace state
  saves `pinned_tabs`.
- **Frontend:** People sharing in **Create workspace** and **Share**; switcher
  descriptions for people; pinned tabs saved with the account (old browser
  pins carried over once); tab menu **Move to workspace**; History shows who
  edited and as which role; Run all header (02y/02z); 02q arrow.
- Docs: `sql/01-sql-workspace.md` (people sharing, editors, pinned tabs, Move to
  workspace, Run all header).
- Not changed: the **Share with roles…** menu label, because native Dataviz's
  share dialog quotes it (another group's folder).

### Engine contract for 02n / 02o (for the engine lane)

| Field | Shown as | Likely source |
| --- | --- | --- |
| `rows_scanned` | Rows scanned | Query profile `ScanRows` summed over scan nodes |
| `bytes_read` | Data read | Profile `ScanBytes` / audit `scanBytes` |
| `cache_hit_ratio` | Cache | Data-cache hit and read bytes in the scan profile |
| `peak_memory_bytes` | Peak memory | Audit `memCostBytes` / profile `QueryPeakMemoryUsage` |
| `queue_ms` | Queue time | Profile `QueueTime` / resource-group pending time |
| `profile_id` | **Open query profile** | Query id of the stored runtime profile |
| `progress.rows_scanned`, `progress.estimated_rows`, `progress.bytes_read` | "2.1M of about 4.9M rows scanned · 134 MB read" while running | Runtime profile or `current_queries` polled by query id; estimate from the plan's cardinality |

All values are per statement, for the caller's own query only, and must not
include plan text with literals or credentials.

### Fourth-pass checks

- PG17 (disposable fixture, its expired TLS certificate regenerated):
  workspaces, files, service, people (new, 8 incl. revert/reapply),
  nova_users and viz suites: 214 passed.
- Backend unit: 14,427 passed, 7 failed. All 7 fail without this change:
  6 scipy import errors on Darwin 27, and `test_the_navigation_guide_names_every_menu_and_tab`
  (no `title:` entries in `sidebar-data.ts`, unchanged here). 3 ML modules
  that cannot import scipy were skipped from collection. Ruff on changed files
  clean. mypy: 2 errors in `agents/memory.py` and `capability_center.py`, not
  touched.
- Vitest (`--maxWorkers=2`) workspaces, docs and components/ui: 34 files, 203
  tests passed. tsc: only the existing `notebook/insert-point.ts` error.


## Third pass (2026-12-05)

Images for every frame: `.lakespace-audit/shots/05-workspaces-sql/<frame>-{light,dark}-comp.png`
(design left, build right) and `<frame>-{light,dark}-diff.png` (heatmap). Zooms
of the region under test are in `zoom/`. "Before" is the first shot of this pass.

| Frame | Diff % light (before → after) | Diff % dark (before → after) | Deviations (before → after) | Status | Remaining reason |
| --- | --- | --- | --- | --- | --- |
| 02 SQL editor | 4.18 → 3.70 | 4.18 → 3.78 | 2 → 1 | blocked | Frame data says **Tables 5** but lists 3; shell user name (shell group) |
| 02r Autocomplete | 3.95 → 3.31 | 3.99 → 3.37 | 6 → 0 | match | Popover 420×184 at the frame's x/y; rows 26 px, pitch 27; text anti-aliasing only |
| 02l Add new | 4.25 → 4.17 | 4.34 → 4.33 | 1 → 0 | match | Design glyphs; text anti-aliasing only |
| 02k File menu | 4.60 → 4.46 | 4.68 → 4.59 | 0 → 0 | match | Role pill and database picker 2 px wider from Figma text width |
| 02c Workspace switcher | 3.14 → 3.89 | 3.23 → 4.01 | 4 → 3 | blocked | "· 1 person", "Priya R., Dwicky F. and 2 others" and display names need people sharing (migration now allowed, not yet written). Diff rose because the frame's results panel is now rendered |
| 02e Rename tab | 3.42 → 2.71 | 3.39 → 2.84 | 4 → 0 | match | Input 26 px, popover 1 px higher, no ring on ⋮; text AA only |
| 02f Tab menu | 3.59 → 3.17 | 3.71 → 3.33 | 2 → 1 | blocked | **Move to workspace** needs a cross-workspace move in the backend |
| 02i Run options | 4.64 → 3.78 | 4.62 → 3.77 | 6 → 1 | blocked | Built Run selection, Explain plan, Estimate cost, Row limit and the trigger ring. **No limit** shows "Up to 10,000" (owner decision) |
| 02j Database picker | 4.80 → 4.27 | 4.94 → 4.40 | 3 → 1 | blocked | The frame lists 5 databases and a "Slow" catalog while its explorer lists 3; there is no catalog-speed data |
| 02m File right-click | 4.58 → 3.99 | 4.59 → 4.05 | 3 → 1 | blocked | **Open to the side** appears once split editors (02s–02v) exist |
| 02n Query details | 5.03 → 4.68 | 5.15 → 4.85 | 5 → 4 | blocked | Rows scanned, data read, cache, peak memory and **Open query profile** need engine statistics the backend does not collect; the old frame has no query history |
| 02o Running | 3.75 → 3.40 | 3.87 → 3.57 | 3 → 2 | blocked | "2.1M of about 4.9M rows scanned · 134 MB read" needs engine progress |
| 02p Unknown column | 4.15 → 3.64 | 4.27 → 3.80 | 5 → 1 | blocked | Hover card now 598,214,260×46 as designed. The frame says column 15 (the reference starts at 12) and "Saved just now" |
| 02q Column menu | 4.05 → 3.70 | 4.15 → 3.84 | 2 → 1 | blocked | The frame checks **Sort descending** but shows no sort arrow; the build shows the arrow |
| 02h Chart view | 11.08 → 10.96 | 10.64 → 10.55 | 3 → 3 | blocked | Unchanged this pass (the highlight follows the dashboard version, owner decision) |
| T3 Tablet | 52.87 → 10.88 | 6.12 → 4.58 | layout missing → 4 | blocked | Built: 320 px drawer (44 px header, search and rows, footnote, swipe to close), 56 px toolbar with Run, Run all and the "ANALYST · sales_db" pill, 300 px editor, grip, no history or status bar. Remaining: the shell's status bar, rail and top-bar **Files** action (shell group), 40 px result rows |
| P7 Phone | 12.92 | 12.40 | not built | blocked | Not built in this pass |
| 02y / 02z Run all | 6.17 → 6.01 / 6.92 → 6.77 | 6.14 → 5.97 / 6.88 → 6.73 | 3 / 3 | blocked | Owner decided to follow the frame (Results/History/Chart tabs, rail closed, Export); not built yet |
| 02b, 02s–02v, 02d, 02g | — | — | not built | blocked | Not built in this pass. Migrations for 02d, 02g and per-user pinned tabs are now allowed |

### Third-pass changes

- **Design icons.** `components/ui/design-icon.tsx`, `design-icon-paths.ts` and
  `design-icons.ts` draw the source glyphs (`icons.json`, 1.33 px stroke at every
  size). `features/workspaces/icons.ts` maps the group's icons to them. Every
  group-05 file outside the notebook uses it, including the database picker.
- **Autocomplete.** `sql-completion-popover.tsx` replaces Monaco's suggest widget
  and keeps Monaco's provider, keys and `aria-activedescendant`. The details pane
  shows the row count, columns and function signatures (`/functions`). Tests
  cover lists, arrows, Enter, Tab, Escape, click and screen-reader focus.
- **Explorer order.** Files can be dragged or moved with Alt+↑/↓. The order is
  kept per browser (`nova.workspaces.tree-order.<space>`), and name order is
  the default.
- **Explorer details.** "Saved 2 min ago" comes from `updated_at`, and Snowflake
  catalogs show the cloud glyph (`hosted-catalogs.ts`).
- **Run options (02i).** The menu adds Run selection (⌥↵), Explain plan (⌘E),
  Estimate cost (`EXPLAIN COSTS`) and Row limit. The row limit is kept per
  browser (`row-limit.ts`, default 1,000).
- **Tablet (T3).** A touch layout for windows 640–1023 px wide.
- **Backend.** `QueryRequest.max_rows` now allows up to 10,000
  (`MAX_RESULT_ROWS`). The default of 500 stays for API clients, and
  `tests/unit/test_query_row_limit.py` covers the new limit.

### Third-pass shared component changes

| File | Change |
| --- | --- |
| `components/ui/dropdown-menu.tsx` | Design glyphs. An open trigger gets a 2 px lake outline at offset 0, which a caller can turn off with `data-[state=open]:outline-none`. A disabled item uses `text-disabled` instead of 50% opacity |
| `components/ui/popover.tsx` | Same open-trigger outline |
| `components/ui/context-menu.tsx`, `select.tsx` | Design glyphs |
| `components/ai-elements/file-tree.tsx` | 1 px row gap. Row height, indent and padding read CSS variables (`--tree-row-h`, `--tree-pad`, `--tree-indent`, `--tree-file-shift`), with the desktop values as defaults |

### Third-pass checks

| Check | Result |
| --- | --- |
| Vitest `--maxWorkers=2` on `features/workspaces`, `components/ui` and `features/docs` | 33 files, 201 tests passed |
| `tsc -b` | No errors in changed files. Errors remain in `native-dataviz/dashboard/*`, `database-explorer/explorer-detail.tsx` and `workspaces/notebook/insert-point.ts`, which are not changed in this pass |
| ESLint on changed folders | Two errors in the unchanged `editor-settings.tsx` |
| Backend | Ruff passes on changed files. `test_query_row_limit.py` has 11 passed. Full mypy has 2 errors in the unchanged `agents/memory.py` and `agents/capability_center.py` |
| Live checks | Explain plan and Estimate cost were not run against the live engine in this pass |


## How the frames were checked

The coordinator's precision standard applies: a frame is `match` only when its
computed-style checklist has no deviation. Otherwise it is `blocked`, with the
reason.

- **Images.** They live in `.lakespace-audit/shots/05-workspaces-sql/`:
  - `<frame>-<theme>.png` is the built page.
  - `<frame>-<theme>-comp.png` puts the design on the left and the build on the right.
  - `<frame>-<theme>-diff.png` is the whole-frame heatmap. `-diff-crop.png` is the
    heatmap of the region under test.
- **Render conditions.** The harness mocks `/api/**` with the frame's data. It
  runs at the frame's viewport (1440×900, T3 820×1180, P7 390×844) in light and
  dark, against the running Vite server.
- **Sources.** Design numbers come from `docs/design/lakespace/source/` (`s1.mjs`,
  `st_data.mjs`, `ws_astro.mjs`, `mob_space.mjs`, `kit.mjs`), `tokens.json` and
  `SPEC.md`.
- **Diff %.** This is the share of pixels that differ.
- **Residual difference.** Even in matching regions, 1–2 px text-baseline and
  glyph differences between Figma and Chromium rendering leave about 4% of
  pixels different.

## Frames

Deviation counts are the computed-style checklist items that differ from the
source (position, size, colour token, radius, type, content).

| Frame | Diff % light (before → after) | Diff % dark (before → after) | Deviations (before → after) | Status | Images |
| --- | --- | --- | --- | --- | --- |
| 02 SQL editor | 4.24 → 4.18 | 4.26 → 4.18 | 6 → 2 | blocked | `02-{light,dark}-comp.png`, `02-{light,dark}-diff.png`, `02-*-diff-crop.png` (editor 3.87%) |
| 02k File menu | 4.64 → 4.60 (menu crop 4.64) | 4.84 → 4.68 (menu crop 4.79) | 5 → 0 | match | `02k-*-comp.png`, `02k-*-diff.png`, `02k-*-diff-crop.png` |
| 02l Add new | 4.26 → 4.25 (menu crop 7.59) | 4.33 → 4.33 (menu crop 7.43) | 5 → 1 | blocked | `02l-*-comp.png`, `02l-*-diff.png`, `02l-*-diff-crop.png` |
| 02h Chart view | not built → 11.08 | not built → 10.64 | not built → 3 | blocked | `02h-*-comp.png`, `02h-*-diff.png` |
| 02r Autocomplete | not built → 3.95 | not built → 3.99 | not built → 6 | blocked | `02r-*-comp.png`, `02r-*-diff.png` |
| 02y Run all running | not built → 6.17 | not built → 6.14 | not built → 3 | blocked | `02y-*-comp.png`, `02y-*-diff.png` |
| 02z Run all failed (unknown table) | not built → 6.92 | not built → 6.88 | not built → 3 | blocked | `02z-*-comp.png`, `02z-*-diff.png` |
| T3 Tablet | 52.85 | 6.07 | touch layout not built | blocked | `T3-*-comp.png`, `T3-*-diff.png` |
| P7 Phone | 12.87 | 12.35 | touch layout not built | blocked | `P7-*-comp.png`, `P7-*-diff.png` |
| 02b Inline rewrite review | — | — | not built | blocked | — |
| 02g Edit history | — | — | not built | blocked | — |
| 02s–02v Split editors | — | — | not built | blocked | — |

### Fixes in this pass and what remains

#### 02 SQL editor

**Fixed:**

- **Numeric column widths.** ORDERS is 110, REVENUE 130, AVG 104 and FIRST 116,
  measured as `[40,458,110,130,104,116]`. The rule is: whole numbers 110,
  decimals 104, then 130/150 by the longest value; dates 116; booleans 90. The
  last column fills the remaining width.
- **Line-number gutter.** The right edge is now at 509, as designed.
- **Distribution caption.** The offset is now 3 px.

**Remaining:**

- The explorer tree is sorted by name; the design orders it Sales, ML, Finance.
  This needs an owner decision.
- The sidebar user name is owned by the shell group.

#### 02k File menu

**Fixed:**

- The menu now measures 230 wide at x 1190, y 124, as designed.
- Format SQL shows ⇧⌥F, and both ⇧⌥F and ⌘⇧F work.
- Save as task and Editor settings are present.
- The separator inset is now 4 px, the shared fix described below.

#### 02l Add new

**Fixed:**

- **Start from a template** is a submenu built from the starter templates.
- The upload and template rows sit after a separator.
- Shortcut keys show as 18 px boxes.
- The submenu chevron is hidden.
- The separator inset is 4 px.

**Remaining:**

- The Figma icon glyphs for Notebook and SQL file differ from lucide. This needs
  an owner decision on the icon set.

#### 02h Chart view

**Built:** `chart-visualization.tsx` was rewritten.

- **Builder panel (248 px).**
  - Chart type: six options.
  - X axis with its time grain.
  - Y series with an aggregate, and Add series.
  - Group by, showing "N of M values".
  - Sort, Stack bars and Value labels.
- **Chart header.** An automatic title and subtitle, with a legend that has a
  caption.
- **Bars.** Grouped bars with 3 px rounded tops, and a hover band.
- **Axes and tooltip.** Compact ticks, and a 176 px tooltip that reads "Week of …".
- **Toolbar.** Download chart as image (`chart-image.ts`), Maximize results,
  and a separator before the filters.
- **Row count.** It follows the active filters.

**Remaining:**

- The y-axis ticks are chosen by Recharts. There is no `$`, because the column
  has no currency.
- The ORDER_WEEK "Q3 2026" date-range chip is not built.
- The History panel stays open, but the design omits it.

#### 02r Autocomplete

**Fixed:**

- Tables and views are marked as such, and column types come from the backend.
- A details panel lists a table's columns.
- `sales_db.re` lists both objects and schemas.
- Rows are 26 px high, with a footer hint.

**Remaining:** the Monaco suggest widget cannot be restyled to the frame's
geometry without replacing the widget.

- The widget is 430 px wide against 220.
- The details panel is 330 px against 200.
- The widget anchors at the word start (x 631 against 584).
- The kind label is not right-aligned.
- There is no "6 rows" count and no function suggestions.
- The footer is not drawn as key boxes.

#### 02y Run all running

**Built:**

- The results header shows "Running X of Y queries" with Cancel Ns.
- The status bar shows "Running X of Y".
- The running gutter mark is visible. It used an undefined `--lake` token and
  now uses `--accent-lake`.

**Remaining:** the design shows an older tab set (Results / History / Chart), a
collapsed nav rail and an Export button. This needs an owner decision.

#### 02z Run all failed (unknown table)

**Built:**

- `Unknown table` is parsed from the engine message.
- The title reads "Table 'returns_q3' was not found in sales_db".
- The editor underlines the table name.
- The facts show the Database row.

**Remaining:** the same tab-set, rail and Export decision as 02y.

#### T3 and P7

The touch layout is not built:

- 56 px toolbar;
- Run and Run all buttons;
- 320 px drawer with 44 px rows;
- shell rail.

This is a large piece of work, and the frames are blocked until it is
scheduled.

#### 02s–02v and 02b

- **02s–02v.** Split editors are not built. This is a new frontend feature.
- **02b.** Not rebuilt: per-hunk Accept/Reject, the review bar and the Astro
  card. The existing floating rewrite review remains.

#### 02g Edit history

Blocked by a migration: file versions do not record the editor (migration 2
below).

#### Earlier frames

These were kept from the first pass and were not reworked under the new
standard, so they have no diff heatmaps:

- 02m, 02q: match.
- 02c, 02d, 02f, 02n, 02o, 02p: blocked on the decisions below.
- 02e, 02i, 02j: earlier `fixed`.

## Backend changes

- **First pass.**
  - `query/column_types.py`.
  - `QueryResponse.column_types`, `engine_roundtrip_ms` and `fetch_ms`. These
    are additive.
- **This pass, `backend/app/modules/query/service.py`.** Completions carry an
  optional `detail`:
  - Objects use `table`, `view` or `materialized view`, read from
    `SHOW FULL TABLES`. If that listing fails, completions fall back to
    `SHOW TABLES` with names only.
  - Columns carry the engine type, for example `DECIMAL(18,2)`.
  - The `CompletionItem.detail` field already existed, so this is additive.
- **Tests.** Two new tests in `backend/tests/unit/test_query_completions.py`.

## Shared component changes

- **Separator inset.** In `components/ui/dropdown-menu.tsx` and
  `components/ui/context-menu.tsx`, `DropdownMenuSeparator` and
  `ContextMenuSeparator` changed from `-mx-1` to `mx-1`. This matches the design
  `menuList` separator, which is inset 4 px. Every menu in the app now shows the
  inset line, with no layout shift.
- **`DescribedItem` restyle.** `explorer/new-item-button.tsx` changes the icon
  colour and the shortcut box. `DescribedItem` is also used by
  `notebook/notebook-editor.tsx` (group 06); no props were changed.

## Migrations needed (written in 0068, fourth pass; renumbered in the fifth)

1. **People sharing (02d):** a principal kind (`role` | `user`) on
   `nova_meta.config_workspace_shares`, plus RLS for it.
2. **Edit history (02g):** an editor principal and role on
   `config_workspace_file_versions`, or an audit RLS policy for workspace
   members.
3. **Pinned tabs per user:** these are stored per browser today.

## Owner decisions needed

- **02:** the explorer tree order (by name, or pinned/manual).
- **02l:** the icon set (Figma glyphs or lucide).
- **02y, 02z:** keep the current Results header, or return to the older tab
  set, rail and Export from the frame.
- **02r:** accept the Monaco suggest widget geometry, or approve a custom
  completion popover.
- **Scheduling:** T3, P7, 02s–02v and 02b.
- **Carried over from the first pass:**
  - 02n: profile capture.
  - 02o: engine progress.
  - 02c, 02d: role member counts.
  - 02f: Move to workspace, and the menu anchor.

## Docs

`frontend/src/features/docs/content/sql/01-sql-workspace.md` covers the
following:

- Add new, with Upload files and Start from a template;
- Run all, including its gutter marks, progress, Cancel and failures;
- chart settings, image download and Maximize;
- the unknown-table error;
- the Format SQL shortcut;
- the table and view marks in autocomplete.

## Checks

| Command | Result |
| --- | --- |
| `pnpm exec vitest run --maxWorkers=2 src/features/workspaces` | 130/132 passed. The 2 failures in `explorer.test.tsx` expected the removed "In …" caption. The tests now check the trigger title and the menu items, and the rerun passed 7/7. |
| `pnpm exec tsc -b --noEmit` | No errors in `features/workspaces` (SQL) or `components/ui`. The remaining errors are in `database-explorer/explorer-detail.tsx` and `workspaces/notebook/insert-point.ts` (group 06). Neither file was touched in this pass. |
| `pnpm exec eslint` on the changed files | 0 errors, 13 warnings. The warnings predate this pass. |
| `uv run pytest tests/unit/test_query_completions.py` and the query contract tests | 40 passed |
| `uv run ruff check` on the changed backend files | passed |
| `uv run mypy app` | 2 errors, in `agents/memory.py` and `agents/capability_center.py` (other owners). None in `query`. |

## Seventh pass (2026-12-05)

Shots: `.lakespace-audit/shots/05-workspaces-sql/<frame>-{light,dark}-{comp,diff}.png`.
Notebook result-grid widths: `.lakespace-audit/shots/06-workspaces-notebook/r3/`.

| Frame | Light / dark diff | Status | Reason |
| --- | --- | --- | --- |
| 02h | 7.13 / 4.73 % | blocked | Own Y ticks, quarter chip and closable history are in. `$` prefix needs currency metadata the result does not carry. |
| 02y | 3.33 / 3.36 % | match | |
| 02z | 3.84 / 3.86 % | match | |
| 02d | 3.50 / 3.61 % | match | |
| 02f | 3.16 / 3.32 % | match | Submenu chevron hidden; keyboard ArrowRight/Enter covered by a test. |
| 02i | — | match | "No limit" is an owner decision. |
| T3 | 3.32 / 3.46 % | blocked | Monaco's iOS "show keyboard" widget (third party) appears on the iPad UA. |
| 02b | 5.52 / 5.64 % | match | Dry-run line is absent because the run has no dry-run data (owner rule). |
| 02s | 6.37 / 6.27 % | match | Per-group role active. |
| 02t | 6.71 / 6.45 % | match | |
| 02u | 5.70 / 5.45 % | match | |
| 02v | 4.14 / 4.15 % | blocked | The compact frame draws no Query history. Closing it there needs a reopen point. The File menu is hidden in compact, and the Editor menu is drawn without one. |
| 02g | 5.84 / 6.02 % | blocked | The footer stays truthful because there is no 90-day retention. Share events are merged per role and avatars use the tone tokens. The harness workspace is personal, not "Sales analytics", and shows the "Created version 1" row. |
| 02n | 3.97 / 4.15 % | blocked | Rows scanned, Data read and Peak memory come from optional `statistics`. There is no Cache tile because Nova has no data cache. `/query/execute` does not fill `statistics` until main (#503) is merged and a DESCRIBE QUERY lookup is added. There is no Queue segment or Open query profile. |
| 02o | 2.84 / 3.01 % | blocked | Progress comes from `/monitoring/queries/active` `progress` (#503). Live data needs main merged into this branch. |
| 03–03d | see r3 | blocked | The result-grid column widths now match the frame. The table sits 5 px off because of the notebook output padding. |

Per-group role (02s–02v): `QueryRequest.group_role`. The router switches the
session through `auth_service.switch_role`, one group at a time per session
(process-local lock). It restores the session role in `finally`. When the role
is no longer held, it fails closed with 403 and writes a denied audit. Tests:
`backend/tests/unit/test_query_group_role.py`, 9 tests, including negative
authorization. Real-engine Ranger integration was not run, so it is unmet.

Shared files changed this pass:
- `components/ui/sidebar.tsx` (useSidebarState)
- `components/layout/role-menu.tsx` (`active`, `onSelect`)
- `components/layout/nav-user.tsx` (`large`)
- `components/layout/app-sidebar.tsx`
- `components/ai-elements/file-tree.tsx` (RESERVE_ACTIONS, count margin)
- `features/assistant/assistant-panel.tsx` and `assistant-panel-state.ts` (300 px file review)
- `features/workspaces/notebook/outputs.tsx` (grid `minWidth`)

Checks:
- Vitest: 280 files and 2,307 tests pass.
- ESLint on the changed folders: 0 errors.
- tsc: no errors in the changed files. Errors outside them already existed: database-explorer and dashboard `home-pinnables` `.at`.
- Ruff on the changed backend files is clean.
- mypy: 2 errors, both already present, in the unchanged files `agents/memory.py` and `capability_center.py`.
- Access-control focused tests: 95 pass. `check_user_data_system_access` is clean.

## Eighth pass (2026-12-05)

Shots: `.lakespace-audit/shots/05-workspaces-sql/<frame>-{light,dark}-comp.png` and `-diff.png`. Notebook frames are in `impl-06`, r4.

| Frame | Diff light / dark | Status | Notes |
| --- | --- | --- | --- |
| T3 | 3.27 / 3.42 % | match | Monaco's iOS "show keyboard" widget is hidden (`.iPadShowKeyboard`, `styles/index.css`). |
| 02g | 5.69 / 5.89 % | match | The harness is now the shared workspace "Sales analytics", with the frame's history rows and the members row "SALES_READ · FINANCE · 5 people". Frame data inconsistencies: the "+2 −1" change needs a "Created version 1" row; the toolbar shows SALES_READ against ANALYST at the top; the breadcrumb shows the workspace here but the folder in 02h. **Decision:** the footer reads "Each save keeps a version" because Nova has no 90-day retention. |
| 02h | 7.13 / 4.73 % | match | The `$` comes from the column format (REVENUE = US dollar) on the axis and the tooltip "$402.4k". Frame data inconsistency: there is no "Add series" row because the result has no second number column. Amber is decision D8. |
| 02n | 2.93 / 3.10 % | match | Queue segment (`queue_ms`) and "Open query profile" with the #503 DESCRIBE QUERY fields (State, Kind, Pool, Started, Finished, Rows scanned, Estimated rows, Data read, Peak memory). When the fields are absent, it shows the kit's empty state, "No profile for this run". No Cache tile, by owner decision. The frame's time bar has fixed widths, ours is proportional (frame inconsistency). |
| 02o | 2.44 / 2.61 % | match | |
| 02q | 3.74 / 3.88 % | match (deliberate deviation) | The column ⋯ menu has an extra "Format" item (Number, Percent, six currencies). The coordinator asked for it because 02h's `$` needs a format source. Comps for the owner: `02q-format-light-comp.png` and `02q-format-dark-comp.png`. |
| 02v | 4.06 / 4.05 % | match | When groups are stacked (split down), Query history is hidden, as the frame draws it. It comes back when the groups sit side by side or are joined, which is the same reopen point as the other split frames. Reason: in compact, two stacked editors plus their results leave no height for a third panel. |

Column formats are kept per SQL file in this browser, under localStorage `nova.workspaces.column-formats.<fileId>`. The workspace file document has no metadata or settings field to store them on the server.

Shared files changed this pass:
- `styles/index.css` (Monaco widget)

Files owned by workspaces:
- `explorer/workspace-explorer.tsx`
- `explorer/members-strip.tsx` (new)
- `column-format.ts` (new)
- `query-profile-dialog.tsx` (new)

The notebook code is unchanged in this pass.

Checks:
- Vitest: 283 files and 2,319 tests pass.
- ESLint on the changed folders: 0 errors.
- tsc: only the errors already known in database-explorer and `home-pinnables`.
- /docs: `/docs/sql/sql-workspace` was viewed with the new text.

## Ninth pass (2026-12-06)

This pass re-measured all 24 Group 05 frames after the product changes listed below. Every frame was re-shot in light and dark with `frontend/.shot-05ws.mjs <frame> both` and compared at 24/255 with `diff.py`. 02y and 02z are listed in Group 06 and were measured there.

Shots are in `.lakespace-audit/shots/05-workspaces-sql/`:

- `<frame>-{light,dark}.png` is the built shot.
- `<frame>-{light,dark}-comp.png` puts the design and the build side by side.
- `<frame>-{light,dark}-diff.png` is the heat map.

Frame 03 comes from the notebook harness. Its shots are `.lakespace-audit/shots/06-workspaces-notebook/r5/03-{light,dark}-r5-{comp,diff}.png`.

| Frame | Diff light / dark | Status | Residual |
| --- | --- | --- | --- |
| 02 | 3.42 / 3.51 % | match | Harness state: cursor line, "Ran just now" against "2 min ago", sidebar user. |
| 02b | 5.22 / 5.31 % | match | The dry-run line is absent because there is no dry-run data (owner rule, pass 8). |
| 02c | 3.53 / 3.64 % | match | Harness workspace list. |
| 02d | 3.11 / 3.23 % | match | |
| 02e | 2.31 / 2.44 % | match | |
| 02f | 2.80 / 2.96 % | match | |
| 02g | 5.42 / 5.64 % | match | New: Saved by, History filter, neutral version bar, the frame's diff gutter. Left: harness role pill (SALES_READ against ANALYST), "Tables 3" against 12, and the "Created version 1" row (pass 8 decision). |
| 02h | 6.33 / 3.94 % | match | New: Add series. Light is above dark because of D8 (amber nudged for contrast). |
| 03 | 1.76 / 3.43 % | match | Notebook r5. |
| 02i | 3.51 / 3.50 % | match | |
| 02j | 3.96 / 4.31 % | match | |
| 02k | 4.24 / 4.37 % | match | |
| 02l | 3.93 / 4.08 % | match | |
| 02m | 3.65 / 3.74 % | match | |
| 02n | 2.48 / 2.64 % | match | |
| 02o | 2.06 / 2.23 % | match | |
| 02p | 3.25 / 3.41 % | match | |
| 02q | 3.39 / 3.54 % | match (deliberate deviation) | The Format item (pass 8). |
| 02r | 3.13 / 3.20 % | match | |
| T3 | 3.12 / 3.28 % | match | |
| 02s | 5.32 / 5.21 % | match | Split editors. The lake focus line shows only while the editor is split. |
| 02t | 6.41 / 6.15 % | match | The splitter tooltip now follows the pointer along the splitter. |
| 02u | 5.55 / 5.29 % | match | Drop zone and group role as in pass 8. |
| 02v | 3.76 / 3.75 % | match | |

Changes in this pass:

- **Breadcrumb (all frames).** The breadcrumb reads Workspaces › workspace › file, which is what the majority of frames show. The workspace is the one the file was opened from in the explorer: the `openedFrom` map in `index.tsx` records the space for each file opened through Open, Open to the side or Show history. Before this, a file that appears in both the personal and a shared tree always showed "My workspace". The phone subtitle (P7) still names the folder.
- **02g "Saved by".** In a shared workspace, the toolbar names the last saver when it is someone else, for example "Saved by Sara M. · 14:32". This comes from the new `useLastSave` hook in `history-panel.tsx`, which reads the version list. Because a version row records the save that replaced it, the saver is the editor of the next-lower version (`editorOf`).
- **02g History filter.** A filter button (Filter history) shows or hides three kinds of row: Edits, Files created, renamed or moved, and Sharing and access. When rows are hidden, the button's label counts them. When nothing is left, the panel shows "Nothing to show with this filter."
- **02g version bar and diff.** The version bar uses `bg-subtle`, and the diff gutter is `3px 36px 34px 14px`, both measured from the frame.
- **02h Add series.** Add series adds the next unused number column. When there is none, it adds the same column with another aggregate (sum, average, min, max, median). With Group by, each group gets one series per measure, labelled "group · Sum of REVENUE". It is disabled on a pie chart and when nothing is left to add. Test: `chart-series.test.tsx`.
- **02t splitter tooltip.** The tooltip is aligned to the pointer position on the splitter.
- **Harness.** `.shot-05ws.mjs` takes `clockIso`, and 02g runs at 2026-12-05 15:10 +07:00 so that "Today" and "14:32" read as in the frame.

The P5 to P7 phone changes made by the LakeStudio worker are kept unchanged: `phone-sql-file.tsx`, `phoneEditingId`, `phoneLineAction`, the Run all summary wrap and `displayValue`. Their harness, `.shot-05phone.mjs`, was not used or touched.

Docs: `/docs/sql/sql-workspace` now describes Saved by, the breadcrumb naming the workspace, Filter history and Add series.

Checks:

- Vitest `src/features/workspaces`: 34 files and 192 tests pass.
- Vitest `src/features/docs`: 15 tests pass.
- tsc: clean.
- ESLint on the changed workspaces files: 0 errors. The 10 warnings are react-refresh and `any` warnings that were already there.
- No local coverage was run, as the dispatch requires.
- /docs was rendered through the harness's signed-in session: the new sentences show on `/docs/sql/sql-workspace` (Filter history, Saved by Sara M. · 14:32).
