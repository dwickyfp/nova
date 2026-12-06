# LakeSpace audit: LakeStudio Artifacts and Dashboards

Area: `studio-artifacts-dash`. Frames: INDEX.md "LakeStudio · Artifacts" (20) and "LakeStudio · Dashboards" (25).
Built page: Vite dev server at `http://127.0.0.1:5174`, API mocked by `frontend/.shot-studio-artifacts-dash.mjs`
(copied from `harness/shot-studio-dash.mjs`, with Studio settings, threads, presence and two dashboard filters added).
Viewport 1440×900, light and dark.

**Summary: 45 frames. match 0 · fixed 0 · partial 20 · not built 24 · n/a 1.** Six of the partial frames (D2, D3, D6, D9, D10b, D11) had geometry fixed and re-measured in this round. Each still has feature differences, so none is counted as `fixed`.

No frame matches its design in every detail. The Artifacts section is not built: `/studio?view=artifacts`
renders the Dashboards home, and there is no Sheet, Doc, Slides, Canvas, Whiteboard or Chart artifact editor.

Images are under `.lakespace-audit/shots/studio-artifacts-dash/`. `<id>-compare-<theme>.png` is design | built.

## Frames

| Frame | Section | Route / state | Status | Measured differences (built vs design) | Fix | Images |
| --- | --- | --- | --- | --- | --- | --- |
| AR0 Collaboration with Astro · spec | Artifacts | — | n/a | Spec sheet, no page | — | — |
| AR1 LakeStudio · Artifacts | Artifacts | `/studio?view=artifacts` | not built | The route renders the Dashboards home. The sidebar has no Artifacts or My files item. There are no type tabs (Sheets, Docs, Slides, Canvas, Whiteboards, Charts), no Everyone/Mine switch and no artifact cards. | — | `AR1-compare-light.png`, `AR1-compare-dark.png` |
| AR2 Sheet, Astro filling a column | Artifacts | — | not built | No sheet artifact editor | — | — |
| AR3 Doc, tracked changes | Artifacts | — | not built | No doc editor | — | — |
| AR4 Slides, Astro moving a chart | Artifacts | — | not built | No slides editor | — | — |
| AR5 Canvas, Astro rewriting a section | Artifacts | — | not built | No canvas artifact | — | — |
| AR5b Canvas, Code tab | Artifacts | — | not built | — | — | — |
| AR6 Whiteboard, Astro drawing | Artifacts | — | not built | — | — | — |
| AR7 Chart designer, Astro changing colour | Artifacts | — | not built | No standalone chart artifact | — | — |
| AR8 Review Astro’s changes | Artifacts | — | not built | — | — | — |
| AR8b Version history | Artifacts | — | not built | — | — | — |
| AR9 Region edit · Sheet, marking an area | Artifacts | — | not built | — | — | — |
| AR9b Region edit · ask about this area | Artifacts | — | not built | — | — | — |
| AR9c Region edit · right-click on a selection | Artifacts | — | not built | — | — | — |
| AR9d Region edit · Slides, mention | Artifacts | — | not built | — | — | — |
| AR9e Region edit · Whiteboard | Artifacts | — | not built | — | — | — |
| AR10 Artifact page · Sheet, full width | Artifacts | — | not built | — | — | — |
| AR10b Edit with AI · new chat with the artifact | Artifacts | — | not built | — | — | — |
| AR10c Artifact page · Share | Artifacts | — | not built | — | — | — |
| AR10d Artifact page · View only | Artifacts | — | not built | — | — | — |
| D1 Home with favorites | Dashboards | `/studio?view=dashboards` | partial | Matches: header title y 81 and description y 102, toolbar 26 high at y 127, card width 372, grid gap 14, thumbnail 130, info padding 10/12/12. Differs: Favorites section and star not built. No `…` menu on the card title row (design: star 14 + ghost sm button). Avatar stack shows only the owner, while the design shows shared-with people. Description says "with roles" where the design says "with people and roles", a recorded product decision that dashboards follow roles. Last line is "Edited …" instead of "draft open" or "Made with Astro". The sidebar has no Artifacts or My files item (shell area). | — | `D1-compare-*.png` |
| D1b Home, no favorites yet | Dashboards | same, nothing starred | partial | The dashed "Star a dashboard…" hint (44 high, radius 10) is not built. Otherwise as D1. | — | `D1b-compare-*.png` |
| D2 View, cross-filtered | Dashboards | open "Retail performance" | partial | Header 52 high, title Body/Medium, Canvas/Data segmented 26, icon buttons 22 with 13 icons, Edit/Publish sm 22: match. Filter bar 38 high, padding 16, funnel 13: match. Applied filter chip padding was 6/6 and is now 8/4 (SPEC Filter chip / applied). Remaining: header leads with a 22 back button at padding 10, where the design has a 28 dashboard logo at padding 14. No favourite star. No Ask Astro in Studio's Dashboards view (it is in the Dataviz tab). Filters use dropdown chips with a chevron instead of × chips. No "Reset" link. Page tabs have no zoom controls (−, 100%, +, fit). | `filters.tsx` CHIP padding | `D2-compare-*.png` |
| D3 Edit, free layout | Dashboards | Edit, then Layers | partial | Insert bar 40 high, padding 10, gap 2, item 28 high, radius 6: match. Item icons were 12 and are now 14. Item padding was 6/7 and is now 7/7. Format pane is 288 wide: match. Remaining: labels are Shape, Icon, Image, Filters, Arrange; the design has Shapes and icons, Filter, Button, Calculated field, Theme. No Snap switch (grid and snap are icon toggles). Layers is a tab in the right pane, not a 232 left pane. The pane head is "Format and layers" with Format/Layers/Tab order tabs, not Build/Format/Data. No page size or zoom in the page tabs. | `insert-menu.tsx` INSERT_ITEM | `D3-compare-*.png` |
| D4 Build a visual | Dashboards | Edit, then Chart | partial | Build pane 298 and Data pane 222: match. Visual tiles are in a 4-column grid with 16 types. Differences: the build pane adds a chart preview and a Chart name field above Visual type. The wells are X axis and Y axis rather than Bars, Line, Legend and Tooltips. In the narrowed canvas, KPI values are cut off ("3.2B" is clipped at the bottom), because the card text does not scale with the canvas. | — | `D4-compare-*.png` |
| D5 Calculated field, formula | Dashboards | — | not built | No calculated field dialog | — | — |
| D5b Calculated field, describe it | Dashboards | — | not built | — | — | — |
| D6 Astro, prompting | Dashboards | `/studio?tab=dataviz`, dashboard open | partial | The Astro pane was 400 wide and is now 388. Header with mark, "Astro", "Can read and edit this dashboard" and the composer: built. Remaining: the empty state has a different greeting and suggestions (no "Ask Astro" list or Recent chats). The composer has no context chips, model selector or approval selector. | `dataviz-workspace.tsx` DEFAULT_WIDTH | `D6-compare-*.png` |
| D7 Astro, thinking and drafting | Dashboards | — | partial | The assistant streams and proposes changes in the Dataviz tab, but this state needs a live model, so it was not reproduced with mocks and not measured | — | — |
| D8 Astro, applied for review | Dashboards | — | partial | Proposal review exists (Neva pointer, highlighted widgets). Not reproduced with mocks, not measured. | — | — |
| D9 Visual menu, tooltip page, drill through | Dashboards | Edit, then a visual's `…` | partial | The menu was 164 wide, which cut off "Link to a dashboard…". It is now 240, the design width. Menu items are 28: match. Remaining: the menu has only Edit chart, Link to a dashboard, Duplicate and Remove. The design adds Ask Astro, Explain the change, Drill down, Drill through submenu, Show as table, Export data, Bring to front and Edit interactions. No tooltip page. The menu shows only in edit mode, where the design shows it in view mode. | `canvas.tsx` widget menu `w-60` | `D9-compare-*.png` |
| D10 Publish changes | Dashboards | Publish | partial | Dialog 560 wide: match. Body differs: a "What changed" text box instead of the change list, a "Who sees it" card instead of a sharing summary with avatars, no "Notify people" switch and no "Preview as role". The dialog is centred vertically (top 256), where the design has it at y 90. | — | `D10-compare-*.png` |
| D10b Version history | Dashboards | Version history | partial | The drawer was 440 wide and is now 420, at x 1012, y 8, matching kit `drawer` with w 420. List padding was 16 and is now 18 by 16, and the 4 gap between items is removed, so items start at x 1031 as in the design. Remaining: no All/Published/By Astro filter, no per-version description line, no "Restore this version" footer. The header adds a description line. | `editor.tsx` HistorySheet | `D10b-compare-*.png` |
| D11 Share with people and roles | Dashboards | Share | partial | Dialog 580: match. Access rows were 49 high and are now 46. The permission select was 160×28 and is now 104×26. Remaining: role-only sharing (recorded decision: dashboards follow roles, no people). A Role select and text field replace the token input. No avatars, no row-filter or mask notes, no General access row and no Copy link. Each row has an Export checkbox. Footer is Close and Save sharing, not Done. | `share-dialog.tsx` | `D11-compare-*.png` |
| D12 Insert shapes, icons and images | Dashboards | Edit, then Shape | partial | The Shape menu lists 5 shapes (rectangle, ellipse, line, pill, triangle), and Icon and Image are separate buttons. The design has one 410-wide picker with search, connectors, lines and arrows, block arrows, flowchart, callouts, stars, icons and an image section. | — | `D12-compare-*.png` |
| D12b Block arrow selected | Dashboards | — | not built | No block arrow shapes | — | — |
| D12c Dragging a shape over cards | Dashboards | — | partial | Dragging elements with snapping is built (the drag performance gate covers it). The drag state with gap marks was not reproduced in a still image. | — | — |
| D12d Shape menu, order | Dashboards | Edit, then Arrange | partial | Order, group, lock, hide, duplicate and delete are in the toolbar Arrange menu (items 28: match). There is no right-click context menu on a shape. Missing items: Cut, Copy, Paste, Send behind visuals, Pin to a card, and the explanatory footnote. | — | `D12d-compare-*.png` |
| D12e Layers and order | Dashboards | Edit, Layers, Layers tab | partial | The layers list is a tab of the 288 right pane, not a 232 left pane with a 40 order toolbar. | — | `D12e-compare-*.png` |
| D13 Connector arrow between cards | Dashboards | Arrange › Connect with a line | partial | Connectors between two selected items, with line ending and path settings, are built. Not reproduced as a still image with mocks, so not measured. | — | — |
| D14 Style and conditional formatting | Dashboards | Edit chart › Format | partial | Chart Format tab and conditional formatting exist in the chart inspector. Not measured against the frame. | — | — |
| D15 Filters, sync and cross-filter | Dashboards | Edit, then Edit filters | partial | Built as a 420 drawer ("Filters") listing filters and an Add a filter form. The design docks a 300 pane with cascading City/Store lists, "Sync across pages" and "When you select…" interaction toggles. Cross-filter chips ("Selected · …") are built in the filter bar. | — | `D15-compare-*.png` |
| D16 Drill to detail, City › Store › Day | Dashboards | click a mark | partial | Drill down and back up exist in `charts/drill.ts` and the canvas. Not reproduced with mocks, so not measured. | — | — |
| D17 Bookmarks, show and hide groups, toggle button | Dashboards | — | not built | No bookmarks or toggle buttons | — | — |
| D18 Tooltip page and what-if parameter | Dashboards | — | not built | No tooltip pages or what-if parameters | — | — |

