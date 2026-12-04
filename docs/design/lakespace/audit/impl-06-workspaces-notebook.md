# Implementation · 06 Workspaces · Notebook

Agent slug `06-workspaces-notebook`. Scope: `frontend/src/features/workspaces/notebook/`
and the notebook owner `backend/app/modules/notebooks/`. It also covers the notebook
frames in other groups (03 Workspaces · Notebook, P7 Phone · Run all). Checked on
2026-12-02 at 1440×1080 in light and dark, using the harness mock that carries the
frame's own content (`churn_features.ipynb`, role ML_ENG, Python 3.12.7, up 38 min).

Images live in `.lakespace-audit/shots/06-workspaces-notebook/`. Each `*-comp.png`
puts design and built side by side. Raw built shots and their measurements are in
`{base,cell,insert,kernel,menu}-{light,dark}.{png,json}`.

## Frames

| Frame | Status | Measured (design → built) | What was built | Images (design \| built) |
| --- | --- | --- | --- | --- |
| 03 Workspaces · Notebook | match, with the two recorded decisions below | toolbar 38 h at y 89 (=); runtime trigger x 483 (=); h1 20/28 Title (=); byline and intro at 230/251 (=); first cell at y 277 (=); load_inputs cell 154 h (design 154–156); active-cell ring 1 px accent (=); outline 168 w (=); status bar 28 h (=). Role pill x 1181 vs 1097 because the `ml_db` picker is absent. | Toolbar rebuilt: runtime control, Packages, save state, role pill, Share, primary Run all, Notebook menu. Undo, Add cell, Stop, the split run button and the panel toggle are gone. Cell header is now `Language ▾ as name` plus status text: "142 ms · 3 rows", "Running · N s" with Stop, "Not run since edit", "Not run in this runtime". Run, Ask Astro and Cell actions show on the active cell and on hover. A byline sits under the title. Table output is a framed grid that hugs its columns, with hover tools. Status bar reads "N cells · N running · CPU · MEM". | `03-light-comp.png`, `03-dark-comp.png` |
| 03a Notebook · Cell menu | match | 230 w, item order and shortcuts (=), placed at the cell's ⋯ (=); item pitch 28 vs 29 (shared finding) | Run cell ⇧↵, Run cells above, Run this and below · Move up ⌥↑, Move down ⌥↓, Duplicate, Change to Python/SQL · Collapse output, Clear output · Delete cell ⌘⌫ (destructive). Collapse is new: a collapsed output shows "Output hidden, show it". | `03a-light-comp.png`, `03a-dark-comp.png` |
| 03b Notebook · Insert cell | match, with the insert-row decision | menu 300 w (=), at x≈718 y≈820 (=); described items (=) | One "Add a cell here" trigger opens: Python (P, "Code with lakespace.connect()"), SQL (S, "Query as ROLE, output as a table"), Markdown (M), Chart from a result (offered when an earlier cell has a result), Ask Astro to write a cell ⌘J. | `03b-light-comp.png`, `03b-dark-comp.png` |
| 03c Notebook · Kernel and packages | match | popover 340 w, r 12 (=); x 483 vs 478 (the design's focus ring is drawn narrower than its content); header 40 h (=) | Runtime popover: "Python 3.12 · Ready" header with a status badge; Memory and CPU meters ("1.4 of 4 GB"); "Runs in an isolated sandbox as ROLE. Up for N min."; Restart (confirm) or Start, Interrupt, Shut down (confirm); "N installed" list with "Added by you" badges and versions; "Add a package, e.g. xgboost" with Install, which follows the package events. Python version and ready time come from the backend (below). | `03c-light-comp.png`, `03c-dark-comp.png` |
| 03d Notebook · Notebook menu | match | 230 w, right-aligned to ⋯ (=); groups and shortcuts (=) | Run all ⇧⌘↵, Restart and run all, Clear all outputs · Schedule as a task, Export as .ipynb, Export as HTML, Copy link · Notebook settings · Delete notebook. Schedule opens a reviewed `CREATE TASK … LANGUAGE PYTHON` statement in a SQL file, and the new task starts suspended. Export as HTML produces an escaped standalone page with code-produced HTML/SVG left out. Settings shows the runtime limits. Delete confirms, then removes the file through the workspace API. | `03d-light-comp.png`, `03d-dark-comp.png` |
| 02y Workspaces · Run all, running | not built: coordination with 05 | — | Nothing. This frame is the SQL script's Run all (`features/workspaces/index.tsx` `runAll` and the results panel), not the notebook. It needs a statement switcher, a summary bar, a Stop/Continue policy and gutter marks in files the `05-workspaces-sql` agent owns and was editing. | — |
| 02z Workspaces · Run all, results and a failed statement | not built: coordination with 05 | — | Same owner as 02y: the per-statement error card and failed-statement summary. | — |
| P7 Phone · Run all, results | not built: coordination with 05 / responsive | — | The phone form of 02z, so it has the same owner and depends on 02y/02z. | — |

### Recorded differences on 03 and 03b

- **Database picker (`ml_db ▾`)**: not built. A notebook has no default database
  today. Adding one means a change to the notebook document and kernel contract:
  a document field, plus `USE` on the kernel's novaduck connection at bootstrap.
  It also needs an owner decision on whether it is stored per notebook or per
  runtime. Until then the role pill sits 84 px further right than designed.
- **Insert row**: an earlier audit decision keeps the "Add a cell here" row
  overlaid on the 8 px gap between cells, shown on hover and focus. The design
  draws it in flow, so content below it sits about 23 px lower in the design.
- Mock content only: "800 ms" vs "0.8 s".
- The tab strip, sidebar tree order and Database explorer belong to other groups.

## Backend and contract changes

- `backend/app/modules/notebooks/runtime/state.py`: `RuntimeState.python_version`.
  `public()` returns `python_version` (null when unknown) next to the existing
  `ready_at`.
- `backend/app/modules/notebooks/runtime/worker.py`: `_bootstrap` records the
  interpreter version that the sandbox bootstrap reports and saves it with the
  runtime state. The bootstrap path is unchanged, and no credentials or
  infrastructure values reach the sandbox.
- `backend/tests/unit/test_notebook_runtime.py`: the fake bootstrap reports
  `3.12.7`. The start test asserts `python_version` and `ready_at`.
- Frontend contract: `RuntimeInfo` gains `ready_at?` and `python_version?`.
  `NotebookResponse.entry` gains `created_at?`/`updated_at?`, which the workspace
  API already returned.

## Migration needs

None. Runtime state lives in Redis and the new field is additive. There is no
PG schema change.

## Owner decisions relied on

- Nova-engine SQL cells are legacy. They keep the "Run in DuckDB" offer, and
  there is no engine choice in the header.
- "Run all, continue after errors" is removed from the notebook; Run all stops at
  the first failure.
- Undo is removed from the toolbar and menu; ⌘Z still works in the editor.
- Cell titles stay, with the placeholder shown only on hover or focus.
- The byline names the workspace owner, because no last-editor field exists.
- Share is shown to the workspace owner only, because sharing is role-based.

## Shared component findings (not edited)

- `components/ui/dropdown-menu`: items are `h-7` with no gap, so the pitch is 28.
  The design's popMenu pitch is 29 (p 4, g 1).
- `features/workspaces/result-grid.tsx` (05): numeric columns size to 122 where
  the design hugs at about 90 (SEATS).

## Docs

`frontend/src/features/docs/content/notebooks/01-create-and-run.md` now covers
these labels: Python 3.12 · Ready and the runtime popover, the insert menu, Run all
and its shortcut, Cell actions, the header status texts, the role pill and Share,
the Notebook menu (Schedule as a task, Export as HTML, Notebook settings, Delete),
and the status bar.

## Files changed

- `frontend/src/features/workspaces/notebook/`: `cell.tsx`, `notebook-editor.tsx`,
  `runtime-control.tsx`, `outputs.tsx`, `use-notebook.ts`, `types.ts`,
  `runtime-metrics.ts`, `notebook.test.tsx`, and the new `export.ts`
- `frontend/src/features/workspaces/index.tsx` (05's file): one prop line on
  `<NotebookEditor>` for the file-panel toggle and delete
- `frontend/src/features/docs/content/notebooks/01-create-and-run.md`
- The three backend files listed above
- The harness copy `frontend/.shot-06nb.mjs` was deleted

## Commands and results

| Command | Result |
| --- | --- |
| `uv run pytest -q tests/unit/test_notebook_runtime.py` | 25 passed |
| `uv run ruff check` on the 3 changed backend files | All checks passed |
| `uv run ruff format --check` on them | reports reformatting of `worker.py` and the test file. The flagged lines predate this change; the CI gate is `ruff check` |
| `uv run mypy app` | 12 errors in 7 files, none in `notebooks/` (they are in agents/capability_center and others owned elsewhere) |
| `pnpm exec tsc -b --noEmit` | 22 errors, all in other agents' areas (database-explorer, native-dataviz, studio); 0 in `features/workspaces/` |
| `pnpm exec eslint src/features/workspaces/notebook src/features/workspaces/index.tsx` | 0 errors; 4 warnings, all on lines in `index.tsx` that are not part of this change |
| `pnpm exec vitest run --maxWorkers=2 src/features/workspaces/notebook` | 40/40 passed |
