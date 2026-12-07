# LakeSpace audit: Components area

Summary (49 frames): match 18 · fixed 13 · partial 2 · not built 0 · n/a 16.

Method: a throwaway harness page (deleted) rendered every shared component and,
where no shared component exists, the feature kit that implements the frame
(`features/monitoring/components/lake-kit.tsx`, `features/intelligence/lake-kit.tsx`).
Playwright measured `getBoundingClientRect` and computed style in light and dark,
resolving each colour back to its token name. Raw numbers are in
`.lakespace-audit/shots/components/measure-{light,dark}.json`; composites are
design | built light | built dark at 2x.

Foundations were checked token by token: every colour role in `tokens.css`
(light and dark) against the first and `.dark` blocks of `frontend/src/styles/theme.css`,
every radius, space, control and row size, the three shadows, the scrim, and all
17 type styles (size, line height, weight, letter spacing, tabular figures).

| Frame | Section | Route / state | Status | Measured differences (built vs design) | Fix | Images |
| --- | --- | --- | --- | --- | --- | --- |
| Typography rules | Foundations | `theme.css` `type-*` utilities | match | All 17 styles equal tokens.json | — | `.lakespace-audit/shots/components/harness-light.png` |
| Colour | Foundations | `theme.css` tokens, light + dark | match | Only owner-approved deviations (DESIGN.md 2.7): light `status/danger` #D12121 vs #DC2626, `chart/2` #D97706 vs #F59E0B, `chart/4` #0E9AAB vs #0EA5B7; dark `shadow/surface` `0 0 #0000` vs `none` (renders the same); dark primary label #FFFFFF (deliberate) | Kept, as instructed | `.lakespace-audit/shots/components/harness-dark.png` |
| Spacing, radius, elevation | Foundations | `theme.css` | match | Radius 4/6/7/8/10/12/12/14, space 4–24, controls 22/26/28, rows 52/34/28/26/28, shadows and scrim all equal | — | — |
| Text style sources | Icons | — | n/a | Technical 10×10 frame holding style sources | — | — |
| Icons | Icons | lucide-react | match | Same lucide set (design extracts lucide paths). Design keeps a 1.33 px stroke at every size; lucide scales it (1.17 at 14, 1.0 at 12): under 1 px | — | — |
| Button | Components | `ui/button.tsx` | fixed | Secondary icon was text/primary, design text/secondary. All sizes match: md 26, pad 0 10 0 8, gap 5, 14 icon, Body/Medium; sm 22, pad 0 8 0 6, gap 4, 12 icon, Caption/Medium; r8 | Secondary/outline icon → `text-ink-secondary` | `.lakespace-audit/shots/components/Button.png` |
| Icon button | Components | `ui/button.tsx` icon, icon-sm | fixed | 26/22, r8, icons 14/13 match; Secondary icon colour as Button | Same fix | `.lakespace-audit/shots/components/Icon-button.png` |
| Input | Components | `ToolbarSearch` (monitoring kit), `data-table/toolbar.tsx` | fixed | Kit: 26 high, icon 13 at 8, text at 27 (8+13+6) match. data-table toolbar search was 32 high with no icon | Toolbar search 26 high with the 13 px muted search icon | `.lakespace-audit/shots/components/Input.png` |
| Search field | Components | `components/search.tsx` | match | 220×26, pad 0 5 0 8, gap 6, r7, border/shell, ⌘K key r4 (checked from classes; not rendered, it needs the search provider) | — | — |
| Select | Components | `ui/select.tsx` trigger | match | 200×28, pad 0 8 0 10, gap 6, r8, border/strong, 14 muted chevron | — | `.lakespace-audit/shots/components/Select.png` |
| Field | Components | `ui/label` + `ui/input` | match | 280×48, gap 6, label Caption text/secondary, control 28, pad 0 10, r8 | — | `.lakespace-audit/shots/components/Field.png` |
| Textarea | Components | `ui/textarea.tsx` | match | 320×68, pad 8 10, r8, Body, muted placeholder | — | `.lakespace-audit/shots/components/Textarea.png` |
| Checkbox | Components | `ui/checkbox.tsx`, data-table filter | fixed | ui: 16, r4, border/strong, primary on, 12 icon match. Faceted filter used its own r6 lake-outlined box at 50% opacity and a 16 px check | Filter checkbox now r4, border/strong off, primary on, 12 check | `.lakespace-audit/shots/components/Checkbox.png` |
| Radio | Components | `ui/radio-group.tsx` | match | 16, round, 6 px surface dot | — | `.lakespace-audit/shots/components/Radio.png` |
| Switch | Components | `ui/switch.tsx` | match | 30×18, pad 2, 14 knob, border/strong off, accent/lake on | — | `.lakespace-audit/shots/components/Switch.png` |
| Badge | Components | `ui/status-badge.tsx` | match | 18 high, pad 0 8 0 7, gap 5, r10, 6 dot, Caption in tone on tone-bg, all five tones, both themes | — | `.lakespace-audit/shots/components/Badge.png` |
| Trend | Components | none shared (`features/dashboard/home-metrics.tsx`) | n/a | No shared Trend component; checked via the metric card: 18 high, pad 0 6 0 4, gap 2, r6, 12 icon, Caption/Medium | — | `.lakespace-audit/shots/components/Trend.png` |
| Chip | Components | kits `ContextChip` | n/a | Both kits: 20 high, pad 0 8 0 6, gap 5, r6, border/default, 12 muted icon | — | `.lakespace-audit/shots/components/Chip.png` |
| Tag | Components | `ui/badge.tsx` secondary | fixed | Had a 1 px transparent border: 62 wide vs hug 58 (pad 0 6 measured 0 7 outer) | Border only on the outline variant | `.lakespace-audit/shots/components/Tag.png` |
| Count | Components | kits `CountPill` | n/a | 16 high, pad 0 6, r9, Caption text/secondary on bg/muted | — | `.lakespace-audit/shots/components/Count.png` |
| Kbd | Components | `components/command-menu.tsx` | match | 16 high, pad 0 5, r5, Caption muted on bg/muted (from classes) | — | — |
| Avatar | Components | kits `InitialsAvatar` | n/a | 20/24/32 round, Caption/Medium, tone tints; `ui/avatar` is the image primitive (default 32, bg/muted) | — | `.lakespace-audit/shots/components/Avatar.png` |
| Icon tile | Components | kits `IconTile` | n/a | 28 and 32 match (r8, 16 icon). Size 24: monitoring kit r8 and 13 icon, intelligence kit r7; design r6, 14 icon | Feature-owned, reported | `.lakespace-audit/shots/components/Icon-tile.png` |
| Nav item | Components | `ui/sidebar.tsx` via shell | n/a | Rendered only in the shell; Shell area measures it. Classes: 26 high | — | — |
| Nav group | Components | shell | n/a | As Nav item | — | — |
| Tab | Components | `ui/tabs.tsx` underline | match | 32 high, gap 18, Body secondary, active Body/Medium primary, 2 px ink underline, border/default strip | — | `.lakespace-audit/shots/components/Tab.png` |
| Editor tab | Components | `features/workspaces/workspace-tab-strip.tsx` | n/a | Workspace feature owns it | — | — |
| Segment | Components | `ui/tabs.tsx` pill, kits `Segmented` | fixed | ui track radius 8, design Segmented track 7; segments 22, pad 0 8, gap 5, r6, active white with 0 1 2 #18181B14 match | Track → `--radius-nav` | `.lakespace-audit/shots/components/Segment.png` |
| Breadcrumb | Components | top bar (shell) | n/a | No shared component; the Shell area owns the top bar | — | `.lakespace-audit/shots/components/Breadcrumb.png` |
| Filter chip | Components | `data-table/faceted-filter.tsx`, kits | fixed | data-table trigger was a 32 px outline button with a 16 px plus-circle and Body/Medium. Now 65.7×22, pad 0 8 0 6, gap 4, r6, dashed border/strong, 12 plus, Caption secondary. Kit plus icon is text/secondary, design text/muted | data-table trigger rebuilt to SPEC | `.lakespace-audit/shots/components/Filter-chip.png` |
| Filter chip / applied | Components | data-table trigger with values, kits | fixed | data-table showed values as badges after a separator; now key muted + value primary on border/default, r6, 22. Monitoring kit: 102.9 vs 99 wide (12 icon inside a 16 button) | data-table fixed; kit reported | `.lakespace-audit/shots/components/Filter-chip-_-applied.png` |
| Menu item | Components | `ui/dropdown-menu.tsx` | match | 28 high, pad 0 8, gap 8, r6, 14 muted icon, Body, Caption muted shortcut; danger label and icon status/danger | — | `.lakespace-audit/shots/components/Menu-item.png` |
| Menu item / described | Components | `features/workspaces/explorer/new-item-button.tsx` | n/a | Workspace feature owns it | — | — |
| Tooltip | Components | `ui/tooltip.tsx` | fixed | 74×24, pad 0 8, r8, ink fill match. Arrow drew (10×5; Radix inline `display:block` beat `hidden`); dark label was bg/surface #141417 vs text/inverse #18181B | Arrow `hidden!`; label `text-(--text-inverse)` | `.lakespace-audit/shots/components/Tooltip.png` |
| Toast | Components | `ui/sonner.tsx` | fixed | Was 356×74, pad 16, r8, 13 px text, 20 px icon in text colour, shadow 0 4 12, no close. Now 340×50, pad 0 10 0 14 (+8 vertical centring), gap 10, r12, border/default, shadow/popover, 16 status icon, Body/Medium title, Caption muted body (264 wide), 14 px close at the end | Styled through Sonner options; close button on | `.lakespace-audit/shots/components/Toast.png` |
| Callout | Components | `ui/alert.tsx`, monitoring kit `Callout` | fixed | Alert was pad 12 16, gap 12, a border, white fill, text/primary. Now 38 high, pad 10 12, gap 8, r10, no border, tone background, 16 icon in tone, Body text/secondary. Kit already matched | Alert rebuilt; info/success/warning variants added, `destructive` kept | `.lakespace-audit/shots/components/Callout.png` |
| Metric card | Components | `ui/metric-card.tsx` | partial | 280×113 vs 108. Children match SPEC (pad 12 14 10 14, gap 8, 22 tile r6 13 icon, Figure/Large, divider, Caption footer), but they add up to 111 plus a 2 px border; the design frame is fixed at 108. Design inconsistency, not a build error. `features/dashboard/home-metrics.tsx` has its own copy | Not changed; needs a design decision | `.lakespace-audit/shots/components/Metric-card.png` |
| Table header cell | Components | `ui/table.tsx`, `data-table/column-header.tsx` | fixed | th 30, pad 0 10, Caption muted, border/default bottom match. Sortable header was a 32 px ghost button (taller than the 30 row) with 16 px radix icons | Header is a Caption muted label with a 12 px arrow when sorted | `.lakespace-audit/shots/components/Table-header-cell.png` |
| Table cell | Components | `ui/table.tsx` | match | 34 high, pad 0 10, Body, row border/subtle | — | `.lakespace-audit/shots/components/Table-cell.png` |
| Property row | Components | `features/database-explorer/object-header.tsx` | n/a | Feature owns it | — | — |
| Inline stat | Components | kits `InlineStat` | n/a | Caption muted over Figure/Small primary (12/16/500 tabular) | — | `.lakespace-audit/shots/components/Inline-stat.png` |
| Progress | Components | none shared | n/a | No shared progress bar | — | — |
| Step dots | Components | none shared | n/a | No shared component | — | — |
| Empty state | Components | `ui/empty-state.tsx` | match | pad 24 16, gap 10, 36 tile r10 bg/muted, 18 icon text/secondary, Title/Section, Caption muted, gap 2, secondary 26 action. Monitoring `LakeEmpty` icon is text/muted | Kit reported | `.lakespace-audit/shots/components/Empty-state.png` |
| Skeleton row | Components | `ui/skeleton.tsx`, intelligence `SkeletonListRows` | fixed | `ui/skeleton` filled bg/selected (lake tint); design shapes are bg/muted and bg/emphasis. Kit row 52, pad 0 14, gap 12, r12 match; second line 208 vs 200 | Skeleton → bg/muted; kit reported | `.lakespace-audit/shots/components/Skeleton-row.png` |
| Activity item | Components | none shared | n/a | No shared component | — | — |
| Logo mark | Components | `assets/logo.tsx` | match | 24, r7, ink, waves #FFFFFF / #5B9BFF | — | `.lakespace-audit/shots/components/Logo-mark.png` |
| Logo | Components | sidebar (shell) | match | Mark + Title/Section wordmark, gap 8 (Shell area measures placement) | — | `.lakespace-audit/shots/components/Logo.png` |
| Patterns | Patterns | harness: metric row, section header, list rows, data table | partial | Metric cards 113 vs 108 (above). List row 1176×52, pad 0 10 0 12, gap 14, r12, rows 6 apart, identity 280, context 220, end 150 match; stats column 30 vs 36 high (kit `InlineStat`). Table: header 30, rows 34, footer 36. Footer read "1–3 of 41" vs "Showing 1–3 of 41"; pager icons text/primary vs text/secondary. "Page 1 of 14" stays: RULES.md 7 asks for it. Inspector sample not rebuilt (feature-owned) | Footer label and pager icon colour fixed | `.lakespace-audit/shots/components/Patterns-light.png`, `.lakespace-audit/shots/components/Patterns-dark.png` |

