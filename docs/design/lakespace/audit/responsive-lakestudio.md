# LakeSpace precision audit: Responsive · LakeStudio

Area: `responsive-lakestudio`. Frames: INDEX.md section "Responsive · LakeStudio" (30: 25 screens and 5 row captions).
Built page: Vite dev server at `http://127.0.0.1:5174`, API mocked by `frontend/.shot-responsive-lakestudio.mjs`
(the chat and dashboard harnesses merged, with the News mocks from `studio-chat-news`, the presence reply fixed to
`{ others, more }` and three dashboard filters added). Each frame was shot at its own size (phone 390×844, tablet
820×1180), light and dark. Geometry comes from `source/mob_studio.mjs` and `source/mkit.mjs`.

**Summary (30 frames): match 0 · fixed 0 · partial 13 · not built 12 · n/a 5.**

Fixes made in this round (all behind breakpoint prefixes or Medium/Compact media queries; Wide is unchanged):

1. **Shell states (RULES §5b).** Studio now uses Compact < 640 (was the shared 768 `useIsMobile`) and opens on the
   rail under 1280 (Expanded and Medium). Expanding the rail there is not remembered, so the Wide cookie is untouched.
   On Medium (< 1024) the collapsed rail is the designed 76 px navigation rail: 72×56 items, a 52×30 pill (radius 15,
   `bg/surface` and border when active) over a Caption label (Caption/Medium when active), logo 44, flush with the
   left edge so the surface starts at x 76. Measured at 820: rail 0–76, items 72×56 at a 60 px step from y 76,
   pills 52×30, labels 11/14 400 and 500 active, surface x 76 y 52. All match `mkit.tablet`.
   Expanded (1024–1279) keeps the 44 px S2 rail (items 32×28).
2. **M15 tablet dashboard reflow (known gap).** Before: the 1200 px page was scaled to fit (×0.44 at 820, KPI
   cards 160×58 with values cut to "Net reven…", charts unreadable). After: in view mode on Medium screens the page is
   read in four columns: quarter-page items (KPIs) take one column, items up to three quarters take two, wider items
   the full row, in the page's phone order. Measured at 820: KPI cards 167×132 in one row, visuals 341×276 two per
   row, 8 px gaps. Editing on Medium keeps the scaled page (authoring needs the real geometry). The change is
   `reflowSpan` in `frame.ts` and a `columns` layout in `canvas.tsx`; the drag gate is untouched (edit mode and the
   1232 px perf harness never take this path).
3. **Compact dashboards.** A Compact screen (< 640) now always reads the page as one column. Before, a 521–639 px
   viewport showed the scaled desktop page (KPI cards 146×67 at 639). The stacked layouts use the designed 8 px gap
   (was 12; `mob_studio` `g: 8`).
4. **Dashboards home toolbar** no longer shrinks under its wrapped chips: at 820 the "Owner" chip was overlapped by
   the "All dashboards" heading (toolbar clipped to 26 px). Now the toolbar is 48 high and the heading starts at y 188.
5. **Phone composer touch targets.** Add file, Deep research and Send are 44×44 on Compact (Send is round, as
   designed); they were 28×28.

Wide check: 1440×900 shots of chat, collapsed chat, News, Dashboards home and an open dashboard were taken before and
after with the same harness. Chat, collapsed, News and Dashboards home differ by 0 pixels above a 16-level threshold
(only caret anti-aliasing). The open dashboard keeps the same frame geometry; the only change in its shot is the
filter bar from the filters added to the mock after the "before" shot (`cmp-dashview-1440.png`).

Horizontal overflow was measured on every captured frame (any visible element past the viewport that no clipping
ancestor contains, plus `scrollWidth`): **0 in every frame.**

Touch targets: the count of visible controls under 44×44 is in each row ("< 44: n"). The element box is measured;
no control here has an enlarged hit area.

## Frames

