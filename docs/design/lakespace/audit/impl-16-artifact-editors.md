# impl-16 · LakeStudio Artifacts: editors

Group 16, editors share: the editor bodies (Sheet, Doc, Slides, Canvas with
Code tab, Whiteboard, Chart designer) under
`frontend/src/features/studio/artifacts/editors/`, plus the region popover
(`region.tsx`). The shell around the editors (header, status bar, review
drawer, version history, share dialog, view-only bar, Edit with AI route) was
measured this round by the core agent: see [impl-16-artifacts-core](impl-16-artifacts-core.md).
Those rows are repeated here with their status so the group has one list.

Images: `.lakespace-audit/shots/16-studio-artifact-editors/<frame>-compare-<light|dark>.png`
(design | built, cropped to the editor body, 1440×900 frames). Phone check:
`phone-AR6-AR7-light.png`. The harness rendered each editor alone with each
frame's own content; the shell chrome is not in these images.

**Summary (editor-owned frames):** fixed 3 (AR6, AR7, AR9e, built new) ·
match 4 (AR2, AR5b, AR9, AR9b) · partial 5 (AR3, AR4, AR5, AR9c, AR9d) ·
shell frames per the core report 6 (AR8, AR8b, AR10, AR10b, AR10c, AR10d).

## Frames