## Shared component findings

For other areas or the owner. The Components area did not edit these.

- `features/monitoring/components/lake-kit.tsx` `IconTile` size 24: radius 8, icon 13 px. Design: radius 6, icon 14 px.
- `features/intelligence/lake-kit.tsx` `IconTile` size 24: radius 7. Design: radius 6.
- `features/monitoring/components/lake-kit.tsx` `AppliedFilterChip`: 102.9 wide. Design: 99, a bare 12 px x after a 4 px gap (built wraps the icon in a 16 px button).
- `features/monitoring/components/lake-kit.tsx` `FilterChip` plus icon: text/secondary. Design: text/muted.
- `features/monitoring/components/lake-kit.tsx` `LakeEmpty` icon: text/muted. Design: text/secondary.
- `features/intelligence/lake-kit.tsx` `SkeletonListRows` second line: 208 wide. Design: 200.
- Kit `InlineStat` stack: 30 high. Design list-row stats: 36 (Value row 20).
- Duplication: Chip, Count, Icon tile, Segment, Filter chips, Inline stat, Callout, Empty state and Skeleton row are implemented 2–3 times (monitoring, intelligence and native-dataviz `lake-kit.tsx`). `features/dashboard/home-metrics.tsx` has its own MetricCard and Trend. No shared Trend, Chip, Count, Icon tile, Progress, Step dots, Breadcrumb or Activity item exists in `components/ui/`.
- Metric card: the design frame is 108 high, but its own measured children add up to 111 inside a 1 px border, so 113. The owner or the designer needs to decide: shrink a gap in the design, or accept 113.
- Logo mark in dark mode (`assets/logo.tsx`): `--ink` becomes #F4F4F5, while the top wave stays #FFFFFF, so it almost disappears. The frame has no dark twin. Shell area or the designer to decide.
- `ui/sonner.tsx` now shows the close button on every toast, as the Toast frame draws it.

