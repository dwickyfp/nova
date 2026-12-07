# LakeSpace audit: Operations, Admin and Shell states

Area: `ops-admin-shell-states`. Frames: "States · Operations, Admin & Shell" (25) and
"Screens · Sign in, Docs, Overlays, States" (6). Built pages were shot at 1440×900 in
light and dark against mocked `/api/**` data on the shared Vite server (port 5174).

**Summary (31 frames):** match 1 · fixed 5 · partial 17 · not built 7 · n/a 1.

The shell itself (expanded sidebar, top bar, breadcrumb, role switcher, search field,
Ask Astro, content surface) measures to the SPEC on every frame. Details are below the
table. Most `partial` rows are Operations/Admin open states whose base screen is built
with a different feature model from the design. Those differences are product
scope (backend fields or flows that do not exist), not spacing. The `access-ops-admin`
agent owns those base screens.

| Frame | Section | Route / state | Status | Measured differences (built vs design) | Fix | Images |
| --- | --- | --- | --- | --- | --- | --- |
| S1 Shell · Notifications | Shell | `/monitoring/ai`, bell popover | not built | No Notifications button (26×26, radius 7, bell 14) in the top bar, and no notifications popover (388 wide at 1044,50). The frontend has no notifications feed or API. The rest of the shell matches (see the shell measurements below). | none (needs a backend feed) | `.lakespace-audit/shots/ops-admin-shell-states/cmp-S1-light.png`, `cmp-S1-dark.png` |
| S2 Shell · Collapsed sidebar | Shell | `/monitoring/queries`, `sidebar_state=false`, hover Studio | fixed | Rail divider at y 152 (design 154), so every section icon sat 4 px high (Develop 159, design 163). Docs at 818 (design 826). Avatar button 32×32 at 856 (design 24×24 at 864). Tooltip x 51 (design 58). Now: Develop 163, AI 193 … Admin 343, Docs 826, avatar 864/24, tooltip 58,120. Rail 44 wide, items 32×28 radius 7, icons 15. | `app-sidebar.tsx` divider `my-1.5`, tooltip `sideOffset={7}`; `nav-user.tsx` rail avatar `size-6 rounded-full` | `cmp-S2-light.png`, `cmp-S2-dark.png` |
| S3 Shell · Section flyout | Shell | `/monitoring/queries`, collapsed, click Monitor | fixed | Flyout was 200 wide at x 52 and aligned to the icon top. Design: 212 wide at x 54, y = icon − 4 (309). Now 212 at 54,309. Items 28 high, radius 6, icons 14. | `app-sidebar.tsx` `sideOffset={8} alignOffset={-4} w-[212px]` | `cmp-S3-light.png`, `cmp-S3-dark.png` |
| S4 Shell · Sidebar for ANALYST | Shell | `/` as ANALYST | not built | The sidebar does not change by role. For ANALYST the design omits Governance and Admin. The built sidebar shows all seven sections for every role. Hiding sections needs a role-to-section rule that the product does not have yet. | none | `cmp-S4-light.png`, `cmp-S4-dark.png` |
| S5 Shell · Customize sidebar | Shell | account menu → Customize sidebar | not built | There is no "Customize sidebar" menu item, dialog or per-user preference store. | none | `cmp-S5-light.png`, `cmp-S5-dark.png` |
| 50a AI Monitoring · Date range | Operations | `/monitoring/ai`, Period select open | partial | The period control sits in the toolbar at the left (x 249, 142 wide). Design: in the page header beside Export (x 1185, trigger 140, menu 200). Menu 142 wide vs 200. Options are Today / Last 7 / 14 / 30 days. Design: Today, Last 24 hours, Last 7 days, Last 30 days, This month, Last month, Custom range…. The API takes `days` only. Item 28 high and menu radius 10 match. | none | `cmp-50a-light.png`, `cmp-50a-dark.png` |
| 50b AI Monitoring · Export | Operations | `/monitoring/ai`, Export dialog | not built | There is no Export button or "Export token use" dialog (480 wide). | none | `cmp-S1-light.png` (base page) |
| 51a Queries · History | Operations | `/monitoring/queries?tab=history` | partial | The tab, search and table are built. The design has Status, User, Role and Database chips, a Role column, an Export button and a "Rows per page 50 · Page 1 of 369" footer. The built page has Status, User and Database chips, no Role column, no Export, and a "Showing 1–10 of 18,402" footer. | none (base screen, other agent) | `cmp-51a-light.png`, `cmp-51a-dark.png` |
| 51b Queries · Cost | Operations | `/monitoring/queries?tab=cost` | partial | The tab is built. Its layout differs from the design's 4 stat tiles, "CPU time by day" bars, "By role" card and "Most expensive query shapes" table (top user, Autopilot link). Built: cost metrics and aggregation from `/monitoring/cost/*`. | none (base screen) | `cmp-51b-light.png`, `cmp-51b-dark.png` |
| 51c Queries · Autopilot | Operations | `/monitoring/queries?tab=autopilot` | partial | The tab is built and shows Autopilot overview data. The composition differs from the design's opportunity list (see image). Not measured in detail; the Autopilot area owns it. | none | `cmp-51c-light.png`, `cmp-51c-dark.png` |
| 51d Queries · Query detail | Operations | Running row → drawer | partial | Drawer geometry matches: 460 wide at 972,8, radius 14, header 50, body padding 16/18, footer 52 (padding 0 16 0 18). Missing compared with the design: the Overview / Profile / SQL tabs, the Role, Client and Warehouse rows, the "Progress · 3 of 5 stages" bars, and the copy icon in the header. | none (needs stage progress data) | `cmp-51d-light.png`, `cmp-51d-dark.png` |
| 51e Queries · Stop query | Operations | Running → Stop | partial | Fixed the position: the dialog was centred (y 317). It now opens top-placed at y 180 like the design. Width is 460. Still different: there is no "Note for priya (optional)" field, because the stop API takes no note. The audit line names the active role (mock ACCOUNTADMIN) as designed. | `monitoring/active-queries/index.tsx` `placement='top' top-[180px]` | `cmp-51e-light.png`, `cmp-51e-dark.png` |
| 52a Data Loads · Load detail | Operations | `/monitoring/loads`, open a load | partial | The drawer is 480 wide as designed, with the same header, body padding and footer. Missing: the Overview / Rejected rows / Log tabs, the "First rejected row" table and the "Retry load" primary footer action. Built: a property list and Copy label. | none (needs rejected-row data) | `cmp-52a-light.png`, `cmp-52a-dark.png` |
| 53a Cluster Monitor · Node detail | Operations | `/monitoring/cluster`, open a backend | partial | The drawer is 460 wide as designed. Missing: the Overview / Tablets / Log tabs, the disk warning callout, 4 stat tiles, the "Disk use · 7 days" chart and the "Largest tables on this node" table. Built: state badge plus the raw `SHOW BACKENDS` fields. | none | `cmp-53a-light.png`, `cmp-53a-dark.png` |
| 54a Production Health · Edit alert rule | Operations | `/monitoring/health`, edit a rule | not built | Alert rules are read-only (engine-reported). There is no "Edit alert rule" dialog (520 wide). | none | `cmp-54a-light.png`, `cmp-54a-dark.png` |
| 55a Migration · Review and run | Admin | `/migration`, step 3 | partial | The four-step rail (Source connection, Choose databases, Review and run, Job status) is built. Under mocks the flow stops at step 1, because reaching review needs live dry-run, plan and preflight answers. So step 3 was not reached and its layout was not measured. | none | `cmp-55a-light.png`, `cmp-55a-dark.png` |
| 55b Migration · Job status | Admin | `/migration`, step 4 | partial | The same limit applies. Seeding the last job id did not move the page to step 4 under mocks, so this state was not measured. The step rail matches. | none | `cmp-55b-light.png`, `cmp-55b-dark.png` |
| 60a AI Providers · Add provider | Admin | `/ai-providers` → Add provider | partial | The dialog is 540 wide at y 90, radius 14, as designed. The flow differs. The design has a 3-step stepper (Provider, Connection, Models), a provider card with Change, "Test connection" with a result line, and Back / Continue. Built: one form (Name, Type, API key, Endpoint, Default parameters) with Create provider. | none (base screen) | `cmp-60a-light.png`, `cmp-60a-dark.png` |
| 60b AI Providers · SQL AI functions | Admin | `/ai-providers`, SQL AI functions tab | partial | The tab is built as alias registration (function list, register action). The design shows an info callout and a function table with What it does, Model, Calls · 7 d and an Enabled switch. `/ai/aliases` was not mocked, so the built tab shows its empty state. | none | `cmp-60b-light.png`, `cmp-60b-dark.png` |
| 60c AI Providers · Model list | Admin | Default assistant model select open | partial | The built select lists "First available model" and then provider · model rows (28 high). The design has a "Search models" field, provider group labels, Default / Fast / Turned off / Embeddings only notes and disabled rows. | none | `cmp-60c-light.png`, `cmp-60c-dark.png` |
| 60d AI Providers · Provider key | Admin | provider row → drawer | not built | There is no provider drawer (440, tabs Settings / Models / Usage, "API key · Stored" card, Replace key). The row opens an actions menu (Edit provider, Add model, Delete provider). | none | `cmp-60d-light.png`, `cmp-60d-dark.png` |
| 61a Admin Settings · Session | Admin | `/settings`, Session tab | partial | The tabs, info callout, search, chip filter, table and pager are built. The design shows the Session / Global value columns with a "Session only" badge and a "Set for this session 2" chip. Built: a "Changed" badge and "Changed" chip, with a longer callout text. | none | `cmp-61a-light.png`, `cmp-61a-dark.png` |
| 61b Admin Settings · Edit variable | Admin | Global → query_timeout → Edit value | partial | Matches: 480 wide at y 150, radius 14, Value field with unit, My session / Everyone option cards, warning callout, footer. Different: the design's footer-left "Reset to default" is not in the dialog (reset is a row-menu action). | none | `cmp-61b-light.png`, `cmp-61b-dark.png` |
| 62a Profile · Change password | Admin | `/settings/profile`, Security → Change password | fixed | The dialog was 480 wide (design 460). It is now 460 at y 140. Also fixed in the shell: Profile marked **Admin Settings** as the current sidebar item and opened Admin. Now no item is current and Admin stays collapsed, as in the design. Remaining: the password rules list differs (the engine's rules). | `settings/index.tsx` `sm:max-w-[460px]`; `sidebar-data.ts` Profile not mapped to `/settings` | `cmp-62a-light.png`, `cmp-62a-dark.png` |
| 62b Profile · Sign out of other sessions | Admin | Security tab, session list | not built | There is no "Signed-in sessions" list and no "Sign out of 2 other sessions?" dialog. | none | `cmp-62b-light.png`, `cmp-62b-dark.png` |
| 00 Sign in | Sign in | `/sign-in` | match | Card 380×310 at 530,288, radius 16, padding 28/28/24/28, gap 16. Logo 24, title Title/Page, caption, fields 28 high radius 8, button 32, footnote at 598. All within 1 px. The extra show-password toggle is existing behaviour. | none | `cmp-00-light.png`, `cmp-00-dark.png` |
| 70 Docs · Article | Docs | `/docs/data/stages` | fixed | "Docs home" sat above the first section; the design places it under "Getting started". Section captions were 2 px high (58 vs 60) and the gap to the first item was 3 px short (77 vs 80). Now caption 60 and item 80, with 12 px above each caption and 6 below. Matches: nav 260, padding 14/12, items 28 radius 8, top bar 52, content surface at 260,52, article 680 at 36 px, TOC 220 with 36/16 padding. | `docs-layout.tsx` | `cmp-70-light.png`, `cmp-70-dark.png` |
| 80 Command menu | Overlays | ⌘K, type "orders" | partial | Geometry matches: 600 wide at 420,120, input row 52 (padding 16, search icon 16, esc Kbd 16 high radius 5), list padding 6, group rows 28 (padding 0 10), items 28 radius 6. Scope differs: built searches pages and theme only. The design has Tables, Files and Actions results (described items with key hints) and a footer hint "⌘↵ Open in new tab". | none (needs a search API) | `cmp-80-light.png`, `cmp-80-dark.png` |
| 81 Dialogs | Overlays | reference sheet | n/a | Overlay reference with no single page. The shared dialog measured on 51e, 61b and 62a matches the kit dialog: radius 14, header padding 16 12 14 20, body 4 20 18 20, footer 52 with padding 0 16 0 20. This frame's own drawing (s3.mjs) uses the older radius 16, header 64 and footer 56; RULES §6 (dialogs 14) wins. | none | `.lakespace-audit/shots/ops-admin-shell-states/cmp-51e-light.png` |
| 82 Account menu · Astro | Overlays | account card → Switch role | fixed | Menu was 238 wide (design 240). The header row was 44 (design 48, padding 8). The role submenu sat at x 245 overlapping the menu (design 258, 6 px from the menu edge). It was 218 wide (220), and its rows were 28 with a bg/selected active row (design 32, bg/muted). Now 240 / 48 / 258,658 / 220 / 32 / bg/muted. Remaining: there is no ⌘R shortcut for Switch role, and the menu has an extra "Information" item. The Astro panel half of the frame belongs to the assistant area. | `nav-user.tsx`, `role-menu.tsx` | `cmp-82-light.png`, `cmp-82-dark.png` |
| 83 States · Empty, loading, error | States | Ops error state (AI Monitoring, API down) | partial | The design's error state is a danger-tinted card: circle-x 16, Body/Medium title, Body text, then "Try again" and "Production Health" small buttons. The Ops pages show a centred empty-state block ("Could not load AI usage" + Retry). Production Health uses both patterns. Empty and loading were not compared on an Ops page. | none (shared `monitoring/components/lake-kit.tsx`, base-screen owner) | `cmp-83-light.png`, `cmp-83-dark.png` |

## Shell measurements (expanded, 1440×900, light)

| Part | Built | Design (kit.mjs / SPEC) |
| --- | --- | --- |
| Sidebar | x 8, 212×884, padding 10 4 4 4, gap 1 | 212, padding [10,4,4,4], gap 1 |
| Logo row / first nav item | logo 24 at 18,20; Home at y 56 | 28 row at y 18; Home 18+28+1+8+1 = 56 |
| Nav item | 204×26, padding 0 8, gap 8, radius 7, icon 14, Body; active bg/surface + shadow 0 1 2 #1B2A4514, Body/Medium, lake icon | same |
| Section heading | 204×22, padding 0 8, gap 4, Caption text/muted, chevron 11 text/disabled; Develop at 117, AI at 255 | same, 117 and 255 |
| Account card | 204×38 at 12,850, radius 9, 1 px border/shell, padding 0 8, gap 8 | same |
| Top bar | 228,8, 1204×44, padding 0 2 0 6, gap 6 | same |
| Breadcrumb | icon 13, chevron 11, gap 6, Body muted / Body/Medium primary, at x 234 | same |
| Search field | 220×26, radius 7, padding 0 5 0 8, gap 6 | same |
| Role switcher | 26 high, radius 7, padding 0 6 0 8, gap 5, dot 6, Caption text/secondary | same |
| Ask Astro | 26 high, radius 7, padding 0 8 0 6, gap 5, sparkle 13 | same |
| Notifications | missing | 26×26 radius 7, bell 14 |
| Content surface | 228,52, 1204×840, radius 12, 1 px border/shell, shadow 0 1 3 #18181B12 | same |
| Page header / body | title at y 69 (16 px top padding), body padding 4 20 20 20 | same |

## Shared component findings

- `components/layout/top-bar.tsx`: there is no Notifications button (26×26, radius 7, bell 14, text/secondary) after Ask Astro. I did not add one because nothing could back it: there is no notifications API. This needs a product decision.
- `components/layout/app-sidebar.tsx`: the sidebar ignores the active role (S4) and has no per-user customization (S5). Both need a rule for which roles see which sections, and persistence.
- `components/ui/dialog.tsx` (Components area): default width 480 and radius 14 match the kit. Screen-specific placement is set per dialog through `placement='top'` and `top-[…]`; I used that for 51e and 62a.
- Design-source disagreement: `s3.mjs` draws the Docs content surface, the command menu and frame 81 dialogs with radius 16 and `border/default`, and the account and role menus with radius 12. RULES §6 says radius 12 for the surface, 14 for dialogs and 10 for menus. The build follows RULES; the s3 drawing should be regenerated.
- `features/monitoring/components/lake-kit.tsx`: the Ops error state does not use the frame 83 danger card (see 83).
- No tokens were added. All fixes use existing utilities.

## Commands and results

All commands were run from `frontend/` in the shared worktree. The machine load average was 37–50 during the run.

- Screenshots: `node .shot-ops-admin-shell-states.mjs <jobs.json>` (my harness, built from `harness/shot-ops-2.mjs` with extra mocks in `.shot-oas-mocks.mjs`).
  - The first runs returned 404 for `/api/v1/...` because the mock stripped only `/api`. I fixed the prefix and re-shot.
  - One run hit `page.goto` networkidle timeouts at 30 s under load. I switched to `load` plus an optional networkidle wait.
  - The 80 Command menu dark shot first captured a Vite error overlay from another agent's in-progress `native-dataviz/dashboard/insert-menu.tsx`. It was re-shot after that file compiled again.
- `pnpm exec eslint` on the 8 changed files: 0 errors. There is 1 existing warning in `nav-user.tsx:169` (`react-refresh/only-export-components` for `getInitials`), which was there before this audit.
- `pnpm exec vitest run --maxWorkers=2 src/components/layout src/features/docs`: 5 files, 33 tests passed. This includes the new sidebar test "marks no item current on Profile".
- `pnpm exec vitest run --maxWorkers=2 src/features/settings src/features/monitoring`: 6 files, 37 tests passed.
- `pnpm exec tsc -b --noEmit`: exit 0, no errors. It ran in the background for several minutes because of the machine load.