Counts: partial 20 (D1, D1b, D2, D3, D4, D6, D7, D8, D9, D10, D10b, D11, D12, D12c, D12d, D12e, D13, D14, D15, D16; geometry fixed in D2, D3, D6, D9, D10b, D11). Not built 24 (19 AR frames,
D5, D5b, D12b, D17, D18). n/a 1 (AR0). Total 45.

## Shared component findings

- `components/ui/sheet.tsx`: the right drawer defaults to `sm:max-w-[440px]`. That matches kit `drawer` (w 440,
  inset 8), but D10b sets w 420. Fixed locally with a class on the Version history sheet; no shared change needed.
- `components/ui/button.tsx` size `sm`: `has-[>svg]:pl-1.5` and `[&_svg:not([class*='size-'])]:size-3` override
  `ps-*`/`[&_svg]:size-*` passed in by features. Insert bar items measured 12 px icons and 6 px left padding against
  14 and 7, and filter chips measured 6/6 against 8/4. Fixed locally with matching variant classes. Shared fix to
  consider: let caller padding and icon size win.
- Studio sidebar (`features/studio/studio-sidebar.tsx`, owned by `studio-chat-news`): no "Artifacts" or "My files"
  item, which AR1 and D1 show between Dashboards and Capabilities.
- Studio top bar: shows "Dashboards" only. D2 to D18 show breadcrumbs "Dashboards › Retail performance › Edit", and the
  Agent/Dataviz switch is not in the design top bar.