## Files changed

- `frontend/src/components/ui/button.tsx`: Secondary and outline icons use text/secondary.
- `frontend/src/components/ui/badge.tsx`: border only on the outline variant.
- `frontend/src/components/ui/tabs.tsx`: pill track radius 7.
- `frontend/src/components/ui/tooltip.tsx`: arrow really hidden; label text/inverse.
- `frontend/src/components/ui/skeleton.tsx`: bg/muted.
- `frontend/src/components/ui/alert.tsx`: SPEC Callout (tones info, success, warning, destructive).
- `frontend/src/components/ui/sonner.tsx`: SPEC Toast.
- `frontend/src/components/data-table/column-header.tsx`, `faceted-filter.tsx`, `toolbar.tsx`, `view-options.tsx`, `pagination.tsx`: SPEC table header cell, filter chips, 26 px search input, 22 px controls, "Showing x–y of n", text/secondary pager icons.

## Commands and results

Run from `frontend/`:

- Playwright harness on the running dev server (127.0.0.1:5174), light and dark: measured every frame above, re-measured after each fix. The first toast fix left it 52 high (Sonner's 2 px content gap); the second fix brought it to 50. Harness page and scripts deleted afterwards.
- `pnpm exec tsc -b --noEmit`: pass. An earlier compile attempt failed on another agent's half-edited `features/native-dataviz/dashboard/insert-menu.tsx`; it passed once that file was complete.
- `pnpm exec eslint <changed ui and data-table files>`: 0 errors, 3 `react-refresh/only-export-components` warnings in `badge.tsx`, `button.tsx` and `simple-table-controls.tsx` (already there before this change).
- `pnpm exec vitest run --maxWorkers=2 <138 test files in every folder that imports a changed component>`: 136 files passed, 2 failed (1084 of 1088 tests passed).
  - `charts/qa-chart-browser.test.tsx` (NDV-CHART-013) failed with "Matcher did not succeed in time". Rerun alone with `--maxWorkers=1`, it passed 11/11. That is load.
  - `native-dataviz/dataset-create.test.tsx` failed. Every failure is a 15 s wait for the Monaco SQL editor and its "SQL database" control. It failed alone too, with `--maxWorkers=2` (5 failed) and `--maxWorkers=1` (6 failed), and a different set of tests failed each run. The machine load average was 35–39, and another agent has open edits in `native-dataviz/dashboard/`. None of the changed components renders that control. This is load-shaped, but it has not been shown to pass, so it stays open.
- `/docs`: no page names any changed label ("Showing x–y of n", the filter chip, the toast close), so no docs change.

## Round 13 check (2026-12-06)

- Patterns › list rows: the stats column was 30 high against the frame's 72×36
  stat cell (`kit.mjs` `listRow`). The shared kit's `InlineStat`
  (`features/monitoring/components/lake-kit.tsx`) is now `h-9 w-[72px]`, so this
  part is fixed. That is checked in source; the throwaway harness was deleted, so it
  was not re-shot.
- Metric card and the metric row in Patterns stay partial and blocked on the
  same design decision (frame 108 high, children add up to 113). Nothing else in
  Group 00 is open.
- Group 01: every screen frame is match per `impl-01-shell.md` (14 match, 9
  board captions or reference sheets). The "8 blocked" in the PAGES.md summary
  was stale and is corrected.

## Round 14 · Metric card decision (2026-12-06)

Coordinator decision: follow the page frames that already match (Home 01 and
01d, built with `ui/figure-card.tsx`). `ui/metric-card.tsx` now uses the same
geometry: padding 12 14 5 14, gap 8, a 16 px icon in the 22 px tile, a 28 px
value row, a separate 1 px divider and a 14 px caption. Measured in the browser
(temporary render module on the dev server, removed afterwards): 280×108 with
and without a trend chip. The component sheet (SPEC "Metric card": bottom
padding 10, 13 px icon) adds up to 113 inside its 108 frame; that is recorded
as a **design inconsistency** in the component sheet, not a build gap. Patterns'
metric row uses the same component, so it follows.

## Round 15 · Kit findings (2026-12-07)

The kit findings listed under "Shared component findings" are fixed in source
and checked in the browser by `features/monitoring/components/lake-kit.test.tsx`,
which measures each part against this sheet:

- `IconTile` size 24 in the monitoring and intelligence kits: 24×24, radius 6,
  14 px icon (was radius 8 with a 13 px icon, and radius 7). Sizes 28 and 32
  stay at radius 8 with a 16 px icon. Every page frame draws its 24 px tiles
  from this sheet's component, so the Access kind tiles, the agent trace tile
  and the AI provider tiles use the same geometry.
- `FilterChip`: the plus icon is text/muted, and the label stays text/secondary.
- `LakeEmpty`: the icon is text/secondary on the 36 px bg/muted tile, radius 10.
- `SkeletonListRows`: the lines are 140×10 at radius 5 and 200×8 at radius 4
  (were 144 and 208).
- `AppliedFilterChip` was already fixed: a bare 12 px x after a 4 px gap.

Icon tile is now `fixed`. The other n/a rows in this group still have no
shared component in `components/ui/`, and their feature owners measure them
on their own pages.

