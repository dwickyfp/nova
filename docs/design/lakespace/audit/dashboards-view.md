# LakeSpace audit: dashboard view (home, view chrome, drill, bookmarks, responsive)

Area: `view`. Frames D1, D1b, D2 (header, filter bar, page tabs, zoom), D16, D17 and the responsive dashboard frames M10–M16, checked against `dash.mjs` and `mob_studio.mjs`.

Setup:
- Built page: Vite at `http://127.0.0.1:5174`, `/studio?view=dashboards`, 1440×900 light and dark; 390×844 phone and 820×1180 tablet.
- API mocked by `frontend/.shot-view.mjs` (presence `{others: [], more: 0}`, `/viz/favorites/dashboards`, bookmarks and a toggle button). The harness was deleted at the end.
- Images: `.lakespace-audit/shots/view/<frame>-compare-<theme>.png` (design | built) and `<frame>-built-<theme>.png`.

This round took over from an earlier agent whose work (favourites store, bookmarks contract, bookmarks pane, toggle button, drill modal) is in the WIP commit `05efffeb`.

**Summary: 12 frames. match 0 · fixed 7 (D1, D1b, D2, D16, D17, M10, M11) · partial 3 (M13, M14, M15) · not built 2 (M12, M16). The remaining differences on the fixed frames are recorded owner decisions (D7, role sharing, RULES §4) or mock content.**

## Frames