## Other findings

- The harness mock for `/viz/dashboards/{id}/presence` returned `{ viewers: [] }`, so `PresenceAvatars` crashed the
  editor (`others.reduce` on undefined). The real API returns `{ others, more }`, so this is a mock error, not a
  product bug. The copied harness now returns the right shape. The original `harness/shot-studio-dash.mjs` still has
  the old shape.
- D4: in a narrowed canvas (the Build pane open), KPI card values and titles are clipped, because the text does not
  scale with the canvas. This is a product defect in `dashboard/canvas.tsx` and is not fixed here.

## Commands and results

- Screenshots: `node .shot-studio-artifacts-dash.mjs <path> <out> <theme> 1440 900 '<clicks>'` for every state above,
  light and dark. Failed attempts:
  - D9 failed until the click ran in edit mode, because the `…` menu exists only while editing.
  - D11 dark failed once and D11 light rendered blank once while other agents' HMR reloads ran; both reshot.
  - My first INSERT_ITEM edit nested single quotes and broke the Vite transform of `insert-menu.tsx` for about a
    minute. It was fixed right away by switching that string to double quotes.
- Composites: `python3 -I .lakespace-audit/shots/studio-artifacts-dash/compose.py`.
- `pnpm exec tsc -b --noEmit`: exit 0, run twice: after the first fixes and after the last ones.
- `pnpm exec eslint` on the 7 changed files (`dashboard/{filters,insert-menu,editor,share-dialog,canvas}.tsx`,
  `studio/dataviz/dataviz-workspace.tsx`, `studio/dataviz/dataviz-panel.test.tsx`): exit 0.
- `pnpm exec vitest run --maxWorkers=2 src/features/native-dataviz/dashboard src/features/studio/dataviz`:
  27 files, 256 tests passed, exit 0. This includes the 60-item drag gate (`drag-budget.perf.test.tsx`), which passed
  unchanged. `dataviz-panel.test.tsx` now expects the 388 px default width from D6, not 400.
- Changed files: `frontend/src/features/native-dataviz/dashboard/{filters,insert-menu,editor,share-dialog,canvas}.tsx`,
  `frontend/src/features/studio/dataviz/dataviz-workspace.tsx`, `frontend/src/features/studio/dataviz/dataviz-panel.test.tsx`.
  No label, API, test ID or behaviour changed, so no `/docs` update was needed.
