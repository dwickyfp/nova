# Responsive · LakeSpace audit

Summary: 28 frames. match 0 · fixed 0 · partial 19 · not built 2 · n/a 7.

Before this round the app had no Compact, Medium or Expanded layout: below 768 px
the desktop shell was squeezed, with a hamburger and a 260 px sheet, and from
768 px the full 212 px sidebar showed at every width. This round built the
four-state shell (RULES §5b) in `components/layout/`, made Compact
pages full-bleed, and fixed the Database Explorer, Home figures and Astro on
phones. Every frame still differs from its drawing, so no frame is `match` or
`fixed`. The bespoke phone pages (Home app bar, Pinned, list rows for objects,
the SQL run bar, the approval sheet and the Menu page) are not built. Frames
were shot at their own sizes (390×844, 820×1180), in light and dark. No frame
scrolls sideways (`scrollWidth == innerWidth` on all 38 shots).

## Shell changes (all frames)

| State | Before | Now (measured) | Design |
| --- | --- | --- | --- |
| Compact < 640 | Top bar with hamburger, canvas with 8 px margin, bordered surface | Bottom tab bar Home, Data, Monitor, Astro, Menu: 56 px high at the bottom, every tab ≥ 44×44 (75×46), 56×28 pill with lake icon on `bg/selected` when current. Full-bleed white page. Top bar: last crumb only at 16/22 Medium, 44×44 Search, 44-high role pill. Menu and Astro moved to the tab bar | Tab bar 56 above the 34 home indicator; app bar with page title |
| Compact page | Page title 16/24, inset 20 | Header and Main inset 14, page h1 20/26 Medium | 20/26 Medium, inset 14 |
| Medium 640–1023 | Full 220 px sidebar (from 768); nothing at 640–767 | 76 px rail with labels (sidebar node 76 wide plus the 8 px margin), 44 px targets, icon on `bg/selected`; no Expand button | 76 px rail with labels |
| Expanded 1024–1279 | Full sidebar | Collapsed to the 44 px rail (S2); the person's own open/closed choice returns at ≥ 1280 | Rail (S2) |
| Wide ≥ 1280 | Full sidebar | Unchanged. The sidebar and top bar at 1440×900 are pixel-identical to `.lakespace-audit/shots/home-data-screens/01-light.png` (PIL difference bbox `None` for both regions) | Full sidebar |
| Touch rail | 32×28 | `pointer-coarse:` 44×44 | 44×44 |

## Frames

Images are under `.lakespace-audit/shots/responsive-lakespace/`.