| Frame | Section | Route / state | Status | Measured differences (built vs design) | Fix | Images |
| --- | --- | --- | --- | --- | --- | --- |
| Row · Chat | Chat | board caption | n/a | Caption row, no page. | — | — |
| M1 Phone · Chat · Welcome | Chat | 390, drawer → New chat | partial | No bottom tab bar (design 90: 56 tabs + 34 indicator); navigation is a drawer from a 44 hamburger. Top bar 44 with Agent/Dataviz switch and role pill (design app bar 52: "New chat" / role caption, History and New icons 44). Greeting is centred 20/28 Medium at y 90 (design left, Display 24 at y 125). Composer sits under the greeting (design pinned above the tab bar), 358×124 (design 358 wide, radius 20, one 44 text row, so about 96 high); placeholder "Ask a question about your data" (design "Ask Astro about your data"); no model button. Suggested questions are 64 px cards with one icon (design 60 px rows with a 32 tile, a source caption and a chevron). Adds "Continue where you left off". < 44: 5 (Agent 47×22, Dataviz 54×22, role 91×26, agent picker 133×26). | Composer controls 44 | `.lakespace-audit/shots/responsive-lakestudio/M1-compare-light.png`, `M1-compare-dark.png` |
| M2 Phone · Chat · Answer | Chat | 390, `?agent=revenue&thread=t1` | partial | No back button, title/subtitle app bar or share; the 44 top bar keeps the tab switch. User bubble matches (max 85%, radius 14 vs design 18, text 14 vs design 15/21). Run summary is the ProcessRail card, not "Thought for 12 s" plus "Ran 2 queries". No KPI cards in the answer (content). No jump-to-end button. Composer pinned with 44 Send. < 44: 11. | Composer controls 44 | `M2-compare-light.png`, `M2-compare-dark.png` |
| M3 Phone · Chat · Attach sheet | Chat | Add file | not built | Add file opens the system file picker directly; there is no "Add to this chat" sheet (device, photo, My files, stage). | — | — |
| M4 Phone · Chat · @ mention sheet | Chat | type `@` | not built | No `@` mention menu at any size (see `studio-chat-news.md` L2). | — | — |
| M5 Phone · Chat · Chats | Chat | 390, open the drawer | partial | Chats are the 224 px sidebar drawer over a scrim, not a full Chats page with search and Today / This week / Earlier groups. Rows are 26 px nav items (design 56 touch rows with a 32 tile, title and agent · time). < 44: 35 (nav 216×26, row actions 20×20, Collapse 22×22). | — | `M5-compare-light.png`, `M5-compare-dark.png` |
| M6 Tablet · Chat beside an artifact | Chat | 820, thread t1 | partial | Rail fixed (see fix 1): 76 wide, labelled items, surface at x 76 y 52. Remaining: no artifact panel beside the chat (artifacts are not built); rail lacks Artifacts and My files and adds LakeSpace; top bar has the Agent/Dataviz switch and role pill, no Share or Search; chat column is the full surface (design 340 + panel). < 44: 16. | Rail, shell inset | `M6-compare-light.png`, `M6-compare-dark.png` |
| Row · News | News | board caption | n/a | — | — | — |
| M7 Phone · News · Front page | News | 390, `?view=news` | partial | No tab bar or "Edition 214" app bar with bell; masthead is "News" 36/40 (design paper name 26, centred, with byline). No live ticker, no "In brief" list. Lead story text 14/20 matches the compact body. Lead figure and chart are present (design shows only the chart). < 44: 9 (Previous day, Monitor alerts, refresh). | — | `M7-compare-light.png`, `M7-compare-dark.png` |
| M8 Phone · News · Reading a story | News | 390, `?story=s1` | partial | Opens as a drawer with Previous/Next and close, not a pushed page with Back, bookmark and share. No "What happened / What to check" headings layout, no pinned "Ask about this story" 44 button. < 44: 14. | — | `M8-compare-light.png`, `M8-compare-dark.png` |
| M9 Tablet · News · Front page | News | 820, `?view=news` | partial | Rail matches after fix 1. Remaining: no KPI strip (business-conditions cards), no "In brief" right column (stories are one full-width column), masthead "News" 36 centred instead of the top-bar title. < 44: 13. | Rail | `M9-compare-light.png`, `M9-compare-dark.png` |
| Row · Dashboards | Dashboards | board caption | n/a | — | — | — |
| M10 Phone · Dashboards · List with Favorites | Dashboards | 390, `?view=dashboards` | partial | List rows with a thumbnail tile match the idea (row height 73 vs design 72). Differences: page header with description and a "New dashboard" button (design app bar with search and + icons); search field and Space/Owner chips shown (design only the All/Shared/Drafts segment, 44 high, built 32); no Favorites section or star. < 44: 10. | — | `M10-compare-light.png`, `M10-compare-dark.png` |
| M11 Phone · Dashboards · Phone layout | Dashboards | 390, open Retail performance | partial | One-column phone projection is built. Gap now 8 (was 12). Differences: header is the editor header with seven 22 px icon buttons and Edit/Publish (design back, title/subtitle, share and ⋯ at 44); Canvas/Data switch shown; page tabs are 26 high at the bottom (design 44 at the top); filters are 22 px dropdown chips (design 36 chips, first "Filters (3)"); KPI cards are one per row, 346×132 (design two per row, about 171×84). The page is drawn with the light report palette in dark mode (report colours, §5a). < 44: 24. | Stack gap 8 | `M11-compare-light.png`, `M11-compare-dark.png` |
| M12 Phone · Dashboards · Shapes in the phone layout | Dashboards | — | not built | The phone projection drops every shape and connector; there is no per-shape phone placement (turned arrow, hidden callout). | — | — |
| M13 Phone · Dashboards · Filters sheet | Dashboards | 390, filter bar | partial | Filters show as a row of 22 px dropdown chips that each open a popover. No "Filters (n)" bottom sheet with 56 rows, a "Same filters on every page" switch or Reset / Show results. | — | `M11-compare-light.png` |
| M14 Phone · Dashboards · Drill to detail | Dashboards | tap a bar (not captured) | partial | Drill exists (`charts/drill.ts`) but opens as on desktop; there is no bottom sheet with a breadcrumb, a day chart and a row table, nor Export CSV / Ask Astro 44 buttons. Not measured in the browser. | — | — |
| M15 Tablet · Dashboards · Two-column reflow | Dashboards | 820, open Retail performance | partial | Before: page scaled ×0.44, KPI values clipped. After: four-column reflow, KPI 167×132 in one row, visuals 341×276 two per row, gap 8. Remaining: KPI width 167 vs design 170 and height 132 vs design about 84 (`mobileHeight` keeps a 120 floor); editor header, Canvas/Data and filter chips instead of Filters / star / Share in the top bar; page tabs at the bottom; no report header banner (content). 1024 (Expanded) still scales the page (×0.77, KPI 221×101), which the design does not draw. | Reflow (fix 2), rail | `M15-compare-light.png`, `M15-compare-dark.png`, `M15x-built-light.png` |
| M16 Tablet · Dashboards · Phone layout editor | Dashboards | 820, Edit | not built | No Web/Phone switch or phone layout editor (visual list with on/off, phone preview, drag to order). Editing below 520 px shows "Widen the window to move or resize items." | — | `M16-compare-light.png` |
| Row · Artifacts and files | Artifacts | board caption | n/a | — | — | — |
| M17 Phone · Artifacts · Gallery | Artifacts | — | not built | No artifact gallery (see `studio-artifacts-dash.md` AR1). | — | — |
| M18 Phone · Artifacts · Sheet viewer | Artifacts | — | not built | No sheet artifact. | — | — |
| M19 Phone · Artifacts · Mark an area (touch and hold) | Artifacts | — | not built | No region marking. | — | — |
| M20 Phone · Artifacts · Ask Astro about this area | Artifacts | — | not built | — | — | — |
| M21 Phone · Artifacts · Share sheet | Artifacts | — | not built | No artifact sharing (dashboards follow roles). | — | — |
| M22 Phone · My files | Files | — | not built | No My files page in Studio. | — | — |
| M23 Phone · My files · File page | Files | — | not built | — | — | — |
| Row · More | More | board caption | n/a | — | — | — |
| M24 Phone · More | More | 390, drawer → account | not built | There is no More page. The nearest built state is the drawer's account menu (Role, Appearance, Memory, Sign out) as a 28 px popover; no Artifacts, Capabilities rows with captions, no Back to LakeSpace row in it. | — | `M24-compare-light.png`, `M24-compare-dark.png` |
| M25 Phone · More · Switch role | More | 390, role pill | partial | Role switching exists as a popover from the 26 px top-bar pill with search and four 28 px rows. Design: bottom sheet, "Switch role" title with close, 44 search field, 56 rows with shield tile and a description, and a note on open chats. < 44: 19. | — | `M25-compare-light.png`, `M25-compare-dark.png` |

