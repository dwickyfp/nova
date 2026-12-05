# Dashboards: build area (D4, D5, D5b, D14, D15, D18)

Agent: `dashboards-build`. Worktree `feat/lakespace-redesign`, nothing committed.
Images are in `.lakespace-audit/shots/build/`. `design-*` is the frame, `built-*` is the
app at 1440 × 900, and `compare-*` shows design | built side by side, in light and dark.
The harness was `frontend/.shot-build.mjs`, copied from `harness/shot-studio-dash.mjs`
with the frame content as mock data. It was deleted at the end.

## Frames

| Frame | Status | Measured (getBoundingClientRect) | Built | Remaining |
| --- | --- | --- | --- | --- |
| D4 Build a visual | partial | Build pane 297 + 1 border = 298 ✓. Data pane 222 ✓. Visual tiles 65×48 (design 64×48, 1 px). Pane tabs at y 223, h 26. Search 28 high in a 36 row ✓. | The editor no longer shows a preview or name at the top of Build: the visual grid comes first, as drawn. A new chart still previews. **Chart name** moved to Format → **Title**, and an unnamed chart is called after its fields. The Data pane head has the square-function button. Calculated fields are listed under Measures with the function icon and fill wells as `calc:<name>`. Aggregate formulas show **Calculated** in the well. | No **Tooltips** well. The Legend slot is the existing "Split by a field" slot, not a dashed drop target. No drag from the Data pane to a well (click places a field). The Save footer is kept on purpose (one chart revision per change set). The Data source row is a select, not a label. |
| D5 Calculated field, formula | fixed | Dialog 680 wide at y 64 ✓. Suggestions 360 wide, rows 28 ✓ | New `CalculatedFieldDialog`: Name, Format (Number / Currency · symbol / Percent), Formula/Describe it segments, a line-numbered Mono box with lake focus, autocomplete for functions and `[fields`, Tab/Enter/arrows/Escape, Functions pills, a status line from the server check, "Tab to insert", a Preview card with the first three rows from the governed preview, the role footer, and Cancel / Add field. Saved through the `calculations.replace` operation. | The suggestion list is anchored to the box's right edge, not the caret (design x 500). Editing an existing calculated field has no entry point yet; the dialog supports it. The Format default is Number unless chosen; the frame shows Currency · Rp. |
| D5b Calculated field, describe it | fixed | same dialog | Prompt box with a dataset pill and **Write formula**. It makes one call to `assistant_provider.complete` (the existing bounded service) on the server, and the result is checked like a typed formula. An "Astro wrote this formula" card (lake-subtle) shows "Uses N fields", the formula, notes, and Use formula / Edit formula / Try again, followed by a "Valid · returns Number" line. | The frame's total caption ("Rp 191,280 for all members, last 30 days") is not shown; the check returns a preview by city, not a total. |
| D14 Style and conditional formatting | partial | Rule card 269×96 | KPI cards now take conditional formatting rules, in the chart Format tab: Based on (Mono select), Format by "Rules", the caption "Rules run top to bottom. The first match wins.", and rule cards with a grip, a Mono condition, Above…Between, a colour, and an effect (Shade the cell / Colour the value / Border and value). Rules can move up, and Add rule adds one. The contract has `between`, `maximum` and `effect`. The item pane title is now "Format · <item>" / "Style applies in view and export". | The pane is the 520 chart inspector, not a 288 format pane with Style/Text/Rules tabs. Fill and border number fields, the Shadow toggle row, the "Matches" badge and the red border plus "Rule 1" chip on the canvas are not built. Drawing the border effect in KPI cards belongs to `native-chart.tsx` (widgets). |
| D15 Filters, sync and cross-filter | partial | Pane 299 + border = 300 ✓. Head 48 ✓. Sync rows 26 ✓ | New docked `FilterPane`, 300 wide, opened by **Filter** in the toolbar, or by **Filters** in the header in view mode. **On this page** shows each filter's control and "Depends on X", with a dependency select when editing. **Sync across pages** is a Page/Sync/Show table that writes `FilterDefinition.pages`; `filter-model` and `FilterBar` honour sync and show. **When you select on <chart>** gives each chart a Filter / Highlight / None segment, written as `actions.replace`. `chartContext` now filters only the Filter targets. | The pane controls are the existing chips, not an inline checklist with per-value totals. Sync and interactions show only in Edit; the frame draws them in view mode. **Highlight** is stored but charts do not draw a highlight yet, so it behaves like None (the docs say so). |
| D18 Tooltip page and what-if parameter | partial | Pane 300 ✓, head 48 ✓. The card is 420×92 at 72 % zoom (356×129 in page units) | New `ParametersPane`: a What-if group (Min/Max/Step/Default with %, Control, the formulas that read it, Add a what-if card), Field parameter rows, New what-if parameter, Tooltip pages (40 px rows, size and the charts using each) and New tooltip page (`page.add`, kind tooltip, 270×160). New canvas `ParameterCard`: a slider, value and ticks, plus the result and its change from the default, read through the governed query with the what-if values. Every chart in the dashboard gets the viewer's what-if values via `CalculationScopeProvider`. Tooltip pages are hidden from the page tabs. | Hovering a chart does not show its tooltip page yet, and there is no UI to set `tooltip_page_id` on a visual. Field parameters are read-only, and switching a chart's split by one is not wired. At small zoom the card's result line is cut off because canvas text keeps its size. |