| Frame | Status | Measured (built vs design) and what was done | Images |
| --- | --- | --- | --- |
| AR2 Sheet, Astro filling a column | match | Toolbar 38, formula bar, grid columns, pending G2:G9 dashed range, Astro tag, comment thread, Sara cursor all within 1 px. Re-shot after the shared `select`/menu changes: unchanged. | `AR2-compare-*.png` |
| AR3 Doc, tracked changes | partial | Page, margin cards (Replace/Insert chart, Accept/Reject), inline delete/insert marks match. The inserted chart is drawn by the Dataviz engine: it shows a value axis and every bar lake, where the design has no axis and grey bars with the last bar lake. Engine look belongs to `native-dataviz/charts`. Astro tag sits after "deliveries" instead of after "orders." because the stream step is mid-sentence (mock). | `AR3-compare-*.png` |
| AR4 Slides, Astro moving a chart | partial | Rail 132, thumbnails 92×52, stage, guides, target dashed box, Properties 196 match. Chart in the slide: the engine draws the highlight dark and others light lake with rotated labels; the design draws the highlight lake and others grey. Same engine owner. | `AR4-compare-*.png` |
| AR5 Canvas, Astro rewriting a section | partial | Header, segmented, slider, metric cards, section with pending narrative and Astro tag match. "Gross margin by store": the engine rotates 12 store labels and adds a value axis inside the 110 px plot, so bars are short; legend names come from field names ("Sum of margin") where the design writes "At 5% discount / Today, 10%". The chart contract has no per-measure legend label or axis-off option: engine owner. | `AR5-compare-*.png` |
| AR5b Canvas, Code tab | match (decision) | Tabs, file tree, editor lines, Astro range 20–22 and tag match. Recorded decisions of the earlier agent kept: no code runs in the browser, so the tree has no `components/DiscountSlider.tsx`, the header says "Preview runs governed queries only · no infrastructure access" and the status bar says "Read-only · made from canvas.json". Line numbers differ by one because the generated `App.tsx` lists all three metrics (content). | `AR5b-compare-*.png` |
| AR6 Whiteboard, Astro drawing | fixed (built) | **New editor.** Dotted board (2 px dots every 32), palette at (226, 14) measured 425×40 (design 425×40), 30 px tools r7, sketched rect/diamond outlines 1.4 px, sticky 150 wide, arrows with 9 px heads, Astro's in-progress arrow to its pen tip with the 8 px tip, Astro dashed selection on the diamond (416, 118, 168, 106), Sara's rose selection, Jon's teal cursor, zoom at (14, 590), undo/redo at right 66. Remaining: the first sticky grows to 112 high because its four lines and author do not fit 104 (the design lets the author overflow); undo/redo are disabled until you edit (real state; the design draws them enabled); the active tool is Select where the frame shows Arrow (UI state). Dark: the design's dark frame loses the arrows and sticky text (it keeps light-mode ink); built uses the tokens so both stay readable (RULES §5a). | `AR6-compare-*.png` |
| AR7 Chart designer, Astro changing colour | fixed (built) | **New editor.** Fields 188 on bg/subtle with search 26 and ⌘K, Aa/# rows 26, New calculation dashed 28; Mark row 28 with segmented 182×28 at x 810; shelves 34 high, 660 wide; Channel struck red, City solid lake with sparkle, per-shelf Accept and reject; Color outlined while Astro is on it; preview card with legend in the header slot. Remaining: the preview line chart is the Dataviz engine's (value axis, rotated week labels, end markers, engine palette lake/teal/red/grey where the design draws lake/amber/green/teal). | `AR7-compare-*.png` |
| AR8 Review Astro's changes | fixed (core) | Drawer measured by the core agent. | core `r2/AR8-compare-*.png` |
| AR8b Version history | fixed (core) | Measured by the core agent. | core `r2/AR8b-compare-*.png` |
| AR9 Region edit · marking | match | Marquee B7:G13 dashed lake, size readout "B7:G13 · 6 × 7 cells", "Release to ask Astro" hint, status bar summary. The status bar sum differs (mock data). | `AR9-compare-*.png` |
| AR9b Region edit · ask | match | Marked area 2 px lake, popover at area left + 24, 10 below; chip "B7:G13 · 7 stores", prompt, quick actions, Mention row, Send all within 1 px. | `AR9b-compare-*.png` |
| AR9c Region edit · right-click | fixed (round 13) | The sheet had no `contextMenu`; built and measured 7.19 / 9.06 in `impl-16-artifacts-core.md` › Round 13. | `r12/AR9c-*-comp.png` |
| AR9d Region edit · Slides, mention | partial | Slide, rail and region selection match; the popover with the open mention menu is in `region.tsx` (MentionMenu) but was not drawn in this harness, so it is not measured. | `AR9d-compare-*.png` |
| AR9e Region edit · Whiteboard | fixed (built) | Area palette (Mark an area active, 11 tools) 358 wide at (226, 14); confined outline (404, 104, 420, 306) with tag "Editing this area · 4 shapes", outside faded 55 %, Astro drawing the Yes path, the moved shape outlined dashed 3/3. | `AR9e-compare-*.png` |
| AR10 Sheet, full width | match (core) | Measured by the core agent. | core `r2/AR10-compare-*.png` |
| AR10b Edit with AI | partial (core) | Route fixed; the "What should change…" start and @ chip wait for the chat wiring task. | core |
| AR10c Share | partial (core) | Role-based sharing (owner decision: sharing never widens data access). Grantee display names need the grant index (migration 1). | core |
| AR10d View only | fixed (core) | Measured by the core agent. | core |

## What was built

- `editors/whiteboard/` (`model.ts`, `whiteboard-editor.tsx`, `index.ts`, `model.test.ts`):
  `whiteboard/1` body (rect, ellipse, diamond, sticky, text, arrow, line, pen;
  arrows attach to shapes), select/move/marquee, pan, zoom, draw tools, eraser,
  double-click text, board lock, Ask Astro for an image, Mark an area for
  Astro (area anchor with the shapes inside), undo/redo through the shared
  edit stack, Astro/people cursors, selections, live drawing and pending
  outlines, phone layout (palette fits the width).