## Shared component findings

- Studio tab switch and role pill (`studio-tabs.tsx`, `studio-top-bar.tsx`, in this area, not changed): 22 and
  26 px tall on Compact; RULES §5b needs 44 targets. The phone design has no Agent/Dataviz switch in
  the app bar at all. Not changed because the top bar is 44 high and the switch layout is a product decision.
- `components/ui/dropdown-menu` and `popover`: menus stay popovers on Compact (role switch, account, filter chips);
  RULES §5b and §9a want bottom sheets with 44–56 rows on phones. A shared Compact sheet variant is needed.
- `components/ui/sheet` (side drawer) is used for the News story on phones; the design pushes a full page.
- `hooks/use-mobile.ts` breakpoint is 768; RULES §5b Compact is < 640. Studio now uses its own 640 query; other
  surfaces using the hook still treat 640–767 as phone.
- Dashboard editor header (`native-dataviz/dashboard/editor.tsx`, in this area but not changed): seven 22 px icon
  buttons on phones; meeting 44 needs an overflow menu (design: share and ⋯ only), a larger change than this round.
- Missing structural pieces, recorded rather than built: bottom tab bar (Chat, News, Dashboards, Files, More), More
  page, My files, Artifacts, phone layout editor, Filters (n) sheet, drill sheet, attach sheet.