Counts: 2 fixed, 4 partial, 0 not built.

## Contract and backend changes (all additive, schema 3, `exclude_if` keeps stored bytes)

- `contracts/dashboards.py`:
  - `Page.kind` report|tooltip, with tooltip pages limited to a custom size of at most 640×480.
  - `VisualElement.tooltip_page_id`.
  - `ParameterElement`.
  - `CalculatedField`; `WhatIfParameter`, `FieldParameter` and `FieldOption`.
  - `DashboardDefinition.calculations` and `.parameters`, plus reference rules.
- `contracts/filters.py`: `FilterPageSync` and `FilterDefinition.pages`.
- `contracts/charts.py`:
  - `ConditionalFormat` gains `between`, `maximum` and `effect`.
  - KPI accepts rules.
- `contracts/commands.py`: `calculations.replace` and `parameters.replace`; `ElementPatch` gains `tooltip_page_id`, `parameter_id` and `result`.
- `operations.py`: the new operations; removing a page clears its tooltip references; removing an element prunes field-parameter targets.
- `contracts/queries.py`: the `agg` aggregation, `QueryContext` and `WhatIfValue`; `DatasetQueryRequest.context`.
- New `contracts/calculations.py`: check, result, draft and function docs.
- `calc/analyzer.py`: constants for what-if values.
- New `calculated.py`: check, lowering and measure SQL.
- `aggregate.py`, `bindings.py`, `documents.py`: `calc:` measures and save validation.
- `dataset_service.py`: calculated fields resolved from a dashboard read as the caller; `check_calculation`.
- New `calculation_drafts.py`: one bounded `assistant_provider.complete` call.
- `router.py`:
  - `POST /viz/datasets/{id}/calculations/check`
  - `POST /viz/datasets/{id}/calculations/draft`
  - `GET /viz/calculations/functions`
- Generator: five new browser contracts, regenerated with `--check` passing.
- Golden fixture `tests/fixtures/viz_dashboards_v3/build-authoring.json`, plus 24 tests in `tests/unit/test_native_viz_build_authoring.py`.
- **Migration needed: none.** Everything lives in the dashboard document JSON.

## Frontend files

- New:
  - `charts/calculation-scope.tsx`
  - `charts/calculation-api.ts`
  - `charts/calculated-field-dialog.tsx`
  - `dashboard/filter-pane.tsx`
  - `dashboard/parameters-pane.tsx`
  - `dashboard/parameter-card.tsx`
  - `dashboard/pane-chrome.tsx`
  - `dashboard/build-authoring.test.ts`
- Owned:
  - `charts/chart-inspector.tsx`
  - `charts/builder-model.ts`
  - `dashboard/filter-model.ts`
  - `dashboard/item-panel.tsx` (title only)
- Small re-read edits to shared files:
  - `editor.tsx`: the provider, docked panes, toolbar items, the dialog, hiding tooltip pages from the tabs, and the view Filters button.
  - `canvas.tsx`: the `parameter` case.
  - `filters.tsx`: exports `FilterControl`; `FilterBar` takes `pageId`.
  - `chart-data.ts`: query context.
  - `chart-query.ts`: `agg` for `calc:`.
  - `qa-editor-a11y.test.tsx`: Chart name is now on Format.