| Frame | Section | Route / state | Status | Measured differences (built vs design) | Fix | Images |
| --- | --- | --- | --- | --- | --- | --- |
| Row · Home: the same page at four widths | Responsive | — | n/a | Row label | — | — |
| P1 Phone · Home | Home | `/` 390×844 | partial | Tab bar, 14 px inset, 20/26 title and 2-column figure tiles now match (tiles 182 wide, gap 8). Remaining: the top bar shows the crumb, Search and role pill instead of a "Home" title with Search and bell; the subtitle is the desktop sentence instead of "Good morning, Dwicky · ANALYST"; tiles show the four query figures with icon tiles and trend chips (design: Queries today, Rows scanned, Failed tasks, AI tokens, no icons); no Pinned card (Quick actions instead); chart axis labels collide at 16:00/20:00 | Tab bar, full-bleed page, Header/Main inset, title, `home-metrics` grid | `P1-comp-light.png`, `P1-comp-dark.png` |
| P1b Phone · Home, scrolled | Home | `/` scrolled 700 | partial | No collapsing centred app bar title; Recent work is a table in a scroller (design: list rows with All/Queries/Notebooks/Dashboards tabs); no Activity card | As P1 | `P1b-comp-light.png`, `P1b-comp-dark.png` |
| Row · Data on the go | Responsive | — | n/a | Row label | — | — |
| P2 Phone · Database Explorer | Data | `/database-explorer` → sales_db | partial | Was a squeezed two-pane page (264 px tree beside the detail). Now the tree is a full-width page with 44 px rows, and choosing an object pushes it with a 44 px "Catalogs" back control. Remaining: the database page shows kind tiles and a Tables table (design: search field, breadcrumb chips, 52 px list rows per table and "Other objects" rows); no ⋯ in the app bar | Pushed tree/object panes, 44 px tree rows | `P2-comp-light.png`, `P2-comp-dark.png` |
| P3 Phone · Table, Columns | Data | → orders → Columns | partial | Header, chips and Query button exist but at desktop size (Query 61×22 vs a 44 high full-half button; no Ask Astro button). Tabs are 32 high (design 44) and read Columns/Data preview/Details/DDL (design Insights/Columns/Data preview/Lineage). Columns are a table in a contained scroller (design: list rows with type glyph, Key/Masked badges) | Pushed page | `P3-comp-light.png`, `P3-comp-dark.png` |
| P4 Phone · Table, Data preview | Data | → orders → Data preview | partial | Plain table in a scroller; no Table/Cards toggle, no sticky first column, no "Swipe for 7 more columns" hint, no masking callout; numbers unformatted | none | `P4-comp-light.png`, `P4-comp-dark.png` |
| P5 Phone · SQL file, read and run | Data | `/workspaces` 390×844 | fixed (round 14 below) | Desktop editor squeezed: tab strip (22 px tabs, 16 px close buttons), toolbar with a 22 px Run, results and history panes. Design: app bar with file name and edit, read-only code, Table/Cards results and a pinned bar with 44 px Run (primary first) and Run all. 31 of 38 controls are under 44 px | none (out of budget) | `P5-comp-light.png`, `P5-comp-dark.png` |
| P6 Phone · Long-press a selection | Data | `/workspaces`, hold a line | fixed (round 14 below) | No long-press menu (Ask Astro, Run selection, Copy, Comment out, Format selection) in the editor | none | `P6-comp-light.png`, `P6-comp-dark.png` (base page) |
| P7 Phone · Run all, results | Data | `/workspaces` → Run all | fixed (round 14 below) | Results grid in a scroller works; no per-statement summary (4 succeeded · 1 failed), statement chips, Results n of 5 pager or pinned "Run all again" bar | none | `P7-comp-light.png`, `P7-comp-dark.png` |
| T2 Tablet · Database Explorer | Data | `/database-explorer` → orders, 820×1180 | partial | Rail now 76 with labels (was 220 sidebar). Two-pane explorer matches the layout; tree 264 vs about 260. Table page differs as in 04/04a (tabs, Insights cards) | Rail | `T2-comp-light.png`, `T2-comp-dark.png` |
| Row · SQL on phone and tablet | Responsive | — | n/a | Row label | — | — |
| T3 Tablet · SQL editor with the file drawer | Workspaces | `/workspaces` 820×1180 | partial | Rail fixed. The file panel and Database explorer stay inline (about 245 px), so the editor is 474 wide; design: editor full width with the file panel as a drawer over it (scrim, 320 wide) | Rail | `T3-comp-light.png`, `T3-comp-dark.png` |
| Row · Astro | Responsive | — | n/a | Row label | — | — |
| P8 Phone · Astro, thinking and tools | Astro | Astro tab | partial | Was a sheet inset 8 px (374×828, radius 24). Now full screen 390×844, as designed. The welcome state was captured; the thinking and tool cards need a live stream and were not compared | Astro sheet full screen on Compact | `P8-comp-light.png`, `P8-comp-dark.png` |
| P8b Phone · Astro, answer | Astro | — | partial | Same full-screen panel; answer state not captured (needs a live stream) | As P8 | `P8b-comp-light.png` (welcome state) |
| P9 Phone · Astro, approval sheet | Astro | — | not built | No "Allow Astro to read …" bottom sheet with Allow once / Allow for this chat / Deny | none | `P9-comp-light.png` (welcome state) |
| T4 Tablet · Astro panel over the editor | Astro | `/workspaces` → Ask Astro, 820×1180 | partial | Below 1024 Astro is a 360 px sheet over the page, as designed; it floats with the sheet's 8 px inset and radius 24 (design flush, radius 0 on the left edge). Editor content as T3 | Rail | `T4-comp-light.png`, `T4-comp-dark.png` |
| Row · Monitor and govern | Responsive | — | n/a | Row label | — | — |
| P10 Phone · Production Health | Monitor | `/monitoring/health` | partial | Tab bar Monitor current, title 20/26. No Health/Queries/AI usage/Data loads tab strip; no degraded callout or 2×2 figure tiles; alert rules not mocked (error cards shown) | Shell | `P10-comp-light.png`, `P10-comp-dark.png` |
| P10b Phone · AI usage | Monitor | `/monitoring/ai` | partial | Filters stack full width (Period 362×28, others 177×28; fields are 28 high, not 44). No tab strip, figure tiles or By model bars; usage endpoint not mocked | Shell | `P10b-comp-light.png`, `P10b-comp-dark.png` |
| P11 Phone · Agent trace, Steps | Monitor | Agent trace (from source) | partial | The trace already switched panes below 1024 with a 26 px segmented control. Now on Compact it is full width, 44 high, with 40 px segments. Labels are Conversation / Thread details / Detail (design Chat / Steps / Detail). Not captured: the trace needs recorded thread data | `thread-trace-view` segmented control | — |
| P11b Phone · Agent trace, step detail | Monitor | Agent trace → Detail (from source) | partial | As P11; the step detail sections were not compared | As P11 | — |
| P12 Phone · Menu | Shell | Menu tab | partial | Menu opens the 260 px navigation sheet from the left (design: a full-screen Menu page with the account card, role pill, Develop rows and "More sections" groups, tab bar visible with Menu current) | Tab bar Menu | `P12-comp-light.png`, `P12-comp-dark.png` |
| P12b Phone · Switch role sheet | Shell | role pill | partial | The role menu is a 218 px popover anchored at (160, 50) (design: bottom sheet with search, role descriptions, "18 more roles" and the switching note) | 44 px role pill | `P12b-comp-light.png`, `P12b-comp-dark.png` |
| T1 Tablet · Home | Home | `/` 820×1180 | partial | Rail now 76 with labels and the icon pill, as designed; rail items are sections (Develop, AI, Semantics, Machine le…, Governance, Monitor, Admin) vs Workspaces, Explorer, Agents, Semantics, Monitor, Govern, Admin. Top bar keeps crumb/search/role/Astro (design: two-line title, search and Astro icons). Figures 2 columns vs 4; no Customize, Pinned, Activity, Tasks today or Freshness cards | Rail | `T1-comp-light.png`, `T1-comp-dark.png` |
| Row · Responsive rules | Responsive | — | n/a | Row label | — | — |
| R0 Responsive rules | Responsive | — | n/a | Rules board. Checked against the shell: Compact tab bar, Medium rail, Expanded rail, Wide sidebar and the Compact type for titles are built. Not built: Compact bottom sheets for menus, full-height sheets for dialogs, Medium 44 px popover rows, Expanded Astro side panel (below 1024 it is a sheet; 1024–1279 is still the sheet, the design says side panel) | — | — |