## Commands and results

- Harness: `node frontend/.shot-responsive-lakestudio.mjs <jobs.json>` (batch jobs, light and dark, with an overflow and
  touch-target measure script). First run of an open dashboard crashed into the error boundary
  ("Cannot read properties of undefined (reading 'reduce')" in `PresenceAvatars`) because the old harness answered
  presence with `{ viewers: [] }`; the mock now returns `{ others: [], more: 0 }`. Selectors for the drawer first
  matched the hidden rail button and timed out; fixed with `>> visible=true`.
- `pnpm exec tsc -b --noEmit`: pass (twice, after each round of edits).
- `pnpm exec eslint` on the 8 changed files: 0 errors, 1 existing warning (`dashboard-home.tsx:25`
  react-refresh/only-export-components, not from this change).
- `pnpm exec vitest run --project browser --maxWorkers=2 src/features/studio src/features/native-dataviz`: 94 files, 895 tests passed.
  An earlier run was stopped before it finished because the canvas code changed underneath it.
- Test changes: `frame.test.ts` adds a `reflowSpan` case. `qa-editor-a11y.test.tsx` NDV-A11Y-007 (768×1024) read the
  scaled frame before entering Edit; viewing on Medium now reflows, so the test asserts the four KPIs share one row in
  view mode, then reads the frame after Edit, keeping every original drawer assertion.