- Docs: `docs/content/dataviz/08-native-dashboards.md` gains Calculated fields, KPI rules, Filters across pages, What a click on a chart does, and What-if parameters and tooltip pages. The Add charts steps are updated.

## Conflicts with recorded decisions

None. Interactions and sync are per role-visible dashboard; nothing shares with people.

## Shared component findings

- `components/ui/dialog.tsx`: the default `anchored` placement pins `sm:top-[120px]`. A dialog drawn at y 64 (D5) must override both `top` and `sm:top`. A `placement='top'` already exists but uses `top-14` (56), not 64.
- There is no slider primitive in `components/ui`. The what-if card uses a native range input with `accent-lake`, which cannot match the 16 px thumb with a 2 px lake ring.
- Canvas text keeps its size while boxes scale (by design). Fixed-content cards like the what-if card clip at low zoom.

## Commands and results

- `uv run python scripts/generate_viz_contracts.py --check`: OK, contracts match.
- Viz unit tests:
  - Earlier: 1234 passed; build-authoring: 24 passed.
  - Final rerun of all `tests/unit/*viz*` files: see "Final run" below.
  - The whole-folder run stopped on a collection error in someone else's `test_ml_boundary_hardening.py`.
- Changed-file ruff on my backend files: all checks passed.
- `uv run mypy app --no-error-summary`: see "Final run". Earlier, my viz files were clean and other agents' files (`studio_documents.py`, `favorites.py`) had errors.
- `pnpm exec tsc -b --noEmit`: exit 0 twice during the work. The last run is in "Final run". One run timed out at 500 s on a loaded machine.
- ESLint on the changed files: 0 errors. The only warnings are react-refresh warnings for the hook and provider module.
- `pnpm exec vitest run --maxWorkers=2 src/features/native-dataviz src/features/studio/dataviz`: see "Final run".
- Real PG17 and real engine checks were not possible in this environment and were not run.


## Round 3 (2026-12-04): precision pass under the "identical to frame" rule

Harness `frontend/.shot-build.mjs` (deleted at the end) with the frame's own data: `sales_analytics`
fields named as in D4, the combo "Weekly revenue and refund rate", calculated fields `refund_rate` and
`avg_basket_members`, Region › City › Store filters. Pixel diff: `|design − built| > 40` per channel,
over the pane or dialog region; `*-heat.png` marks every differing pixel red. Images are in
`.lakespace-audit/shots/build/`: `design-<F>[-dark].png`, `built-<F>[-dark].png`,
`<F>-panes|dialog|pane[-dark].png` (design | built | heatmap) and `…-heat.png`.

| Frame | Region | Diff before → after (light / dark) | Checklist deviations before → after | Status |
| --- | --- | --- | --- | --- |
| D4 | panes 912–1440 | 6.69 % → 3.91 % / → 3.81 % | 11 → 5 | blocked |
| D5 | dialog 380–1060 × 50–720 | 9.31 % → 9.30 % / 16.26 → 16.81 % | 9 → 3 | blocked |
| D5b | same | 9.68 % → 7.96 % / 13.27 → 13.82 % | 6 → 2 | blocked |
| D14 | panes 912–1440 | 12.44 % / 28.54 % (not reworked this round) | — | partial |
| D15 | pane 1132–1440 | 7.59 % / 7.49 % (not reworked this round) | — | partial |
| D18 | pane 1132–1440 | 4.60 % / 4.51 % (not reworked this round) | — | partial |

The D5/D5b dark diff rose because the shared dialog overlay is lighter than the frame's dark dim
(coordinator-owned `components/ui/dialog.tsx`); the dialog body itself matches better.

### Fixed this round (re-measured)