- `editors/chart/` (`model.ts`, `chart-editor.tsx`, `index.ts`, `model.test.ts`):
  `chart/1` body (native `ChartDefinition`, binding, field list), shelves X, Y,
  Color, Size, Filter by drag or click menu, chip removal, Mark switch with the
  encoding carried over, inline filter value, per-shelf Accept/Reject through
  `onReview`, governed preview with `NativeChart` (viewer's role), phone layout
  (fields hidden, shelves full width).
- `editors/index.ts` registers both. `shared/collab.tsx`: pointer edge uses
  `stroke-white` (lint: no hex). Type fixes in `doc/model.ts`,
  `doc/doc-editor.tsx`, `slides/slides-editor.tsx` (the three tsc errors the
  core report listed).
- Docs: `studio/05-artifacts.md` gains "Draw on a whiteboard" and "Design a chart".

## Backend and contract changes

None. `studio_documents.py` already accepts `whiteboard` and `chart` kinds with
the generic `<kind>.patch` / `<kind>.replace` operations. `editor-contract.ts`
was not changed.

Requests for the contract owner: none blocking. Suggested: a `ChartDefinition`
per-measure legend label and an axis-off style, so AR5/AR3 can match (engine
owner, `native-dataviz`).

## Migrations needed

None for the editors. The core report's list stands (grant index for AR10c).

## Decisions relied on

- Sharing follows roles and never widens data access (RULES §10b, DASHBOARD_RBAC 2026-11-08).
- Chat wiring is a separate task (coordinator 2026-12-04); live Astro activity in the editors is fed by that task.
- The chart's field list is stored with the chart (names and roles only, no rows); rows are read with the viewer's role.
- "Add to Dataviz" and "New calculation" in the chart designer open the Ask Astro box on the chart: a direct add needs a server path from an artifact chart to a dashboard, which does not exist yet.
- Dark whiteboard follows tokens where the dark design frame drops ink strokes (RULES §5a wins).

## Shared component findings

- Dataviz engine (`native-dataviz/charts/chart-options.ts`, other group): the selected mark is drawn dark, not lake; no axis-off or legend-label option; palette names do not give the design's lake/amber/green/teal order. Affects AR3, AR4, AR5, AR7.

## Checks

- `pnpm exec tsc -b --noEmit`: no errors in `studio/artifacts/` (first run: 3 errors in doc/slides editors, fixed; `doc/model.ts` needed two attempts). Other groups' files still report errors.
- `pnpm exec eslint src/features/studio/artifacts/editors src/features/studio/artifacts/region.tsx`: 0 errors (first run 1 error: hex in `collab.tsx`, fixed), react-refresh warnings remain.
- `pnpm exec vitest run --maxWorkers=2 src/features/studio/artifacts src/features/docs`: 6 files, 28 tests passed.
- Visual judge (LLM) on light, dark and phone composites: AR6/AR7/AR9e read as the frames; remaining gaps are the engine chart look listed above.
- Harness copies (`frontend/.shot-artifact-editors.mjs`, `frontend/shot-artifact-editors.html`, `frontend/src/__shot__/`) deleted.

## Round 14 · Owner decisions (2026-12-06)

- **AR3, AR4, AR5: accepted deviation.** Artifact charts use only the options the native-dataviz engine supports: title, legend, labels, axis titles, palette (neutral, categorical, single tone) and conditional formats. The engine has no axis-off style, per-measure legend label or highlight colour, so the bars and axes differ from the frames.
- **AR9d: fixed · 6.42 / 7.28.** A slides fixture ("Q4 board pack", 7 slides; slide 3 uses the two-column layout with a bound chart) was added to the shot harness. The shot marks an area on slide 3 and types `@`. The region's mention menu now uses the composer's mention list: a "Mention" search field, then Astro, semantic views and their metrics, and files from My files, with the "Tables are not listed" footer. Typing `@` keeps the character in the prompt and opens the menu with an empty search. The region names a single item's type ("Slide 3 · area · chart"). Remaining differences: the frame draws the artifact in a panel beside the chat (the shot uses the page route, as AR9c does), the frame lists Agents, which one-agent Studio cannot mention, and the chart colours come from the engine (decision above). `shots/16-studio-artifacts-core/r12/AR9d-{light,dark}-comp.png`
