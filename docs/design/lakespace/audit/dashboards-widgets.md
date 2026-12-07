# LakeSpace audit: Dashboards, widgets area

Summary (frames with widget rendering: D2, D3, D4, D9, D12, D14, D16, D17, D18):
partial 6 · fixed 1 · owned by another area 2. No frame is a full match: the
remaining gaps are listed per row.

Method: a throwaway Vitest browser test (deleted) rendered `DashboardCanvas` in
view mode with the D2 page at its design geometry (1140×641 page, card radius 10,
padding 14), with the dataset query mocked at the HTTP boundary. It measured
`getBoundingClientRect` and computed style, then saved light, dark and selected
screenshots. The app harness could not be used because `editor.tsx` imports
`ShapeMenu`, which `insert-menu.tsx` no longer exports (another area's change in progress).
Geometry was taken from `docs/design/lakespace/source/dash.mjs` (`vis()`,
`retailPage()`, `combo()`, `javaMap()`). Measurements are at canvas scale 0.97.

| Frame | Widget | Status | Measured (built vs design) | Built | Remains | Images |
| --- | --- | --- | --- | --- | --- | --- |
| D2 | KPI card | fixed | Icon tile 28×28 round, label Caption muted at x50, value 20/500 "Rp 48.2B", "1.26M", "Rp 182K", "4.1%"; change Caption "+6.4% vs last week" green, "+0.8 pt" red for refund rate; sparkline 88×28 at the bottom right. Matches design. | Icon tile (lake, or danger when lower is better), compact value ≥10k with the full value for screen readers and on hover, change in % or points with U+2212 minus, comparison words, polarity colour, sparkline from a second governed query over the trend field | Inspector controls for icon, comparison words, polarity and trend (build area) | `.lakespace-audit/shots/widgets/D2-compare-light.png`, `D2-compare-dark.png` |
| D2 | Card chrome | partial | Title 13/500 at card y+13, subtitle 11 px muted, padding 14, r10, border default | Subtitle line, series legend portalled into the title row (8 px square swatches, gap 12), view-mode hover outline, hover icon bar 26 high at 7 px from top-right, r6 | View-mode filter/maximize/ellipsis buttons (collab/view areas) | `D2-canvas-light.png`, `D2-canvas-dark.png` |
| D2 | Combo "Weekly revenue and refund rate" | partial | Legend top-right in title row; axis labels 11 px; gridlines; bars gap 44%; line has a ringed last point | Light bars with selected mark in text colour, others at 25%; dark tooltip card with rows; last-point ring | "Surabaya share in dark" overlay needs a highlight interaction (editor/filter-model, not this area); measure labels read "Sum of net revenue" not "Net revenue" (column label adds the aggregation); report-theme navy/amber not wired to the palette | `D2-compare-light-selected.png` |
| D2 | Map "Revenue by city" | partial | Legend centred under the map, square swatches, "Selected" item | Neutral palette in one colour with a single legend item; selected group in foreground at 0.85, others 0.22 | Tiles cannot load in the test browser, so the screenshot shows the load-failure message; bubble labels on the map | `D2-canvas-light-selected.png` |
| D2 | Table "Top stores" | partial | Header Caption muted, no row borders, rows 21 px pitch, first row at y+60 | Signed, green/red change column (difference calculations or value-effect rules), compact currency with full value as title, muted rows, clickable and keyboard-selectable rows | Narrow card overflows horizontally at the design width (column min widths) | `D2-canvas-light.png` |
| D2 | Bar list "Refund reasons" | fixed | Rows from y+41, pitch 21, track 160×8, value at the right | New `bar_list` visual: ranked rows, track scaled to the largest, first bar full colour then 60%, click to select, muted rows | Colour follows `viz-mark`, design uses amber from the report theme | `D2-compare-light.png` |
| D2 | Image/promo card | not built | — | — | Image card with caption and badge (insert/images area) | `design-D2.png` |
| D3 | Widgets in edit mode | partial | Same rendering as D2 in edit mode | Same widget code path | Selection chrome belongs to the canvas area | — |
| D4 | Build-a-visual preview | partial | Preview uses the same renderer | `bar_list` listed in Visual type; builder model round-trips subtitle, icon, comparison words, polarity and trend | Inspector fields for the new settings; a `bar_list` icon in `VISUAL_ICONS` (build area) | — |
| D9 | Hover icon bar, tooltip card | partial | Icon bar 26 high, r6, surface, border default | Hover bar geometry; dark tooltip card | Tooltip pages and drill-through (build area) | `design-D9.png` |
| D14 | KPI rule styling | partial | — | `data-kpi-rule` marks the KPI; card border and fill follow `has-[...]` rules; value colours by the rule tone with a spoken meaning; `between` operator matched in `pivot.ts` | Inspector entry for `between` (chart-inspector.tsx, build area); not screenshotted | `design-D14.png` |
| D16 | Drill to detail | other area | — | — | Drill modal (City › Store › Day) not built here | `design-D16.png` |
| D12, D17, D18 | Shapes, bookmarks, what-if | other area | Widgets render with the same code | — | Owned by canvas/build areas | — |

## Contract and backend changes

`backend/app/modules/viz/contracts/charts.py` and `dashboards.py`. Generated
browser contracts were regenerated with `scripts/generate_viz_contracts.py`.

- `Visual` gains `bar_list`, which uses the category encoding.
- `SingleMeasureEncoding` gains `comparison_label`, `polarity` and `trend`.
  A trend is accepted only on a KPI.
- `ChartStyle` gains `subtitle` and `icon`, a curated `IconName`.
- `IconName` gains `receipt` and `rotate-ccw`.

Every new field is left out when it holds its default, so stored revisions
serialize byte for byte as before (tested). No upcaster and no PG migration are needed.

## Requests for other areas

- dashboards-build:
  - Inspector controls for Subtitle, Icon, Comparison words, Lower is better and Trend field.
  - A `bar_list` entry in `VISUAL_ICONS`.
  - `between` in `chart-inspector.tsx`, which currently fails `tsc`.
  - A highlight interaction for "share in dark".
- Owner of `editor.tsx` / `insert-menu.tsx`: `ShapeMenu` import is broken, which
  blocks the app from loading.

## Round 12 recheck (2026-12-06): D9

16.18 / 32.17 with the visual menu open (`.lakespace-audit/shots/17-studio-dashboards/r12/D9-light-comp.png`). The menu is built. Each item shows only where it can act: Drill down and Drill through need drill targets, which the mock does not have, and Duplicate, Bring to front and Edit interactions appear in edit mode only, although the frame draws them in view mode. Not built: the funnel (visual-level filters) and maximize (focus mode) buttons in the hover bar, which are new capabilities. The rest is mock content (banner, sparklines, bubble map). Dark is D7. Status: partial.

## Round 13 (2026-12-06): D9 hover bar

The hover bar holds sparkles, funnel, maximize and ⋯, as the frame does, and it stays visible while its menu or popover is open.
- **Funnel** opens **Filters on this visual**. It lists the dashboard filters on the chart's dataset with their values and the selections made in other charts. The editor passes these through `visualFilters`.
- **Maximize** opens focus mode. The chart fills the canvas area over a scrim; Esc (outside menus), a click on the scrim or the button returns to the report. It only works while reading and never on a phone.

Whole screen: 16.26 / 32.20; the rest is mock content, and dark is D7. Shots: `D9-light-comp.png`, `D9filters-built-light.png`, `D9focus-built-light.png`. Status: fixed.