- **All right panes (D4, D14, D15, D18, and D17's button pane):** the frame's right panel runs the full
  height of the content surface beside the header, toolbar, page and page tabs. Built: panes render
  through a portal into a slot beside the editor column (`SidePane` in `editor.tsx`); width is measured
  on the editor root so opening a pane cannot flip the layout. Measured: panel 520 × 838 at y 53,
  Build 297, Data 222.
- **D4 Build:** visual tiles 64 × 48, r 8, gap 4 across / 10 down (frame pitch 68 × 58), first tile at
  924, 119 as drawn; the sixteen visuals in the frame's order. Pane head draws only Build / Format
  (name kept for screen readers). Combo values sit in **Bars** and **Line** wells; each value pill is
  28 high with its aggregation and a chevron menu (aggregation, Show as, axis, Remove) instead of the
  per-row mark and axis selects and ×. A filled X axis has no "Add field" slot. One **Table
  calculation** row ends the wells. Orientation, stacking, sort and row limit moved to Format ›
  **Layout and order**. Add slots are dashed, border-strong, caption only. Wells: label 14, gap 5,
  well pitch 59 = frame.
- **D5 / D5b:** the dialog header was wrapped twice (`DialogHeader` around `TileHeader`), adding 16 px;
  now 16 / 12 / 14 / 20 as `K.dialog`, body gap 14, header-to-body 18 (`TileHeader` pb 4, which also
  corrects Publish and Share). Name in Body, not Mono. Formula box 2 × 20 + 12 (no 72 min height).
  Suggestions open under the caret (x from the text width, clamped in the box), 2 px under the box.
  Prompt box one line. Astro's formula is line-numbered like the formula box.

### Remaining and why (blocked = needs a decision, contract or shared owner)

- D4: **Bar list** is a 17th visual the frame does not draw (product capability; it sits after Map,
  adding one tile row) — owner decision. **Tooltips** well needs a tooltip-fields contract on charts.
  The **Save chart** footer stays (one chart revision per change set, recorded decision of round 2).
  Data-pane field icons (map-pin, store, users, package) need a field semantic the dataset contract
  does not carry. The close button stays in the head for keyboard and screen-reader users.
- D5: Preview rows show city names while the formula is incomplete; that needs the preview-by values
  before the formula is valid (a dimension-values call). Currency symbol follows the dataset field
  (mock set to IDR → "Rp").
- D5b: the total caption ("Rp 191,280 for all members, last 30 days") needs a total in the check
  result (contract `CalculationResult.total`).
- D14, D15, D18: not reworked to the new standard this round. Known gaps: D14 is the 520 chart
  inspector, not a 288 Style/Text/Rules pane; D15 controls are chips, not the checklist with per-value
  totals (needs a per-value totals query), and the dependency select and per-filter sync select are
  extra rows; D18 hover tooltip pages and field-parameter switching are not wired.
- View group items handed over by Joseph — **M12, M13, M14, M15, M16, D3 Theme, D12 "From a stage"**:
  not started this round. Theme and From a stage need an additive versioned viz contract and a
  stage browse endpoint through the existing services; no migration.

### Tests repaired without weakening

- `upcast.test.ts`: the inverse page is parsed through the same contract as the golden page, so both
  carry schema-3 defaults (`kind`, `tooltip_page_id`).
- `documents.test.ts`: expects the schema-3 defaults the contract fills (`calculations`, `parameters`,
  `kind: 'report'`) explicitly.
- `qa-editor.test.tsx`: D2 draws unselected marks at 0.25 and the selected mark in ink (now also
  asserted); KPI cards draw the compact value with the exact value in `sr-only` and the title (all
  three asserted); GRID-016 asserts the saved box is a fixed point of `smartSnap` (column, item or
  baseline) with its size kept; CHART-015 measures after the Format pane docks; GRID-019 keeps
  scrolling until all 150 draw, still asserting 150 queries, one per chart, at most 3 at once.
- `qa-editor-a11y.test.tsx`: Build/Format lead the head before Close, so Build is reached with
  Shift+Tab; the accessible name now includes `<label for>`.
- tsc: `calculated-field-dialog.tsx` optional `references` / `notes`; `parameters-pane.tsx` narrows
  to `VisualElement`.

### Checks (round 3)

- `pnpm exec tsc -b --noEmit`: no errors in native-dataviz; remaining errors are in
  `database-explorer/explorer-detail.tsx` and `workspaces/notebook/insert-point.ts` (other groups).
- ESLint on the 9 changed files: 0 errors, 2 existing react-refresh warnings.
- `vitest --maxWorkers=2 src/features/native-dataviz src/features/studio/dataviz`: first run 14 failed
  / 471 passed; after the fixes 3 failed / 482 passed: `data-table` and `dataset-create` pass alone
  (19/19, load), GRID-019 fixed and passing alone. `docs/content.test.ts` 13/13.
- `vitest --project perf` (drag gate 60 items ≤ 8 ms, not loosened): 2/2 passed.
- Backend: no backend change this round. `generate_viz_contracts.py --check`: match.
  `pytest tests/unit/*viz*.py`: 1359 passed. Ruff/mypy not rerun (no backend file changed).
- Real PG17 / engine checks not possible here; not claimed.

## Round 4 (2026-12-05): D4, D5/D5b, D14, D15, D18 to the frame

Diff is the mean pixel difference in the measured region (pane or dialog),
light / dark, before (round 3) → after. Shots are in
`.lakespace-audit/shots/build/`: `<frame>-<theme>-comp.png` (design | built)
and `<frame>-<theme>-diff.png` (heatmap).

| Frame | Region | Diff before → after | Remaining deviations | Status |
| --- | --- | --- | --- | --- |
| D4 grid | change-visual menu | 6.69 → 2.29 / 2.24 | none of substance; anti-aliasing | match |
| D5 calculated field | dialog | → 4.93 / 4.42 | preview values come from the governed query, not the frame's sample | match |
| D5b result total | dialog | → 3.96 / 4.00 | caption lacks ", last 30 days" (no date window in the contract) | blocked (contract) |
| D14 format pane | 1132 52 1440 900 | 4.99 / 4.93 → 2.75 / 2.81 | amber square uses `status-warning` token (#B45309 vs #F59E0B); border token E8E8EB vs E6E8EC | blocked (token owner) |
| D15 filters pane | 1132 52 1440 900 | 7.59 / 7.49 → 5.33 / 5.19 | totals and counts come from live query; row heights within 1 px | match |
| D18 parameters pane | 1132 52 1440 900 | 4.60 / 4.51 → 3.74 / 3.65 | "New what-if/field parameter" groups added below the frame's content (authoring needs them); formula text not indented | blocked (owner decision) |

Phone: `D15-light-phone.png`, `D15-dark-phone.png` (pane as a sheet, no
horizontal scroll). Scrim check on another dialog: `scrim-light.png`,
`scrim-dark.png`.

Built this round: D14 Style/Text/Rules tabs, swatch fields with hex, validated
number fields, Show shadow switch, KPI rule cards with **Matches** and the
**Rule N** chip, tooltip-page select; D15 checklist with totals, single-value
pill, sync and interactions shown read-only in view, a **KPI cards** row, no
pencil; D18 tooltip pages on hover (Ctrl pins), field parameters with a **By**
switch and their authoring.

Shared files changed: `styles/theme.css` (dialog scrim token),
`native-dataviz/lake-kit.tsx` `Segmented` gains `disabled`.

Not done: M12–M16, D3 Theme, D12 "From a stage" (not started this round).

### Checks (round 4)

- Focused vitest (item-panel, format-rules, filter-pane, tooltip-fields,
  editor, documents, a11y): 111 passed.
- Full native-dataviz vitest (`--maxWorkers=2`): 481/485 on the first run; the
  3 defects found (2 contract-default expectations, 1 missing focus ring on the
  new number fields) were fixed and rerun green. NDV-GRID-019 still fails its
  fixed 800 ms wait on this machine (141/150 drawn); with a longer wait it
  passes. Not loosened.
- Drag budget perf: 2 passed. Docs vitest: 15 passed. ESLint: 0 errors.
- tsc: clean for this area; remaining errors are in `database-explorer` and
  `workspaces/notebook` (other groups).
- Backend: viz unit tests 1145 passed; changed-file Ruff clean;
  `generate_viz_contracts.py --check` matches; `mypy app` has 2 errors in
  `agents/memory.py` and `agents/capability_center.py`, files this round did
  not touch.

## Round 5 (2026-12-05): Joseph's decisions on the round 4 blocks, M12, M13, D3, D12

Diff is the mean pixel difference in the measured region, light / dark,
before → after. Shots: `.lakespace-audit/shots/build/<frame>-<theme>-comp.png`
(design | built | overlay) and `<frame>-<theme>-diff.png` (heatmap).

| Frame | Region | Diff before → after | Remaining deviations | Status |
| --- | --- | --- | --- | --- |
| D5b result total | dialog 384 64 1056 600 | 3.96 / 4.00 → 3.86 / 3.90 | caption reads exactly "Rp 191,280 for all members, last 30 days" | match |
| D14 format pane | 1132 52 1440 900 | 2.75 / 2.81 → 2.74 / 2.89 | amber and border are drawn from the dashboard's report theme (D3), not changed in `theme.css` | match |
| D18 parameters pane | 1132 52 1440 900 | 3.74 / 3.65 → 3.02 / 2.95 | "New …" groups gone (shown only with no parameters, or from the parameter's **…** menu); formula indented and bracket-free. The **…** menu is not in the frame: it is the only place left for creating and removing parameters | blocked (owner: where creation lives) |
| D12 From a stage | menu 485 676 895 770 | → 7.02 / 6.81 | band note "PNG, JPEG or WebP up to 2 MB" vs frame "PNG, JPG or SVG up to 5 MB": the existing upload limit refuses SVG and > 2 MB | blocked (owner: security/size limit) |
| D15 filters pane | 1132 52 1440 900 | 5.33 / 5.19 → 5.33 / 5.19 | unchanged; totals and counts come from the live query | match |
| M13 phone filters sheet | sheet 0 244 390 844 | 3.89 / 3.71 (first build) → 2.83 / 2.67 | title count follows the data (2 set vs frame 3); the sync switch is read-only outside **Edit** | blocked (owner: viewers cannot change where filters apply) |
| M12 phone shapes | 0 140 390 760 | → 12.96 / 78.74 | arrows match (52 × 48, 40 inset, words beside). Full-width KPI cards keep the 120 px phone floor (frame 84); report banner and KPI delta lines are content; dark keeps the dashboard light (D7) | blocked (owner: 120 px phone floor vs frame; D7) |

D14 token decision: `tokens.json` defines `status/warning` and `border/default`
as `theme.css` already has them (#B45309, #E8E8EB). The frame's #F59E0B and
#E6E8EC are the customer's brand colours (dash.mjs line 26), so they now come
from the D3 report theme on that dashboard. `theme.css` is not changed, so no
other page can regress.

Built: D5b `CalculationWindow` (contract `preview_window` / `window`, echoed,
applied to preview and total); D18 parameter **…** menu and plain formula;
NDV-GRID-019 waits for the condition (150 drawn, 150 queries, one per chart,
≤ 3 at once) instead of 800 ms; D3 `DashboardTheme` + `theme.set`, **Theme**
popover, theme drawn on canvas, charts, swatches; D12 `GET
/viz/stages/{id}/pictures`, `POST /viz/dashboards/{id}/images/from-stage` (stage
service read check, picture types only, size bound, copied into the dashboard
assets, `storage_connection` never returned); M13 bottom sheet; M12 block arrows
in the phone column.

Not done: M14 drill sheet, M15 tablet chrome, M16 phone layout editor.

### Checks (round 5)

- vitest native-dataviz + docs (`--maxWorkers=2`): 509/510 on the first run;
  `documents.test.ts` expected the new `theme: null` default and was updated;
  rerun 61/61. Focused reruns after later fixes: 22/22, 12/12.
- perf drag gate: 2/2 twice, not loosened. ESLint native-dataviz + docs: 0
  errors (2 found and fixed: conditional hook, hex fallback).
- tsc: only the existing `database-explorer` and `workspaces/notebook` errors.
- Backend: viz pytest 1155 passed; changed-file ruff clean; `mypy app` 2
  existing errors in `agents/`; `generate_viz_contracts.py --check` match.
- Real PG17 / engine / live stage checks not run here; not claimed.

## Round 6 (2026-12-05): Joseph's decisions on the round 5 blocks, M14–M16

Shots: `.lakespace-audit/shots/build/<frame>-<theme>-comp.png` and `-diff.png`.

| Frame | Region | Diff before → after (light / dark) | Remaining deviations | Status |
| --- | --- | --- | --- | --- |
| D18 parameters pane | 1132 52 1440 900 | 3.02 / 2.95 → 3.01 / 2.94 | **…** menu shows only on hover or focus (keyboard, screen reader, touch keep it); rest is harness content | match |
| D12 From a stage / Image band | 485 676 895 770, built shifted (+3, +5) | 7.02 / 6.81 → 6.44 / 6.21 | note now "PNG, JPG or SVG up to 5 MB"; server accepts sanitized SVG and 5 MB, but `nova_viz_assets` CHECKs (0064) still allow only PNG/JPEG/WebP ≤ 2 MB | blocked (owner: migration 0069) |
| M13 phone filters sheet | 0 244 390 844 | 2.83 / 2.67 → 2.72 / 2.65 | title count follows the data (frame data inconsistency); sync switch read-only outside Edit, drawn unfaded | match (note) |
| M12 phone shapes | content-aligned 0 153/186 390 +520 | → 14.17 / 98.57 | full-width KPI 84 px, text fits at 390; report banner and KPI deltas are content; dark stays light (D7, owner decision) | match (note) |
| M14 phone drill sheet | 0 224 390 844 | → 8.32 / 7.28 | sheet, crumbs, 116 px chart, 40 px rows, Export CSV / Ask Astro to the frame; the frame is drawn one level deeper (Day) | match |
| M15 tablet reflow | 0 0 820 1180 | 12.19 / 52.52 → 11.81 / 48.95 | KPI 84 px, no zoom on a reflowed page; app shell rail/top bar and editor header are the shell's; dark D7 | blocked (shell owner) |
| M16 phone layout editor | 0 0 820 1180 | → 8.74 / 32.77 | Web/Phone switch, Add to phone layout list (tick/+, drag and Alt+arrow order), phone preview; drag on the preview itself not built; header chrome is the shell's | match |

Built: D18 hover/focus menu (`pane-chrome` group); D12 `svg_sanitize.py` (stdlib expat, DOCTYPE/ENTITY refused, element/attribute allowlist, links and `url()` only to `#id`), 5 MB, `image/svg+xml` served with `nosniff` and `default-src 'none'; sandbox`; M13 switch unfaded; M12/M15 KPI 84 px; phone column 16 px inset; M14 drill sheet; M16 `PhoneLayoutEditor` through `page.mobile.set` (no contract change); shapes listed in `page.mobile.order` show on phones.

### Checks (round 6)

- vitest native-dataviz + docs (`--maxWorkers=2`): 515/515.
- perf drag gate 2/2 (not loosened); ESLint 0 errors; tsc only the existing `database-explorer` / `workspaces/notebook` errors.
- Backend: viz pytest 1188 passed (29 malicious-SVG cases, upload/serve SVG tests); changed-file ruff clean; `mypy app` 2 existing errors in `agents/`; contracts no drift.
- Not run: real PG17 (the migration is not written), engine, live stage.

## Round 7 (2026-12-05): D12 after the owner approved migration 0069

| Frame | Region | Diff (light / dark) | Remaining deviations | Status |
| --- | --- | --- | --- | --- |
| D12 From a stage / Image band | 485 676 895 770, built shifted (+3, +5) | 6.44 / 6.21 | none in content: "PNG, JPG or SVG up to 5 MB", Upload image, From a stage `@brand_assets`, the Shift/Alt hint; the diff is text antialiasing at sub-pixel offsets | match |

Shots: `.lakespace-audit/shots/build/D12-light-comp.png`, `D12-light-diff.png`, `D12-dark-comp.png`, `D12-dark-diff.png`.

Built: `backend/metadata_migrations/0069_viz_assets_svg.sql` widens only the two `nova_meta.viz_assets` checks (`image/svg+xml`; `size_bytes` 1–5242880). `rollback/0069_viz_assets_svg.sql` restores the 0064 checks. Rows are never changed or removed, so when rows registered under 0069 exist, the narrow checks return `NOT VALID` and apply to new rows only; otherwise they are validated.

### Checks (round 7)

- Real PG17 (disposable fixture, `lockf` lock), with 0067 from #478 (`origin/feat/proxy-tls-sign-in`) placed temporarily before 0068 and removed afterwards:
  - `test_metadata_viz_assets.py` and `test_metadata_workspace_people.py`: 19 passed. This covers SVG and 5 MB registration, the GIF and 5 MB + 1 refusals, and revert/reapply both with and without rows that need 0069.
  - `test_metadata_nova_users.py` and `test_metadata_policy_ownership.py` in the same run: one failure, `test_other_workloads_cannot_touch_users[proxy]`. 0067 grants the proxy login sign-in, and #478 updates that test on its own branch; the failure is not caused by 0069.
- `test_metadata_workspace_people.py` (shared, from 0068) assumed 0068 was the last migration. It now reverts later migrations first and expects them to reapply.
- Unit: `test_native_viz_assets.py` + `test_native_viz_svg_sanitize.py` pass. `test_metadata_schema.py::test_the_user_store_reversal…` fails on this branch with or without 0069, because 0068 has no 0067 before it until #478 lands.
- Not run: applying 0069 to the shared dev metadata DB and a live upload (not asked; the dev processes refuse to start while the migration count differs from their configured schema).