| Frame | Status | Measured (built vs design) | Built or fixed this round | Remaining | Images |
| --- | --- | --- | --- | --- | --- |
| D1 Home with favorites | fixed | Favorites row cards 64 high, star 24, toolbar 26, segmented 26 | Re-measured after the shared Select/menu changes: no difference over 1 px. | Description reads "Share a dashboard with roles" (decision: no person sharing). Avatars show the owner only (no presence on the list). Thumbnails stay light in dark (D7). | `D1-compare-light.png`, `D1-compare-dark.png` |
| D1b Home, no favorites | fixed | Hint 44 high, dashed `border-input`, r 10 | Unchanged; re-measured. | as D1 | `D1b-compare-*.png` |
| D2 View, cross-filtered | fixed | Header 52, padding 14/12, gap 6, tile 28, star 24. Filter bar 38, padding 16. Page tabs row 34, tabs 26, zoom caption 11 px | **Top bar** now reads "Dashboards › Retail performance" (`studio/index.tsx`, `studio-artifacts.tsx`, `onCrumbsChange` on the editor). The view **Filters** funnel is hidden at desktop width, where the filter bar already shows (kept on tablet). Cross-filter chip and the "Click the value again or press Esc to clear" hint verified. | The **Selection and bookmarks** button stays in the view header (the only way a reader reaches bookmarks; D2 does not draw it). Selected mark is ink, design navy (`#0F2A44` is the mock dashboard's brand). KPI icon/sparkline/delta and the header band are mock content of the build group. The studio "Agent / Dataviz" switch in the top bar is shell-owned. | `D2-compare-*.png` |
| D16 Drill to detail | fixed | Modal 1040 wide at y 40 (was y 120), head 56, path 44, chart 210, header row 32, rows 30, footer 52 | `drill-detail.tsx`: the shared dialog's new `sm:top-[120px]` and `sm:max-h` pushed the modal down; it is pinned back to `top-10` / `100dvh-5rem` (and `top-4` when maximised). | The chart band shows the drill hint, not the "Rp 1.42B" total, because a total is only valid for summed measures; recorded. "Show 50 more" appears only when more rows exist. | `D16-compare-*.png` |
| D17 Bookmarks, selection, toggle | fixed | Pane 248; heads 40 (Body/Medium, 14/8); bookmark rows 40, gap 1; captures row 30; selection rows 26, child indent 26; note 40. Button pane 288 with pane head 48 and pane groups | `bookmarks-pane.tsx`: opens on its **Bookmarks** head (the extra "Selection and bookmarks" title row is gone; close stays on phone; Esc closes), no "Captures" word, groups start open, group names medium, a row selects its item while editing and is marked `bg-selected` with a lake icon. `button-panel.tsx`: `PaneTitle`/`PaneGroup` chrome, **Type** select, **Alt text** folded, note on `bg-subtle`. **Bug fixed:** the radius list offered 6 px, which the contract rejects (422); it now lists 0/4/8/12/16/Pill. `editor.tsx`: while editing the header drops **Download** and **Refresh data**; beside a right pane **Ask Astro** and **Share** keep only their icon; top bar adds "Edit". | Colour fields are token selects, not hex (RULES §4). State has only **Selected state** (the contract stores selected colours; hover/pressed come from the theme), not the four-state segmented. No grip on selection rows (order lives in Layers). The design keeps 100 % zoom and crops the page; the built page fits. | `D17-compare-*.png` |
| M10 Phone · list with favorites | fixed | App bar 52 with 44 px search and plus; segmented 40 (segments 36, r 10); labels Caption/Medium; rows 72, thumbnail 64×48, star 20 in 44; first row y 185 (design 184) | `dashboard-home.tsx`, `favorites.tsx`, `lake-kit.tsx`: phone header, search opens from the button, "Shared" short label, chips hidden, favourites as rows, starred rows listed once, caption "Sales · edited 4 min ago" / "Personal · draft". | Shell draws its own top bar and no bottom tab bar (shell group). Thumbnails stay light (D7). | `M10-compare-*.png` |
| M11 Phone · phone layout | fixed | KPI cards two per row, 84 high, gap 8; visuals full width | `frame.ts` `phoneSpan`, `canvas.tsx`: phone column is a two-column grid. `editor.tsx`: 44 px back button, Share plus a **…** menu (Ask Astro, Filters, Refresh data, Excel, Comments, Selection and bookmarks, favourite, Version history, Edit, Publish), page tabs as 44 px underlined tabs above the filters, no zoom, no Canvas/Data row while reading. | Filter chips are the desktop 22 px chips, not 36 px with "Filters (3)" (filters owner). Title stays Body/Medium. Dark: the design draws a dark report; D7 keeps it light. | `M11-compare-*.png` |
| M12 Shapes in the phone layout | not built | — | — | Needs per-shape phone placement (turned arrow, hidden callout) in `page.mobile`; contract work for the canvas group. | — |
| M13 Filters sheet | partial | Filters open from **…** › Filters as the docked 300 px pane | — | Design is a bottom sheet with touch rows, a sync switch and Reset / Show results. | `M13-compare-*.png` |
| M14 Drill to detail | partial | The drill modal fills the phone width | — | Design is a bottom sheet with tappable crumbs and Export CSV / Ask Astro. | — |
| M15 Tablet reflow | partial | 820: KPIs one row of four, visuals two per row (`data-layout=columns`) | Unchanged. | Header and page tabs are the desktop ones; the zoom control still shows on the reflowed page. | `M15-compare-*.png` |
| M16 Phone layout editor | not built | — | — | Needs a phone-layout editor (Web/Phone segmented, add/remove, drag order) writing `page.mobile`. | — |

## Other items from the task

- **D3 Theme** and **D12 From a stage / 293-icon library**: not built this round. A Theme needs a dashboard theme in the versioned contract; a stage image source needs an `@stage` browse API in the viz owner. Neither is faked.
- **AR3/AR4/AR5 chart highlight and axes**: not changed. The dashboard frames (D2, D16, M14) draw the selected mark dark and the rest light with axes, which is what the shared engine does; the artifact frames want the opposite. Changing `chart-options.ts` would break the dashboard frames, so it stays with the engine owner.

## Contract and backend changes

None this round. Favourites use the existing per-user preference store (`nova_meta.config_user_preferences`, key `dataviz.favorite_dashboards`, `backend/app/modules/viz/favorites.py`); bookmarks live in the dashboard document (`view-bookmarks.json` golden fixture). No migration is needed.

## Shared component findings

- `components/ui/dialog.tsx` now sets `sm:top-[120px]` and `sm:max-h-[calc(100dvh-136px)]`; a dialog that wants another top must override both at `sm:` (done for D16).
- `components/ui/select.tsx`: `justify-between` centres the value when the trigger leads with an icon or swatch; button-panel adds `justify-start` locally.
- `studio/index.tsx` (shell): one local addition, `dashboardCrumbs`. The phone shell top bar duplicates the page title on M10 and has no bottom tab bar.
- `features/native-dataviz/lake-kit.tsx`: `SegmentItem.short` (phone label), additive.

## Owner decisions relied on

- D7: dashboards stay light in dark mode (thumbnails, phone report).
- Dashboards follow roles; no person sharing (D1 description).
- RULES §4: tokens, never hex (D17 colour fields).
- No fake features (Theme, stage images, drill total).

## Docs

`dataviz/08-native-dashboards.md`: phone list, top bar crumbs, edit header, phone **…** menu and tabs, phone layout pairs, selection rows select items, closing the pane.

## Checks

- `pnpm exec eslint` on the 13 changed files: 0 errors, 7 existing fast-refresh warnings.
- `pnpm exec tsc -b --noEmit`: no errors in changed files. Errors remain in `database-explorer/explorer-detail.tsx`, `charts/calculated-field-dialog.tsx`, `dashboard/parameters-pane.tsx`, `workspaces/notebook/insert-point.ts` (other groups). Earlier errors in `bookmarks-pane.tsx` and `button-panel.tsx` were fixed.
- `vitest --maxWorkers=2` on frame, qa-editor, editor, qa-editor-a11y, drag-budget.perf, frame-budget and `studio/dataviz`: final run 87 passed, 8 failed (9 files, 2 failing). The drag gate passed.
  - First run: 9 failed / 80 passed. NDV-A11Y-006 asserted the old one-column phone; it now asserts the M11 pairing (no overlap, no overflow) and passes. NDV-GRID-008 was updated the same way.
  - The 8 remaining failures, which are not in code this change touches (A11Y-007 runs at 768 px, where none of the phone rules apply): NDV-A11Y-009 (unnamed inputs/switch in the item pane), NDV-A11Y-007, NDV-CHART-015, NDV-GRID-016, NDV-GRID-009 / INTER-011 / FILTER-021 (test expects dim opacity 0.3, `chart-options.ts` at HEAD uses 0.25), NDV-CACHE-005 (KPI text).
- The 60-item ≤ 8 ms drag gate (`drag-budget.perf.test.tsx`) was not loosened.

## Round 12 · Group 17 shell (2026-12-06)

Scope: the LakeStudio shell around Dashboards. The dashboard frames themselves
were built in `dashboards-build.md` rounds 5–7 (M12–M16, D5, D5b, D12, D15,
D18), `dashboards-canvas.md` and `dashboards-collab.md`; PAGES.md now carries
those statuses instead of the older "not built" rows.

Shots: `.lakespace-audit/shots/17-studio-dashboards/r12/<frame>-<light|dark>-comp.png`
and `-heat.png`. Harness `frontend/.shot-14-chat.mjs` with `DASH=1` (the
dashboard mocks of `.lakespace-audit/harness/shot-studio-dash.mjs`, moved to
`frontend/.shot-dash-mocks.mjs` with the current presence shape and favourites)
and `OPEN=1` to open Retail performance; copies under
`.lakespace-audit/shots/14-15-studio-chat-news/r12/harness/`.

| Frame | Status | Light / dark | What was done, what is left |
| --- | --- | --- | --- |
| M10 | fixed | 10.04 / 13.36 | **Fixed:** the Studio phone header no longer stacks above the dashboards' own app bar (`ownPhoneHeader` covers the dataviz tab). Left: the Astro row stays on the list (the only way to Astro there); list content is the mock's. |
| M11 | fixed | 21.99 / 76.96 | **Fixed:** no Studio header and no Astro row above an open dashboard (was header + 40 px row); **Ask Astro** stays in **More actions**. Left: mock content (no banner, no set filters, a draft); dark is the light dashboard (D7 owner decision). |
| M15 | partial | 12.39 / 53.71 | **Fixed:** the tablet top bar reads "Dashboards" over "Retail performance" (the editor's crumbs now reach Studio through `NativeDataviz` and `DatavizWorkspace`); the Astro row hides while a dashboard is open. Left: the frame folds the dashboard actions (Filter, Star, Share) into the top bar and draws no editor header, filter bar or bottom page tabs; that needs the editor to hand its view actions to the host bar. Dark: D7. |

Checks (no coverage, one suite at a time): `vitest run src/features/studio
src/features/native-dataviz/native-dataviz` 59 files: first run 1 failure
(`dataviz-panel.test.tsx` "slides over the dashboard on a phone": the phone list
lost its Astro button); fixed by hiding the row only while a dashboard is open;
`src/features/studio/dataviz` + `src/features/docs` 5 files, 30 tests passed.
tsc clean. Docs: `dataviz/05-dataviz-assistant.md` (where Ask Astro is on a phone
or tablet).

## Round 13 · Group 17 partials (2026-12-06)

| Frame | Status | Light / dark | What was done, what is left |
| --- | --- | --- | --- |
| M15 | fixed | 12.95 / 49.77 | **Built:** the Studio medium top bar has an action slot (`actionSlot`, id `lakestudio-top-actions`); in view mode the dashboard editor portals **Filters**, the favourite star, **Share** and **More actions** into it (44 px targets, 20 px icons) and drops its own header row; the filter bar shows only for cross-filters. **More actions** adds **Back to dashboards**. Edit mode restores the header. Left: mock content, the bottom page tabs (the frame's dashboard has one page), dark D7. |
| D2, D3 and every open dashboard | fixed (shell) | D3 18.60 / 33.13 | The 40 px "Astro" row above an open dashboard is gone at every width; **Ask Astro** is in the dashboard header (desktop) or **More actions**. The row stays on the dashboard list. D3's remaining difference is the recorded grouped Layers pane (D12e) and mock content. |
| D4, D14 | match | — | Already match in `dashboards-build.md` rounds 4–6; PAGES.md was stale. |
| D6, D7, D8, D10, D10b, D11 | partial (blocked) | — | Each remaining item is a recorded owner decision or needs a backend owner (see `dashboards-collab.md`): approval selector and card (agents do not ask before acting), proposed-change state, notifications and preview as role, an author-kind marker for "By Astro", roles-only sharing. |
| D9 | partial | — | Drill items appear only after a value is selected; dark tooltip card. |

Shots: `.lakespace-audit/shots/17-studio-dashboards/r12/{M15,D3,D10,D10b,D11}-*-comp.png`.
Checks: `vitest src/features/native-dataviz` 58 files, 504 passed; `src/features/studio/dataviz`,
`studio-top-bar.test.tsx` (new, 1) and `src/features/docs` passed; tsc clean.
Docs: `dataviz/05-dataviz-assistant.md`, `dataviz/08-native-dashboards.md`.

## Round 12 recheck (2026-12-06)

| Frame | Before | Now | Changed | Left |
| --- | --- | --- | --- | --- |
| M10 | 10.04 / 13.36 | 7.21 / 10.69 | The Astro row above the list is hidden on phones (`dataviz-workspace.tsx`), so the list starts under its own app bar | Mock names and colours; dark thumbnails D7 |
| M11 | 21.99 / 76.96 | 20.73 / 75.14 | `PhoneFilterChips` (`phone-filter-sheet.tsx`): 36 px chips, "Filters (N)" then each value, scrolling sideways; each opens the M13 sheet; a chart selection keeps a chip with its clear button | Mock content (no banner, a draft, no set values, so "Filters (0)"); dark D7 |
| M15 | 12.95 / 49.77 | 12.97 / 49.77 | None needed: the funnel appears once the dashboard has filters (FILT=1 mock) | Frame's iPad status bar, banner and mock content; page tabs from the 3-page mock; dark D7 |

Shots: `.lakespace-audit/shots/17-studio-dashboards/r12/M10-*-comp.png`, `.lakespace-audit/shots/17-studio-dashboards/r12/M11-*-comp.png`, `.lakespace-audit/shots/17-studio-dashboards/r12/M15-light-comp.png`.