## Shared component findings

- `components/ui/sidebar.tsx`: the desktop sidebar shows only from `md` (768) (`hidden md:block`, `md:flex`). RULES §5b starts the rail at 640. Worked around in `authenticated-layout.tsx` with `sm:[&>[data-slot=sidebar]]:block sm:[&_[data-slot=sidebar-container]]:flex`; the owner should change `md:` to `sm:` and drop the override.
- `hooks/use-mobile.tsx`: breakpoint changed 768 → 640 (Compact) and a `useMediaQuery` export added. This also moves `isMobile` for `features/studio/dataviz/dataviz-workspace.tsx` and `features/workspaces/table-item-with-popover.tsx` to < 640, in line with RULES §5b. Studio dataviz and workspaces suites pass.
- `components/ui/dialog.tsx`: on Compact a dialog is centred with 16 px margins and radius 24, and footer buttons are 26 high; RULES §5b wants a full-width sheet with full-width 44 px buttons, primary first (the footer's `flex-col-reverse` already puts the primary first).
- `components/ui/dropdown-menu.tsx` / popover: menus stay anchored popovers on Compact (design: bottom sheet; P12b).
- `components/ui/button.tsx`, `tabs.tsx`, `input.tsx`: 26/22/28 px heights at every width; no `pointer-coarse:` 44 px targets (P3 tabs 32, Query 22, AI usage selects 28).
- `components/ui/sheet.tsx`: the right sheet is inset 8 px with radius 24 at every width; Astro overrides it on Compact; T4 wants it flush.
- `styles/theme.css`: no Compact type utilities (body 14/20, caption 12/16, section 16/22, page title 20/26). The tab bar and titles use `text-xs leading-4`, `text-base leading-[22px]` and `text-xl leading-[26px]`.

## Files changed

- `frontend/src/components/layout/bottom-tab-bar.tsx` (new), `authenticated-layout.tsx`, `app-sidebar.tsx`, `top-bar.tsx`, `header.tsx`, `main.tsx`, `app-shell.test.tsx`
- `frontend/src/hooks/use-mobile.tsx`
- `frontend/src/features/dashboard/home-metrics.tsx`
- `frontend/src/features/database-explorer/index.tsx`, `tree-node-row.tsx`
- `frontend/src/features/assistant/assistant-panel.tsx`
- `frontend/src/features/agents/agent-detail/thread-trace-view.tsx`

Every change is behind `max-sm:`, `sm:`/Medium/Expanded media queries or `pointer-coarse:`; Wide geometry is unchanged (1440 shell pixel-identical, see above).

## Commands

- Harness: `frontend/.shot-responsive-lakespace.mjs` (combined mocks from the earlier harnesses plus Home stats and Explorer endpoints; deleted after the run). Health alerts/readiness, AI usage and agent traces were not mocked.
- First Home shot crashed (`formatCount` on a missing `/query/history/stats`); fixed by mocking the endpoint. A first P3 attempt timed out clicking a hidden "Tables" tree row; the next attempt opened orders from the database page.
- `pnpm exec tsc -b --noEmit`: pass (twice, after each round).
- `pnpm exec eslint` on all 13 changed files: pass.
- `pnpm exec vitest run --maxWorkers=2 src/components/layout src/features/dashboard src/features/database-explorer src/features/assistant`: 35 files, 299 tests passed (includes three new shell tests: Compact tab bar 56 px with 44 px targets, Medium 76 px labelled rail, Expanded 44 px rail restoring to 212 on Wide).
- `vitest run src/features/studio/dataviz src/features/workspaces`: 21 files, 144 passed (breakpoint change check).
- `vitest run src/features/agents/agent-detail`: 9 files, 62 passed.

## Round 14 · P5, P6, P7 (2026-12-06)

Shots: `.lakespace-audit/shots/05-workspaces-sql/r9/P{5,6,7}-{light,dark}-comp.png` (frame | app, app area 388×764 without the device bars) and `-heat.png`. Harness: `frontend/.shot-05phone.mjs` (copied to `.lakespace-audit/shots/05-workspaces-sql/r9/harness/`).

| Frame | Diff light / dark | Status | Notes |
| --- | --- | --- | --- |
| P5 Phone · SQL file, read and run | 7.62 / 7.56 % | fixed | New `workspaces/phone-sql-file.tsx`, shown on a phone for a SQL file: app bar (back, file, "folder · role · database", Edit), code with a 32 px number gutter that wraps at 20 px per line, **Results** with "rows · ms · when", **Table**/**Cards** (140 px segmented), the card with **Row 1 of 6** and its arrows, and **Run**, **Run all** and **More** pinned at the bottom. Edit, Back or **Edit SQL** shows the full editor for that file. Remaining: "just now" against "2 min ago" (when the harness ran), and the frame breaks line 8 by hand with an indent where the app soft-wraps. |
| P6 Phone · Long-press a selection | 5.60 / 5.96 % | fixed | Touch and hold a line (450 ms) selects it, and dragging extends the selection. Right-click does the same. The menu (262 px, 52 px Ask Astro row, 44 px rows) uses the page's own editor actions: **Ask Astro** attaches the lines to Astro (checked: the chip reads "lines 2–6"), **Run selection** runs only those lines, **Copy** copies them, and **Comment out** and **Format selection** use the editor's comment and format actions, disabled for a file you can only view. The gesture note sits under the menu. Remaining: the frame draws the end handle at a fixed point, while the app puts it at the end of the last selected line. |
| P7 Phone · Run all, results | 5.96 / 5.92 % | fixed | Already built (`phone-run-all.tsx`), now opened from P5's **Run all**. Fixed: with three counts (succeeded, failed, not run), the summary wrapped word by word at 390 px. It now keeps each count on one line and moves the row total under them (`P7stop-built-dark.png`). |

Checks: `phone-sql-file.test.tsx` (4 tests: reading, cards and table, run bar, right-click and hold-and-drag selection, read-only), workspaces suite 33 files and 191 tests passed, docs tests 15 passed, ESLint 0 errors (4 warnings in `index.tsx` lines this change did not touch), and tsc shows no errors in the changed files. Docs: `sql/01-sql-workspace.md` has a new phone paragraph, viewed at `/docs/sql/sql-workspace`.
