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
