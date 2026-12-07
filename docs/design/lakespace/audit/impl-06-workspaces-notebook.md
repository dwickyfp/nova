# Implementation · 06 Workspaces · Notebook

Agent slug `06-workspaces-notebook`. Scope: `frontend/src/features/workspaces/notebook/`
and the notebook owner `backend/app/modules/notebooks/`. Second pass on 2026-12-05
under `.lakespace-audit/queue/PRECISION.md`: geometry from `source/s1.mjs`
(`notebook`, `nbCell`, `nbInsert`), `source/st_data.mjs` (`nbCellMenu`,
`nbInsertMenu`, `nbKernel`, `nbMenu`), `kit.mjs` (`code`, `rolePill`) and `SPEC.md`;
renders at 1440×1080 in light and dark with the frame's own content
(`churn_features.ipynb`, ML_ENG, Python 3.12.7); pixel diff (channel delta > 40)
with a heatmap for every frame; computed geometry from the page.

Summary (third pass, 2026-12-05, after the coordinator's decisions):

- The `ml_db` picker is built, on a new notebook database contract.
- Small buttons draw their icons at 16 px, as every frame does.

Each frame's toolbar, menus, popovers and cells now measure identical to within 1 px of glyph advance. One deviation remains in all five frames: the result-grid column widths. `result-grid.tsx` belongs to group 05, and the coordinator has forwarded the rule. So all five stay **blocked** for that one reason. 02y and 02z belong to group 05 and were skipped.

Images:

- This pass: `.lakespace-audit/shots/06-workspaces-notebook/r3/`. `<frame>-<theme>-r3-comp.png` is design | built, and `<frame>-<theme>-r3-diff.png` is the heatmap (red = channel delta > 40). Raw shots and computed geometry are in `r3/raw/`.
- Previous pass: `final/*-after-*`.
- First "before": `r2/*-before-*`.
- Phone: `r3/phone-comp.png`.

## Frames

Diff % is the share of the whole 1440×1080 frame. It includes the shell, sidebar and explorer owned by other groups, and text anti-aliasing.

| Frame | Diff light (before → pass 2 → now) | Diff dark (before → pass 2 → now) | Checklist deviations (before → pass 2 → now) | Status | What remains |
| --- | --- | --- | --- | --- | --- |
| 03 Workspaces · Notebook | 3.87 → 2.90 → 2.75 % | 5.44 → 4.55 → 4.40 % | 14 → 3 → 1 | blocked | result-grid column widths (group 05) |
| 03a Notebook · Cell menu | 4.56 → 3.20 → 3.05 % | 6.62 → 4.86 → 4.70 % | 5 → 2 → 1 | blocked | same grid |
| 03b Notebook · Insert cell | 4.55 → 3.02 → 2.87 % | 5.95 → 4.15 → 3.99 % | 5 → 3 → 1 | blocked | same grid |
| 03c Notebook · Kernel and packages | 4.03 → 2.91 → 2.73 % | 6.11 → 4.55 → 4.36 % | 8 → 3 → 1 | blocked | same grid |
| 03d Notebook · Notebook menu | 4.45 → 2.95 → 2.80 % | 6.51 → 4.63 → 4.47 % | 4 → 2 → 1 | blocked | same grid |
| 02y, 02z | — | — | — | skipped | group 05, per the coordinator |

Toolbar edges at y 108, frame 03 light, design vs built:

| Control | Design | Built |
| --- | --- | --- |
| Role pill | 1095 | 1095 |
| `ml_db` picker icon | 1182 | 1181 |
| Share | 1272 | 1271 |
| Run all | 1318 | 1318 |
| Notebook menu | 1407 | 1407 |

The 1 px is the glyph advance of "ML_ENG". In pass 2 the role pill sat 84 px to the right because the picker was missing.

### Small-button icons: measurement and decision

I measured the glyph inside small (sm) buttons in frames of three other groups:

| Frame | Button | Group | Glyph | Icon |
| --- | --- | --- | --- | --- |
| 03 | Run all (play) | Notebook | 11×13, button 70 w | 16 |
| 02b | Accept all, Accept (check) | SQL | 12×8 | 16 |
| C1 | Create with chat (sparkles), Upload | Studio | 14×14, 14×13 | 16 |
| D2 | Edit (pencil), Share (share-2) | Dashboards | 14×15 | 16 |
| 02 | Add new (plus) | SQL | 8×8 | 12 |
| C3 | Add connector (plus) | Studio | 6×6 | 12 |

Every frame draws a swapped icon at 16 px. Only the component's own plus stays at 12 px.

I changed `components/ui/button.tsx` (sm) to match: icons are 16 px and the plus is 12 px. An explicit `size-*` class still wins.

Checked on other pages, light and dark (images in `xcheck/`):

- SQL 02 and 02b (`02-*-xcheck-comp.png`, `02b-*-xcheck-comp.png`): Add new keeps its 12 px plus, and Accept all and Accept now show the 16 px check, as drawn.
- Dashboards (`D2-light-dark.png`): Share and Edit glyphs are 14×14 (the frame draws 14×15), and the toolbar is unchanged in both themes. Studio chat shows no sm icon button and looks the same.

In the notebook, Run all is now 70 w and Restart and Interrupt are 16 px, as drawn. The insert row uses 16 px too.

### Database picker (`ml_db`)

Built exactly as `ctxPicker`: h 24, gap 5, padding 0 6, radius 6, a 12 px database icon, a Caption label in text/secondary and an 11 px chevron. It sits between the role pill and Share, and hides below the same width as the notebook's role pill. On a phone (390 w, `r3/phone-comp.png`) it is therefore not shown. The choice saved with the notebook still applies there.

The menu lists the databases the active role sees, from `/objects/databases`, which is `SHOW DATABASES` run as the user (the same list as the SQL editor). It ends with **No database**. A view-only person cannot change it.

### Mock-content differences (not deviations)

- The quarter_chart output is a PNG image from the runtime, where the frame draws a native bar chart.
- The duration reads "800 ms" where the frame shows "0.8 s".
- The elapsed time and "Up for N min" differ.
- The packages popover lists the base packages first and then the ones you added. The frame shows scikit-learn third.
- The design's focus rings are drawn narrower than their controls: the runtime trigger and the 03a ⋯.

## Backend and contract changes

This is a new, additive notebook contract. There is no PG migration: the choice lives in the notebook file, so 0070 was not needed.

- `document.py`: `metadata.nova.database` holds the database.
  - It is optional, a plain name (`[A-Za-z_][A-Za-z0-9_]*`, at most 64 characters).
  - A new edit operation, `{"op": "set_database", "database": name | null}`, sets it through the existing revisioned edit path (WorkspaceService, revision CAS). It changes no cell's source revision, so outputs do not go stale.
  - An imported, unusable value is dropped, not refused.
  - `to_api` returns `database`.
- `schemas.py`: `NotebookBody.database`.
- `runtime/service.py` puts the document's database on each job.
- `runtime/worker.py` and `kernel_calls.begin` pass it to the kernel with each execution, as repr-quoted JSON. No credentials travel with it.
- `docker/notebook-runtime/nova_runtime/kernel.py`, in `begin`, sets DuckDB `search_path = 'memory.main,nova.<db>'`:
  - Local tables and named results win.
  - `CREATE` without a database stays local; only lookups reach Nova, through the existing governed attach as the caller.
  - A missing database, unavailable Nova data or one the role cannot see clears it.
  - It grants nothing: Ranger still decides.
- Limit: SQL cells marked "Runs in LakeSpace" (the legacy Nova engine, `mysql_query`) still need the database written out. The docs say so.
- The runtime image has to be rebuilt for the kernel change. Older images ignore the extra key.

## Migration needs

None (0070 is unused).

## Owner decisions relied on

These are unchanged from the first pass:

- Legacy Nova SQL cells keep "Run in DuckDB".
- Run all stops at the first failure.
- There is no Undo button.
- The byline shows the workspace owner.
- Share is shown to the owner only.

## Shared component findings

- `components/ui/button` sm: **edited** (see above), authorized by the coordinator.
- `result-grid.tsx` (05): the numeric column width rule, forwarded by the coordinator.
- Avatar Lake tone: the frame uses the raw hex `#E2ECFA` in dark too. Built uses the dark token, which is correct per tokens.json.
- Phone: `styles/index.css` sets inputs to 16 px under 768 px, so iOS does not zoom on focus. This makes the inline cell-name field 16 px.

## Docs

`notebooks/01-create-and-run.md`:

- the run-state line (pass 2);
- the database picker (this pass): what it changes, what wins, writes, the legacy-cell limit, and that it grants no access.

The SQL example has not run live: the kernel change needs a rebuilt runtime image. It is covered by the kernel test with a stand-in `nova` attach.

## Files changed

`frontend/src/features/workspaces/notebook/`:

- `cell.tsx`, `cell-editor.tsx`, `notebook-editor.tsx` (with `DatabasePicker`), `outputs.tsx`, `runtime-control.tsx`, `side-panel.tsx`, `helpers.ts`, `insert-point.ts`, `types.ts`, `use-notebook.ts`
- `icons.ts` (new)
- `notebook.test.tsx`

Shared: `frontend/src/components/ui/button.tsx` (sm icon size).

Docs: `frontend/src/features/docs/content/notebooks/01-create-and-run.md`.

Backend:

- `backend/app/modules/notebooks/{document.py, schemas.py, runtime/service.py, runtime/kernel_calls.py, runtime/worker.py}`
- `backend/tests/unit/test_notebook_{document,runtime}.py`

Runtime image: `docker/notebook-runtime/{nova_runtime/kernel.py, tests/test_kernel.py}`.

Neither `index.tsx`, `result-grid.tsx` nor any SQL file was touched.

## Checks

| Command | Result |
| --- | --- |
| `pnpm exec vitest run --maxWorkers=2 src/features/workspaces/notebook src/components/ui` | 85/85 passed |
| `pnpm exec eslint src/features/workspaces/notebook` | 0 problems |
| `pnpm exec tsc -b --noEmit` (once) | 3 errors, all in `features/database-explorer/explorer-detail.tsx` (another group); 0 in notebook and button |
| `uv run pytest -q tests/unit/test_notebook_*.py tests/unit/test_mysql_proxy_notebook_catalog.py` | 195 passed |
| `uv run ruff check` on the changed backend, kernel and test files | passed |
| `uv run mypy app` | 2 errors in `agents/` (`memory.py`, `capability_center.py`), the same as before; 0 in `notebooks/` |
| Kernel `docker/notebook-runtime/tests/test_kernel.py` | 40 passed with the pinned DuckDB 2.0.0, ipython, pandas, polars and pyarrow in a scratch venv. Not in the built image. |
| LLM judge (light, dark, phone) | Toolbar, cells and popovers read as the frame. The remaining red in the heatmaps is text anti-aliasing, the shell and explorer (other groups), the grid widths and the mock chart. None of the usual AI-generated tells. |

The harness copies (`frontend/.shot-06nb.mjs`, `.shot-06x-sql.mjs`, `.shot-06x-dash.mjs`) have been deleted.

## Fourth pass, r4 (2026-12-05, group 05)

Shots are in `.lakespace-audit/shots/06-workspaces-notebook/r4/` (`<frame>-<theme>-r4-comp.png`, `-diff.png`). The harness was restored as `frontend/.shot-06nb.mjs`. It loads with `load` instead of `networkidle`, uses `sales_db` as the default schema and keeps the tree order Sales, ML, Finance. It pins the running cell at "3.1 s" with a fixed clock.

| Frame | Diff light | Diff dark | Status | Notes |
| --- | --- | --- | --- | --- |
| 03 | 2.50 % | 4.19 % | match | The result table borders (x 511–930) and rows (y 542–698) measure the same as the frame. The 5 px output gap is gone. |
| 03a | 2.81 % | 4.49 % | match | |
| 03b | 2.63 % | 3.78 % | match | |
| 03c | 2.48 % | 4.15 % | match | |
| 03d | 2.56 % | 4.26 % | match | |

What remains in the heatmaps is frame data that is inconsistent, so it counts as a match:
- "0.8 s" against the 142 ms notation.
- Package order, with scikit-learn third.
- The sidebar role ACCOUNTADMIN against the top pill ANALYST or ML_ENG.
- "Tables 5" against the 3 tables listed.
- The chart output is the kernel's PNG, while the frame draws it per theme.

The rest is text anti-aliasing.

## Fifth pass, r5 (6 December 2026, group 06 handed over)

Group 06 now covers 03a–03d and the SQL Run all frames 02y and 02z. Frame 03 stays with group 05.

Harnesses:

- `frontend/.shot-06nb.mjs` and `frontend/.shot-05ws.mjs` with `.shot-05ws-scenarios.mjs` were restored from the r8 harness copy.
- Notebook command: `node .shot-06nb.mjs <outdir> 1440 1080 light:cell …`, compared with `r4/cmp.py` (channel delta > 40).
- Run all command: `node .shot-05ws.mjs 02y both`, compared with `05-workspaces-sql/diff.py` (delta > 24).

Shots are in `.lakespace-audit/shots/06-workspaces-notebook/r5/` and `.lakespace-audit/shots/05-workspaces-sql/02{y,z}-*`.

| Frame | Light | Dark | Status | Notes |
| --- | --- | --- | --- | --- |
| 03 (group 05, for reference) | 1.76 % | 3.43 % | — | |
| 03a | 2.07 % | 3.73 % | match | See the 03a note below. |
| 03b | 1.80 % | 2.95 % | match | |
| 03c | 1.87 % | 3.53 % | match | Popover as drawn: Memory and CPU bars, Restart, Interrupt, Shut down, packages and the install field. The frame lists scikit-learn third. The built list keeps base packages first and then the ones you added; the frame's order follows no rule the data could reproduce. |
| 03d | 1.68 % | 3.37 % | match | |
| 02y | 3.05 % | 3.08 % | match | Results 3 of 5 strip, summary bar, "If a query fails" Stop or Continue, and gutter marks. |
| 02z | 3.36 % | 3.38 % | match | Error card with Fix with Astro, Copy error and Run from here, the Query ID / Run as / Database row, and Export. |

- The 03a light measurement first read 3.35 %, because the Cell actions click in the harness missed once and no menu was open. A debug rerun confirmed that the menu opens, with 10 items. The re-shot measures 2.07 %.
- Dark runs about 1.5 points above light in every frame. That is text anti-aliasing on the dark surfaces, the same pattern as r4.
- No product code changed in this pass, so the r4 checks still apply. Every frame in group 06 is now a match.
