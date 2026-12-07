# LakeSpace frames grouped by product page

Every one of the 398 design frames, grouped by the page or app area it belongs to. Each group lists the frame, the route or state that draws it, its status after the audit round of 2026-12-01 and the area report with the measured differences. Use this as the work list: a page is done only when every frame in its group is `match` or `fixed`, or has a recorded owner decision.

| Group | Frames | match | fixed | partial | not built | n/a |
| --- | --- | --- | --- | --- | --- | --- |
| 00 Design system | 49 | 18 | 16 | 0 | 0 | 15 |
| 01 Shell and global | 23 | 14 | 0 | 0 | 0 | 9 |
| 02 Home | 9 | 8 | 0 | 0 | 0 | 1 (T1 accepted deviation: Freshness) |
| 03 Data · Database Explorer | 28 | 24 | 3 | 0 | 0 | 1 (04k accepted deviation) |
| 04 Data · Connections, Stages, Functions, Files | 14 | 6 | 2 | 0 | 0 | 6 (accepted deviations: data the product does not have) |
| 05 Workspaces · SQL, explorer and sharing | 24 | 24 | 0 | 0 | 0 | 0 |
| 06 Workspaces · Notebook | 6 | 6 | 0 | 0 | 0 | 0 |
| 07 Astro panel | 20 | 19 | 0 | 0 | 0 | 1 |
| 08 Intelligence · Agents, tools, skills, debugging | 26 | 26 | 0 | 0 | 0 | 0 |
| 09 Intelligence · Semantics and ontology | 17 | 17 | 0 | 0 | 0 | 0 |
| 10 Intelligence · AI Search, ML and Feature Store | 10 | 10 | 0 | 0 | 0 | 0 |
| 11 Access | 23 | 23 | 0 | 0 | 0 | 0 |
| 12 Operations · Tasks and Monitor | 28 | 23 | 0 | 0 | 0 | 5 (accepted deviations; 51a, 51b, 52a W5 follow-up) |
| 13 Admin | 13 | 13 | 0 | 0 | 0 | 0 |
| 14 LakeStudio · Chat and Capabilities | 36 | 21 | 4 | 0 | 0 | 11 (2 boards, 4 owner decisions, 5 in group 16) |
| 15 LakeStudio · News | 13 | 12 | 0 | 0 | 0 | 1 |
| 16 LakeStudio · Artifacts and My files | 26 | 5 | 13 | 0 | 0 | 8 (6 accepted deviations) |
| 17 LakeStudio · Dashboards | 33 | 11 | 15 | 0 | 0 | 7 (6 accepted deviations) |
| **Total** (2026-12-07) | **398** | **280** | **53** | **0** | **0** | **65** |

## 00 Design system

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| Typography rules | `theme.css` `type-*` utilities | match | [components](components.md) |
| Colour | `theme.css` tokens, light + dark | match | [components](components.md) |
| Spacing, radius, elevation | `theme.css` | match | [components](components.md) |
| Text style sources | — | n/a | [components](components.md) |
| Icons | lucide-react | match | [components](components.md) |
| Button | `ui/button.tsx` | fixed | [components](components.md) |
| Icon button | `ui/button.tsx` icon, icon-sm | fixed | [components](components.md) |
| Input | `ToolbarSearch` (monitoring kit), `data-table/toolbar.tsx` | fixed | [components](components.md) |
| Search field | `components/search.tsx` | match | [components](components.md) |
| Select | `ui/select.tsx` trigger | match | [components](components.md) |
| Field | `ui/label` + `ui/input` | match | [components](components.md) |
| Textarea | `ui/textarea.tsx` | match | [components](components.md) |
| Checkbox | `ui/checkbox.tsx`, data-table filter | fixed | [components](components.md) |
| Radio | `ui/radio-group.tsx` | match | [components](components.md) |
| Switch | `ui/switch.tsx` | match | [components](components.md) |
| Badge | `ui/status-badge.tsx` | match | [components](components.md) |
| Trend | none shared (`features/dashboard/home-metrics.tsx`) | n/a | [components](components.md) |
| Chip | kits `ContextChip` | n/a | [components](components.md) |
| Tag | `ui/badge.tsx` secondary | fixed | [components](components.md) |
| Count | kits `CountPill` | n/a | [components](components.md) |
| Kbd | `components/command-menu.tsx` | match | [components](components.md) |
| Avatar | kits `InitialsAvatar` | n/a | [components](components.md) |
| Icon tile | kits `IconTile` | fixed: 24 px tile radius 6 with a 14 px icon in both kits; 28 and 32 radius 8 with 16 (2026-12-07) | [components](components.md) |
| Nav item | `ui/sidebar.tsx` via shell | n/a | [components](components.md) |
| Nav group | shell | n/a | [components](components.md) |
| Tab | `ui/tabs.tsx` underline | match | [components](components.md) |
| Editor tab | `features/workspaces/workspace-tab-strip.tsx` | n/a | [components](components.md) |
| Segment | `ui/tabs.tsx` pill, kits `Segmented` | fixed | [components](components.md) |
| Breadcrumb | top bar (shell) | n/a | [components](components.md) |
| Filter chip | `data-table/faceted-filter.tsx`, kits | fixed | [components](components.md) |
| Filter chip / applied | data-table trigger with values, kits | fixed | [components](components.md) |
| Menu item | `ui/dropdown-menu.tsx` | match | [components](components.md) |
| Menu item / described | `features/workspaces/explorer/new-item-button.tsx` | n/a | [components](components.md) |
| Tooltip | `ui/tooltip.tsx` | fixed | [components](components.md) |
| Toast | `ui/sonner.tsx` | fixed | [components](components.md) |
| Callout | `ui/alert.tsx`, monitoring kit `Callout` | fixed | [components](components.md) |
| Metric card | `ui/metric-card.tsx` | fixed: 280×108 as page frames 01/01d; component sheet 113 recorded as a design inconsistency | [components](components.md) |
| Table header cell | `ui/table.tsx`, `data-table/column-header.tsx` | fixed | [components](components.md) |
| Table cell | `ui/table.tsx` | match | [components](components.md) |
| Property row | `features/database-explorer/object-header.tsx` | n/a | [components](components.md) |
| Inline stat | kits `InlineStat` | n/a | [components](components.md) |
| Progress | none shared | n/a | [components](components.md) |
| Step dots | none shared | n/a | [components](components.md) |
| Empty state | `ui/empty-state.tsx` | match | [components](components.md) |
| Skeleton row | `ui/skeleton.tsx`, intelligence `SkeletonListRows` | fixed | [components](components.md) |
| Activity item | none shared | n/a | [components](components.md) |
| Logo mark | `assets/logo.tsx` | match | [components](components.md) |
| Logo | sidebar (shell) | match | [components](components.md) |
| Patterns | harness: metric row, section header, list rows, data table | fixed: metric row 108 (same component), stats column 72×36 | [components](components.md) |

## 01 Shell and global

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| S1 Shell · Notifications | `/monitoring/ai`, bell popover | match | [impl-01-shell](impl-01-shell.md) |
| S2 Shell · Collapsed sidebar | `/monitoring/queries`, collapsed, hover Studio | match (OPS_ADMIN is an admin role, coordinator decision) | [impl-01-shell](impl-01-shell.md) |
| S3 Shell · Section flyout | `/monitoring/queries`, collapsed, click Monitor | match | [impl-01-shell](impl-01-shell.md) |
| S4 Shell · Sidebar for ANALYST | `/` as ANALYST | match | [impl-01-shell](impl-01-shell.md) |
| S5 Shell · Customize sidebar | right-click the sidebar, or ⌘K → Customize sidebar | match (Cluster Monitor and Production Health cannot be hidden, coordinator decision) | [impl-01-shell](impl-01-shell.md) |
| 00 Sign in | `/sign-in` | match (show-password toggle kept, coordinator decision) | [impl-01-shell](impl-01-shell.md) |
| 70 Docs · Article | `/docs/data/stages` | match (layout, nav and type match; text is content) | [impl-01-shell](impl-01-shell.md) |
| 80 Command menu | ⌘K, type "orders" | match (governed `GET /search`) | [impl-01-shell](impl-01-shell.md) |
| 81 Dialogs | reference sheet | n/a | [ops-admin-shell-states](ops-admin-shell-states.md) |
| 82 Account menu · Astro | account card → Switch role | match (⌥⌘R instead of ⌘R, coordinator decision) | [impl-01-shell](impl-01-shell.md) |
| 83 States · Empty, loading, error | Agents states sheet | match: `LoadErrorCard` on Agents, card crop 9.66 / 9.72 (copy says "Try again" for the frame's "within 10 seconds") | [impl-01-shell](impl-01-shell.md) |
| Row · Home: the same page at four widths | — | n/a | [responsive-lakespace](responsive-lakespace.md) |
| Row · Data on the go | — | n/a | [responsive-lakespace](responsive-lakespace.md) |
| Row · SQL on phone and tablet | — | n/a | [responsive-lakespace](responsive-lakespace.md) |
| Row · Astro | — | n/a | [responsive-lakespace](responsive-lakespace.md) |
| Row · Monitor and govern | — | n/a | [responsive-lakespace](responsive-lakespace.md) |
| P12 Phone · Menu | Menu tab | match | [impl-01-shell](impl-01-shell.md) |
| P12b Phone · Switch role sheet | Menu → role pill | match | [impl-01-shell](impl-01-shell.md) |
| Row · Responsive rules | — | n/a | [responsive-lakespace](responsive-lakespace.md) |
| R0 Responsive rules | — | n/a | [responsive-lakespace](responsive-lakespace.md) |
| Row · More | board caption | n/a | [responsive-lakestudio](responsive-lakestudio.md) |
| M24 Phone · More | 390, More tab | match | [impl-01-shell](impl-01-shell.md) |
| M25 Phone · More · Switch role | 390, More → Role | match | [impl-01-shell](impl-01-shell.md) |

## 02 Home

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| 01 Home | `/` | match: 2.40 / 2.61 % | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 01a Home · New menu | `/` → New query | match: 2.61 / 2.81 % | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 01b Home · Customize | `/` → Customize | match: 1.91 / 2.08 % | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 01c Home · Recent work · Queries | `/` → Recent work tab Queries | match: 2.78 / 2.98 % | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 01d Home · Metric card menu | `/` → Figure options ⋯ | match: 2.59 / 2.80 %; Open in Monitoring names the real destination | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 01e Home · Pin an item | `/` → Pin an item | match: 2.51 / 2.71 % | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| P1 Phone · Home | `/` 390×844 | match: 8.32 / 8.07 % (status bar cropped); compact phone type, 64 px pinned rows, legend under the title; residual is mock wording and the device home indicator | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| P1b Phone · Home, scrolled | `/` scrolled to Recent work | match: 8.62 / 8.74 % full screen at 390×800 (status bar cropped), 6.84 / 6.83 % on the tab strip crop; tabs at the frame's height, 64 px row pitch, the fifth tab (Agents) at the strip's edge, lake underline; residual is the harness's recent-work items | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| T1 Tablet · Home | `/` 820×1180 | accepted deviation: 6.62 / 6.70 % (status bar cropped); Tasks today built from the task graphs the role can read (today's runs and failures, schedule, last run, result), Recent work is a four-row card without type tabs, 44 px rows. Freshness is not built: Fresh/Late needs an expected write cadence per table that the product does not store (coordinator decision 2026-12-06: data the product does not have is not faked) | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |

## 03 Data · Database Explorer

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| 04 Database Explorer · Table insights | sales_db › Tables › orders | match: 2.92 / 2.94 % | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 04h Database Explorer · Schema overview | sales_db | match: 3.91 / 3.92 %; Access and Changes tabs built. Not built: the schema DDL tab and Popularity fact (no schema-level engine read verified without StarRocks) | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 04r Database Explorer · Tables in a schema | sales_db › Tables | match: 3.29 / 3.32 % | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 04j Database Explorer · View | sales_db › Views › v_revenue_daily | match: 3.12 / 3.20 % | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 04k Database Explorer · Materialized view | Materialized views › mv_weekly_revenue | accepted deviation: 3.61 / 3.66 %; Refreshes card (last 48 refreshes), Answers queries for you and the Refresh history tab need MV task-run and rewrite reads that have no role-scoped source (engine task runs are not filtered by Ranger), so showing them would bypass governance (coordinator decision 2026-12-06: data the product does not have is not faked) | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 04l Database Explorer · Stream | Streams › orders_changes | match: 2.21 / 2.25 % | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 04m Database Explorer · Pipe | Pipes › orders_pipe | match: 1.72 / 1.74 % | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 04n Database Explorer · Routine load | Routine loads › orders_from_kafka | match: 1.67 / 1.75 % | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 04o Database Explorer · Task | Tasks › daily_revenue_rollup | match: 1.74 / 1.77 % | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 04p Database Explorer · Function | Functions › net_revenue | match: 1.86 / 1.91 % | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 04q Database Explorer · Semantic view | Semantic views › sales_analytics | match: 1.99 / 2.02 % | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 04i Database Explorer · External catalog | snowflake_prod | match: 2.58 / 2.59 % | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 06 Database Explorer · Stage files | Stages › raw_stage | match: 2.86 / 2.88 % | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 07 Database Explorer · Functions | sales_db › Functions | match: 2.79 / 2.81 % | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 04a Database Explorer · Columns | orders → Columns | match: 2.28 / 2.32 % | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 04b Database Explorer · Preview | orders → Data preview | match: 3.40 / 3.43 %; the frame has an order_date filter applied (harness state) | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 04c Database Explorer · Lineage | orders → Lineage | match: 2.40 / 2.42 % | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 04d Database Explorer · Access | orders → Access | match: 2.70 / 2.73 % | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 04e Database Explorer · DDL | orders → DDL | match: 2.16 / 2.23 % | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 04f Database Explorer · Table right-click menu | right-click orders | match: 3.34 / 3.40 % | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 04g Database Explorer · Drop table | right-click orders → Drop table… | match: 3.93 / 3.46 %; dialog at the frame's y 150; dependents are mock data | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| P2 Phone · Database Explorer | `/database-explorer` → default_catalog → sales_db, 390×844 | match: 8.11 % (status bar cropped); residual is mock row counts and the device home indicator | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| P3 Phone · Table, Columns | → orders → Columns | match: 7.39 / 7.19 % (status bar cropped); column order is mock data | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| P4 Phone · Table, Data preview | → orders → Data preview | match: 8.71 / 8.57 % (status bar cropped); preview rows are mock data | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| P5 Phone · SQL file, read and run | `/workspaces` 390×844 | fixed · 7.62 / 7.56 | [responsive-lakespace](responsive-lakespace.md) |
| P6 Phone · Long-press a selection | `/workspaces` 390×844, hold lines 2–6 | fixed · 5.60 / 5.96 | [responsive-lakespace](responsive-lakespace.md) |
| P7 Phone · Run all, results | `/workspaces` → Run all | fixed · 5.96 / 5.92 | [responsive-lakespace](responsive-lakespace.md) |
| T2 Tablet · Database Explorer | `/database-explorer` → orders, 820×1180 | match: 3.38 / 3.43 % (status bar cropped); Govern and Admin rail items follow the active role (ANALYST) | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |

## 04 Data · Connections, Stages, Functions, Files

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| 05 Connections | `/connections` | accepted deviation: 2.57 / 2.58 %; no Databases, Tables, Latency or health per connection because no connection probe exists, and default_catalog is not a connection (coordinator decision 2026-12-06: data the product does not have is not faked) | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 08 Tasks | `/tasks` | match: 4.61 / 7.59 %; residual is harness state (OPS_ADMIN role, selected row) | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 09 Task · Run graph | `/tasks/daily_revenue_rollup` | match: 2.42 / 2.51 % | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 05a Connections · New connection · Type | `/connections` → New connection | accepted deviation: 6.40 / 3.36 %; five source types (Iceberg and Kafka added), two steps: no Test step because no connection test exists (coordinator decision 2026-12-06: data the product does not have is not faked) | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 05b Connections · New connection · Details | → Snowflake → Continue | accepted deviation: 14.57 / 4.51 %; Snowflake signs in with an access token (key pair not supported), no Test connection (no connection test) or Who can query it (catalog access is granted in Access, not stored on the connection) (coordinator decision 2026-12-06: data the product does not have is not faked) | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 05c Connections · Row menu | Actions for snowflake_prod | match: 2.89 / 2.84 %; the list behind it follows 05 | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 05d Connections · Connection detail | Open snowflake_prod | accepted deviation: 2.77 / 2.80 %; account, warehouse and sign-in user stay on the server (stored-secret boundary), and there is no health check or query count per connection (coordinator decision 2026-12-06: data the product does not have is not faked) | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 06a Stages · Upload files | Database Explorer → @raw_stage → Upload | match: 21.10 / 2.52 % full screen, 3.63 / 3.64 % on the dialog crop; a stopped upload keeps its red bar at the share it reached, rows 14 px apart, JSON braces icon. Light residual is the frame's darker dim over the inspector | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 06b Stages · File menu | Actions for orders_2026_11.csv | match: 2.35 / 2.36 % | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 06c Stages · Create stage | right-click Stages → Create stage | accepted deviation: 27.79 / 2.94 % (light diff is the scrim over a different page); restyled to the frame. Not built: An existing connection (storage connections are deployment settings with no list), Default file format, Readable by, Allow uploads (no stage settings stored for them) (coordinator decision 2026-12-06: data the product does not have is not faked) | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 07a Database Explorer · Functions, AI tab | sales_db › Functions → AI | accepted deviation: 2.14 / 2.16 %; callout and AI search built. No Model filter, built-in per function or tokens per function: usage is recorded per built-in, not per user function (coordinator decision 2026-12-06: data the product does not have is not faked) | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| 07b Functions · New function | sales_db › Functions → New function | match: 4.01 / 3.48 %; the form builds CREATE FUNCTION plus one GRANT USAGE ON FUNCTION per role in a new SQL file, applied through the existing Ranger grant path; Who can call it lists only the roles the caller may grant to. Owner role is always the active role (a function belongs to the role that creates it), where the frame shows FINANCE | [impl-02-03-home-explorer](impl-02-03-home-explorer.md) |
| M22 Phone · My files | 390, `?view=files` | fixed · 5.17 / 5.66 | [impl-16-artifacts-core](impl-16-artifacts-core.md) |
| M23 Phone · My files · File page | 390, tap a file | fixed | [impl-16-artifacts-core](impl-16-artifacts-core.md) |

## 05 Workspaces · SQL, explorer and sharing

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| 02 Workspaces · SQL editor | `/workspaces`, run | match: 3.42 / 3.51 % | [impl-05-workspaces-sql](impl-05-workspaces-sql.md) |
| 02b Workspaces · Astro edit review | Astro rewrite proposal | match: 5.22 / 5.31 % | [impl-05-workspaces-sql](impl-05-workspaces-sql.md) |
| 02c Workspaces · Switch workspace | workspace switcher open | match: 3.53 / 3.64 % | [impl-05-workspaces-sql](impl-05-workspaces-sql.md) |
| 02d Workspaces · Create workspace | switcher, then Create workspace | match: 3.11 / 3.23 % | [impl-05-workspaces-sql](impl-05-workspaces-sql.md) |
| 02e Workspaces · Rename tab | tab ⋮ | match: 2.31 / 2.44 % | [impl-05-workspaces-sql](impl-05-workspaces-sql.md) |
| 02f Workspaces · Tab menu | right-click at (800, 82) | match: 2.80 / 2.96 % | [impl-05-workspaces-sql](impl-05-workspaces-sql.md) |
| 02g Shared workspace · Edit history | file history | match: 5.42 / 5.64 % | [impl-05-workspaces-sql](impl-05-workspaces-sql.md) |
| 02h Workspaces · Results chart | run, Chart | match: 6.33 / 3.94 %; light above dark is D8 | [impl-05-workspaces-sql](impl-05-workspaces-sql.md) |
| 03 Workspaces · Notebook | `/workspaces`, notebook file | match: 1.76 / 3.43 % (notebook r5) | [impl-05-workspaces-sql](impl-05-workspaces-sql.md) |
| 02i Workspaces · Run options | `/workspaces` → More ways to run | match: 3.51 / 3.50 % | [impl-05-workspaces-sql](impl-05-workspaces-sql.md) |
| 02j Workspaces · Database picker | `/workspaces` → Database: … | match: 3.96 / 4.31 % | [impl-05-workspaces-sql](impl-05-workspaces-sql.md) |
| 02k Workspaces · File menu | `/workspaces` → File menu ⋯ | match: 4.24 / 4.37 % | [impl-05-workspaces-sql](impl-05-workspaces-sql.md) |
| 02l Workspaces · Add new | `/workspaces` → Add new | match: 3.93 / 4.08 % | [impl-05-workspaces-sql](impl-05-workspaces-sql.md) |
| 02m Workspaces · File right-click menu | `/workspaces` → right-click margin_by_plan.sql | match: 3.65 / 3.74 % | [impl-05-workspaces-sql](impl-05-workspaces-sql.md) |
| 02n Workspaces · Query details | `/workspaces` → run → Query details | match: 2.48 / 2.64 % | [impl-05-workspaces-sql](impl-05-workspaces-sql.md) |
| 02o Workspaces · Query running | `/workspaces` → run (60 s mock) | match: 2.06 / 2.23 % | [impl-05-workspaces-sql](impl-05-workspaces-sql.md) |
| 02p Workspaces · Query error | `/workspaces` → run with engine error | match: 3.25 / 3.41 % | [impl-05-workspaces-sql](impl-05-workspaces-sql.md) |
| 02q Workspaces · Result column menu | `/workspaces` → run → Options for REVENUE | match: 3.39 / 3.54 % (deliberate deviation: Format item) | [impl-05-workspaces-sql](impl-05-workspaces-sql.md) |
| 02r Workspaces · Autocomplete | `/workspaces` → `JOIN sales_db.re` + Ctrl+Space | match: 3.13 / 3.20 % | [impl-05-workspaces-sql](impl-05-workspaces-sql.md) |
| T3 Tablet · SQL editor with the file drawer | `/workspaces` 820×1180 | match: 3.12 / 3.28 % | [impl-05-workspaces-sql](impl-05-workspaces-sql.md) |
| 02s Workspaces · Split editors | `/workspaces`, two editor groups | match: 5.32 / 5.21 % | [impl-05-workspaces-sql](impl-05-workspaces-sql.md) |
| 02t Workspaces · Resize split | splitter drag | match: 6.41 / 6.15 % | [impl-05-workspaces-sql](impl-05-workspaces-sql.md) |
| 02u Workspaces · Drag a tab to split | tab drag over editor | match: 5.55 / 5.29 % | [impl-05-workspaces-sql](impl-05-workspaces-sql.md) |
| 02v Workspaces · Split down and editor menu | split down + tab menu | match: 3.76 / 3.75 % | [impl-05-workspaces-sql](impl-05-workspaces-sql.md) |

## 06 Workspaces · Notebook

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| 03a Notebook · Cell menu | `/workspaces` churn_features.ipynb → Cell actions | match: 2.07 / 3.73 % | [impl-06-workspaces-notebook](impl-06-workspaces-notebook.md) |
| 03b Notebook · Insert cell | churn_features.ipynb → Add cell | match: 1.80 / 2.95 % | [impl-06-workspaces-notebook](impl-06-workspaces-notebook.md) |
| 03c Notebook · Kernel and packages | churn_features.ipynb → Runtime: … | match: 1.87 / 3.53 %; Memory and CPU bars, Restart, Interrupt, Shut down, the package list and the install field as drawn. The frame lists scikit-learn third; the built list puts packages you added after the base ones | [impl-06-workspaces-notebook](impl-06-workspaces-notebook.md) |
| 03d Notebook · Notebook menu | churn_features.ipynb → Notebook menu ⋯ | match: 1.68 / 3.37 % | [impl-06-workspaces-notebook](impl-06-workspaces-notebook.md) |
| 02y Workspaces · Run all, running | Run all on a 5-statement script, statement 3 hangs | match: 3.05 / 3.08 % | [impl-05-workspaces-sql](impl-05-workspaces-sql.md) |
| 02z Workspaces · Run all, results and a failed statement | Run all with statement 3 failing | match: 3.36 / 3.38 % | [impl-05-workspaces-sql](impl-05-workspaces-sql.md) |

## 07 Astro panel

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| P8 Phone · Astro, thinking and tools | Astro tab, 390×844 | match (9.21 / 9.34; 8.59 / 8.27 without the device status bar) | [impl-07-astro](impl-07-astro.md) |
| P8b Phone · Astro, answer | Astro tab, answer | match (9.52 / 9.70; 9.35 / 9.03 without the status bar) | [impl-07-astro](impl-07-astro.md) |
| P9 Phone · Astro, approval sheet | Astro tab, read of another database | match (6.99 / 7.21) | [impl-07-astro](impl-07-astro.md) |
| T4 Tablet · Astro panel over the editor | `/workspaces` → Ask Astro, 820×1180 | match (7.04) | [impl-07-astro](impl-07-astro.md) |
| 02w Workspaces · Ask Astro on a selection | `/workspaces`, lines 2–6 selected, right-click | match (7.52 / 8.42) | [impl-07-astro](impl-07-astro.md) |
| 02x Workspaces · Selection attached to Astro | toolbar "Ask Astro about this query" with a selection | match (5.98 / 7.74) | [impl-07-astro](impl-07-astro.md) |
| 02xb Workspaces · Selection chip preview | hover on chip | match (6.80 / 8.56) | [impl-07-astro](impl-07-astro.md) |
| A1 Astro · Welcome | `/workspaces`, Astro open, new chat | match (3.23 / 3.14) | [impl-07-astro](impl-07-astro.md) |
| A2 Astro · Thinking, live preview | turn with a live `thinking` event | match (5.56 / 5.44) | [impl-07-astro](impl-07-astro.md) |
| A2b Astro · Thought, opened, answer streaming | finished thinking, two tools, streaming text | match (5.86 / 5.76) | [impl-07-astro](impl-07-astro.md) |
| A3 Astro · Tool calls | three tool calls and one queued | match (3.76 / 3.87) | [impl-07-astro](impl-07-astro.md) |
| A3b Astro · Approval, failed and denied | failed and retried, pending approval, denied | match (9.62 / 9.37; cards aligned 2.87 / 3.26) | [impl-07-astro](impl-07-astro.md) |
| A4 Astro · Answer with SQL | answer with SQL, source, follow-ups | match (9.40 / 9.19; thread aligned 7.48 / 7.29) | [impl-07-astro](impl-07-astro.md) |
| A5 Astro · Failed statement | code card Run → engine error | match (6.68 / 6.43) | [impl-07-astro](impl-07-astro.md) |
| A5b Astro · Confirm SQL execution | code card Run on a DELETE | match (4.22 dark) | [impl-07-astro](impl-07-astro.md) |
| A6 Astro · Chat history | header History open | match (6.08 / 5.92) | [impl-07-astro](impl-07-astro.md) |
| A6b Astro · Model picker | composer Model picker open | match (4.38 / 4.25) | [impl-07-astro](impl-07-astro.md) |
| A6c Astro · Approval mode | composer Approval mode picker | match (3.58 / 3.42) | [impl-07-astro](impl-07-astro.md) |
| A7 Astro · Writing a longer question | 4-line draft, two files, one uploading | match (7.55 / 7.38) | [impl-07-astro](impl-07-astro.md) |
| A8 Astro · Components | component board | n/a | [workspace-astro](workspace-astro.md) |

## 08 Intelligence · Agents, tools, skills, debugging

Round 12 (6 December 2026), full viewport light / dark %, threshold 24/255. Shots in `.lakespace-audit/shots/08-intelligence/`. P11 and P11b (Group 12 list) are built in the same trace view; the Group 12 worker records them.

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| 10 Agents | `/agents` | match · 2.07 / 2.30 | [impl-08-intelligence](impl-08-intelligence.md) |
| 11 Agent · Configuration | `/agents/a1`, Configuration tab · Instructions | match · 2.51 / 2.40 (Option B: product tabs kept, measured without the 32 px band) | [impl-08-intelligence](impl-08-intelligence.md) |
| 12 Skills | `/agents/skills` | match · 1.26 / 1.32 | [impl-08-intelligence](impl-08-intelligence.md) |
| 13 Tools · MCP servers | `/agents/tools`, MCP servers tab (ACCOUNTADMIN) | match · 1.67 / 1.72 | [impl-08-intelligence](impl-08-intelligence.md) |
| 17 AI Search | `/ai-search`, search "refund policy for damaged items" | match · 1.85 / 1.89 | [impl-08-intelligence](impl-08-intelligence.md) |
| O1 Conversations | `/agents/a1`, Observability tab | match · 2.59 / 2.65 (audited cross-user read, 0081) | [impl-08-intelligence](impl-08-intelligence.md) |
| O2 Trace, planning step | Observability, open a conversation, select LLM planning | match · 3.98 / 4.38 (frame turn seeded; image stays a file-type tile, owner decision) | [impl-08-intelligence](impl-08-intelligence.md) |
| O3 Trace, failed step | Conversation with a failed tool step, select SQL execution | match · 4.37 / 4.76 (as O2) | [impl-08-intelligence](impl-08-intelligence.md) |
| O3b Trace, guard refusal | Conversation with a guard block, guard step selected | match · 4.39 / 4.39 | [impl-08-intelligence](impl-08-intelligence.md) |
| O4 Trace, search in trace | Observability conversation, search icon | match · 2.63 / 2.68 | [impl-08-intelligence](impl-08-intelligence.md) |
| O5 Conversation, full view | Observability conversation, expand icon | match · 3.94 / 4.38 | [impl-08-intelligence](impl-08-intelligence.md) |
| 10a Agents · New agent | `/agents` › New agent | match · 1.99 / 2.13 · accepted caller-only answers; service-role approval follows gateway typed `work_ref` delegation after W5 | [impl-08-intelligence](impl-08-intelligence.md) |
| 10b Agents · Templates | Templates dialog | match · 1.76 / 1.97 | [impl-08-intelligence](impl-08-intelligence.md) |
| 10c Agents · Sort menu | `/agents` › Sort | match · 2.27 / 2.53 | [impl-08-intelligence](impl-08-intelligence.md) |
| 10d Agents · Row menu | `/agents` › row ⋯ (Pause, Transfer ownership) | match · 2.36 / 2.59 | [impl-08-intelligence](impl-08-intelligence.md) |
| 11a Agent · Data | Configuration › Data | match · 2.01 / 1.90 (row heights fixed in round 12) | [impl-08-intelligence](impl-08-intelligence.md) |
| 11b Agent · Tools | Configuration › Tools · registered tools and counts (accepted) | match · 2.74 / 2.62 | [impl-08-intelligence](impl-08-intelligence.md) |
| 11c Agent · Evaluations | Configuration › Evaluations | match · 3.02 / 2.91 | [impl-08-intelligence](impl-08-intelligence.md) |
| 11d Agent · Usage | Configuration › Usage | match · 2.85 / 2.74 | [impl-08-intelligence](impl-08-intelligence.md) |
| 11e Agent · Model list | Configuration › Instructions › Model | match · 3.02 / 2.90 | [impl-08-intelligence](impl-08-intelligence.md) |
| 11f Agent · Test agent | Test agent drawer | match · 3.70 / 3.55 | [impl-08-intelligence](impl-08-intelligence.md) |
| 12a Skills · Import | Import dialog | match · 1.54 / 1.61 · accepted disabled From Git; follow-up is a Git `CONNECTION` with an owned credential | [impl-08-intelligence](impl-08-intelligence.md) |
| 12b Skills · New skill | `/agents/skills` › New skill | match · 2.12 / 1.87 | [impl-08-intelligence](impl-08-intelligence.md) |
| 13a Tools · Built-in | Built-in tab · registered tools and counts (accepted) | match · 2.44 / 2.48 | [impl-08-intelligence](impl-08-intelligence.md) |
| 13b Tools · Add MCP server | `/agents/tools` › Add MCP server, Test connection (ACCOUNTADMIN) | match · 1.84 / 1.85 | [impl-08-intelligence](impl-08-intelligence.md) |
| 13c Tools · Tool permission | Ask-first popover | match · 2.18 / 2.23 | [impl-08-intelligence](impl-08-intelligence.md) |

## 09 Intelligence · Semantics and ontology

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| 14 Semantic Views | `/semantic-views` | match | [implementation](impl-09-semantics.md) |
| 15 Semantic View · Detail | `/semantic-views/sv1` | match | [implementation](impl-09-semantics.md) |
| 16 Business Ontology | `/business-ontology` | match | [implementation](impl-09-semantics.md) |
| 14a Semantic Views · New view | New view | match | [implementation](impl-09-semantics.md) |
| 15a Semantic View · Dimensions | `/semantic-views/sv1` › Dimensions | match | [implementation](impl-09-semantics.md) |
| 15b Semantic View · Relationships | Relationships | match | [implementation](impl-09-semantics.md) |
| 15c Semantic View · YAML | Definition tab | match | [implementation](impl-09-semantics.md) |
| 15d Semantic View · Versions | Versions | match | [implementation](impl-09-semantics.md) |
| 15e Semantic View · Metric preview | Inspector › Preview | match | [implementation](impl-09-semantics.md) |
| 15f Semantic View · Metric lineage | Inspector › Lineage | match | [implementation](impl-09-semantics.md) |
| 16a Business Ontology · New concept | New concept | match | [implementation](impl-09-semantics.md) |
| 16b Business Ontology · Releases | Releases | match | [implementation](impl-09-semantics.md) |
| 16c Business Ontology · Relations | Graph inspector › Relations | match | [implementation](impl-09-semantics.md) |
| 16d Business Ontology · Data | Graph inspector › Data | match | [implementation](impl-09-semantics.md) |
| 16e Business Ontology · Focus on a concept | Focused concept | match | [implementation](impl-09-semantics.md) |
| 16f Business Ontology · Hover on a relation | Relation hover card | match | [implementation](impl-09-semantics.md) |
| 18a Entities · New entity | `/entities` › New entity | match | [implementation](impl-09-semantics.md) |

## 10 Intelligence · AI Search, ML and Feature Store

[Current light and dark measurements for all ten frames](impl-10-intelligence.md).

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| 18 Entities | `/entities` | match | [implementation](impl-10-intelligence.md) |
| 19 Feature Store | `/feature-store` | match | [implementation](impl-10-intelligence.md) |
| 20 ML Models | `/ml-models` | match | [implementation](impl-10-intelligence.md) |
| 17a AI Search · Index picker | Index picker | match | [implementation](impl-10-intelligence.md) |
| 17b AI Search · New index | `/ai-search` › New index | match | [implementation](impl-10-intelligence.md) |
| 19a Feature Store · Features | Features tab | match | [implementation](impl-10-intelligence.md) |
| 19b Feature Store · Materialization | Materialization tab | match | [implementation](impl-10-intelligence.md) |
| 19c Feature Store · New feature view | New feature view | match | [implementation](impl-10-intelligence.md) |
| 20a ML Models · Train model | `/ml-models` › Train model | match | [implementation](impl-10-intelligence.md) |
| 20b ML Models · Model versions | row ⋯ › View versions | match | [implementation](impl-10-intelligence.md) |

## 11 Access

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| 40 Users | `/users` | match | [implementation](impl-11-access.md) |
| 41 User · Detail | `/users/sara` | match | [implementation](impl-11-access.md) |
| 42 Roles | `/roles` | match | [implementation](impl-11-access.md) |
| 43 Role · Detail | `/roles/ANALYST` | match | [implementation](impl-11-access.md) |
| 44 Data Access | `/access-control`, first rule selected | match | [implementation](impl-11-access.md) |
| 45 Audit | `/monitoring/audit` | match | [implementation](impl-11-access.md) |
| 40a Users · Create user | Create user | match | [implementation](impl-11-access.md) |
| 40b Users · Row menu | ⋯ on maya | match | [implementation](impl-11-access.md) |
| 40c Users · Filter by default role | Default role chip | match | [implementation](impl-11-access.md) |
| 41a User · Reset password | Reset password | match | [implementation](impl-11-access.md) |
| 41b User · Grant role | Grant role | match | [implementation](impl-11-access.md) |
| 41c User · Revoke role | ⋯ on FINANCE_STEWARD › Revoke role | match | [implementation](impl-11-access.md) |
| 42a Roles · Create role | Create role | match | [implementation](impl-11-access.md) |
| 43a Role · Members | Members tab | match | [implementation](impl-11-access.md) |
| 43b Role · Nested roles | Nested roles tab | match | [implementation](impl-11-access.md) |
| 43c Role · Add privilege | Add privilege | match | [implementation](impl-11-access.md) |
| 44a Data Access · Check access | Check access tab | match | [implementation](impl-11-access.md) |
| 44b Data Access · History | History tab | match | [implementation](impl-11-access.md) |
| 44c Data Access · New rule | "Show only some rows" card | match | [implementation](impl-11-access.md) |
| 44d Data Access · Rule preview | Inspector Preview tab | match | [implementation](impl-11-access.md) |
| 45a Audit · Event detail | third row | match | [implementation](impl-11-access.md) |
| 45b Audit · Filter by user | User chip | match | [implementation](impl-11-access.md) |
| 45c Audit · Date range | Period chip | match | [implementation](impl-11-access.md) |

## 12 Operations · Tasks and Monitor

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| 50 AI Monitoring | `/monitoring/ai` | match: 3.67 / 3.79 % | [impl-12-operations](impl-12-operations.md) |
| 51 Queries | `/monitoring/queries?tab=running` | match: 2.00 / 2.34 % | [impl-12-operations](impl-12-operations.md) |
| 52 Data Loads | `/monitoring/loads` | match: 2.12 / 3.07 %; state counts, Failed, failed-load card with Retry load and Fix with Astro; no Today label (list is not day-scoped) | [impl-12-operations](impl-12-operations.md) |
| 53 Cluster Monitor | `/monitoring/cluster` | match: 2.62 / 2.80 % | [impl-12-operations](impl-12-operations.md) |
| 54 Production Health | `/monitoring/health` | match: 2.27 / 3.93 %; readiness caption reads Checked N min ago (audit runs on request) | [impl-12-operations](impl-12-operations.md) |
| 55 Migration | `/migration`, Choose databases step | match: 2.28 / 2.48 % | [impl-12-operations](impl-12-operations.md) |
| 08a Tasks · New task · Schedule | — | match: 4.34 / 6.27 %; stage-folder trigger disabled until W5 (#560), role scoping recorded | [impl-12-operations](impl-12-operations.md) |
| 08b Tasks · Templates | — | match: 4.35 / 5.29 %; role scoping recorded | [impl-12-operations](impl-12-operations.md) |
| 08c Tasks · Row menu | Actions for (row 2) | match: 4.49 / 7.39 %; Running for Retrying, ACCOUNTADMIN, menu row not selected | [impl-12-operations](impl-12-operations.md) |
| 08d Tasks · Bulk selection | Select row 1 | match: 4.84 / 5.39 %; deviations recorded | [impl-12-operations](impl-12-operations.md) |
| 08e Tasks · Owner filter | Owner: Any role | match: 4.81 / 7.13 %; deviations recorded | [impl-12-operations](impl-12-operations.md) |
| 09a Task run graph · Step settings | `/tasks/daily_revenue_rollup` → extract_orders → Settings | match: 2.66 / 2.74 %; schedule node above the first step, top-aligned graph | [impl-12-operations](impl-12-operations.md) |
| 09b Task run graph · Step runs | → extract_orders → Runs | match: 2.12 / 2.24 %; 30-run bar chart, six listed runs, Open all runs | [impl-12-operations](impl-12-operations.md) |
| 09c Task run graph · Step failed | failed run → build_revenue_mart → Runs | match: 2.93 / 3.76 %; red stop note, Retry run, Ask Astro and Copy error | [impl-12-operations](impl-12-operations.md) |
| 50a AI Monitoring · Date range | `/monitoring/ai`, Period select open | match: 3.84 / 3.93 % | [impl-12-operations](impl-12-operations.md) |
| 50b AI Monitoring · Export | `/monitoring/ai`, Export dialog | match: 4.40 / 4.55 %; note gives the activity count, not a row estimate | [impl-12-operations](impl-12-operations.md) |
| 51a Queries · History | `/monitoring/queries?tab=history` | accepted deviation: 3.78 / 6.55 %; two-value Status chip, Export and the header Ask Astro built; the Role column and Stopped/Refused statuses wait for the W5 gateway query history columns; the frame's Last 24 hours label is the total count because history is not limited to a day (coordinator decision 2026-12-06: data the product does not have is not faked) | [impl-12-operations](impl-12-operations.md) |
| 51b Queries · Cost | `/monitoring/queries?tab=cost` | accepted deviation: 7.01 / 7.22 %; shows only the columns the engine provides, no CPU-time cost; W5 follow-up: gateway query history columns (coordinator decision 2026-12-06) | [impl-12-operations](impl-12-operations.md) |
| 51c Queries · Autopilot | `/monitoring/queries?tab=autopilot` | match: 4.24 / 4.63 % | [impl-12-operations](impl-12-operations.md) |
| 51d Queries · Query detail | Running row → drawer | match: 2.77 / 4.47 % | [impl-12-operations](impl-12-operations.md) |
| 51e Queries · Stop query | Running → Stop | accepted deviation: 5.93 / 4.32 %; dialog copy, running time and read-only reassurance match; the optional note to the user is not built because no channel delivers it (coordinator decision 2026-12-06: data the product does not have is not faked) | [impl-12-operations](impl-12-operations.md) |
| 52a Data Loads · Load detail | `/monitoring/loads`, open a load | accepted deviation: 3.55 / 5.94 %; no Rejected rows or Log tabs, Source or Started by (the engine does not provide them); W5 follow-up: gateway query history columns (coordinator decision 2026-12-06) | [impl-12-operations](impl-12-operations.md) |
| 53a Cluster Monitor · Node detail | `/monitoring/cluster`, open a backend | accepted deviation: 3.40 / 5.29 %; CPU, memory, tablets, raw engine fields collapsed, Open alert rules; the disk-trend chart, disk warning and largest tables need disk history the engine does not keep (coordinator decision 2026-12-06: data the product does not have is not faked) | [impl-12-operations](impl-12-operations.md) |
| 54a Production Health · Edit alert rule | `/monitoring/health`, edit a rule | match: 4.38 / 3.99 % | [impl-12-operations](impl-12-operations.md) |
| P10 Phone · Production Health | `/monitoring/health` | match: 4.41 / 4.38 %; N firing for all enabled (no rule-enable state) | [impl-12-operations](impl-12-operations.md) |
| P10b Phone · AI usage | `/monitoring/ai` | match: 4.72 / 4.68 % | [impl-12-operations](impl-12-operations.md) |
| P11 Phone · Agent trace, Steps | Agent trace (from source) | match: 4.13 / 4.07 %; Group 08 build, five steps | [impl-12-operations](impl-12-operations.md) |
| P11b Phone · Agent trace, step detail | Agent trace → Detail (from source) | match: 3.49 / 3.51 %; Group 08 build | [impl-12-operations](impl-12-operations.md) |

## 13 Admin

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| 60 AI Providers | `/ai-providers` | match: 2.39 / 2.55 %; tab counts | [impl-13-admin](impl-13-admin.md) |
| 61 Admin Settings | `/settings?tab=global` | match: 1.33 / 1.38 % | [impl-13-admin](impl-13-admin.md) |
| 62 Profile | `/settings/profile` | match: 1.86 / 1.98 % | [impl-13-admin](impl-13-admin.md) |
| 55a Migration · Review and run | `/migration`, step 3 | match: 3.53 / 5.92 %; writable source, acknowledgement and typed confirmation recorded | [impl-13-admin](impl-13-admin.md) |
| 55b Migration · Job status | `/migration`, step 4 | match: 2.51 / 2.77 %; 0102 PG17 gate in CI | [impl-13-admin](impl-13-admin.md) |
| 60a AI Providers · Add provider | `/ai-providers` → Add provider | match: 4.24 / 3.08 %; Provider, Connection, Models steps; default endpoint; tested models added on create | [impl-13-admin](impl-13-admin.md) |
| 60b AI Providers · SQL AI functions | `/ai-providers`, SQL AI functions tab | match: 3.68 / 3.99 %; one row per function, metered Calls · 7 d, Enabled switch; aliases listed below | [impl-13-admin](impl-13-admin.md) |
| 60c AI Providers · Model list | Default assistant model select open | match: 3.10 / 3.46 % | [impl-13-admin](impl-13-admin.md) |
| 60d AI Providers · Provider key | provider row → drawer | match: 2.46 / 2.55 %; usage scopes per owner decision, migration 0103 | [impl-13-admin](impl-13-admin.md) |
| 61a Admin Settings · Session | `/settings`, Session tab | match: 1.66 / 1.97 % | [impl-13-admin](impl-13-admin.md) |
| 61b Admin Settings · Edit variable | Global → query_timeout → Edit value | match: 3.12 / 3.94 % | [impl-13-admin](impl-13-admin.md) |
| 62a Profile · Change password | `/settings/profile`, Security → Change password | match: 3.28 / 2.78 %; 12 characters with a number, history at W5 | [impl-13-admin](impl-13-admin.md) |
| 62b Profile · Sign out of other sessions | Security tab, session list | match: 2.19 / 2.11 %; Console sessions only | [impl-13-admin](impl-13-admin.md) |

## 14 LakeStudio · Chat and Capabilities

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| Row · Chat | board caption | n/a | [responsive-lakestudio](responsive-lakestudio.md) |
| M1 Phone · Chat · Welcome | 390, Chat history › New chat | match: 4.25 / 4.30 % (r12) | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| M2 Phone · Chat · Answer | 390, thread t1 with the L5 answer (L5=1), scrolled to its start | fixed · 13.04 / 12.91 % (the L5 fixture now draws the chart; 11.67 before). Built: Jump to latest, two KPI tiles per row, no composer note, the 44 px brain "Thought for" row, deltas in points and red for a rise (decision B), inline chart (decision A). Left: header ⋯ (the recorded M6 deviation: Rename and Delete have no other path on a phone), the frame's phone status bar, 3 KPI tiles against 4 (fixture) |
| M3 Phone · Chat · Attach sheet | 390, thread › Attach | fixed (2026-12-07, owner decision: build From a stage): four 60 px rows on the frame's 64 px pitch, header and rows within 1 px of the sheet top, light and dark; From a stage names the stages the role can read. Left: the note is one line (recorded decision) and the browser draws no home indicator | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| M4 Phone · Chat · @ mention sheet | 390, type `@fin` | match: 6.09 / 6.76 % (harness data) | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| M5 Phone · Chat · Chats | 390, Chat history | match: 6.90 / 6.79 % (harness dates) | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| M6 Tablet · Chat beside an artifact | 820, thread t1 with the Refunds by courier sheet open | match: 4.09 / 6.19 %; read-only sheet table beside the chat, Full screen to edit; recorded deviations in the report | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| L1 Welcome | `/studio?agent=revenue`, New chat after a role switch | match: 1.58 / 1.69 % | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| L2 Mention data with @ | thread t5, type `@fin` | match: 2.25 / 2.30 % | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| L2b Use a skill with / | Weekly sales memo thread, type `/` | match: 2.31 / 2.36 %; keeps "Loaded" (design differs between frames) | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| L3 Drop files to add | drag files over a thread | match: 2.97 / 2.95 % | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| L3b Files attached | thread t6, four files: two ready, one reading, one over the limit | match: 2.91 / 3.29 %; Reading card with progress and "Over 2 MB · not added" card built (the limit is 2 MB, the frame says 20 MB) | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| L4 Thinking | live run held mid-way (SCEN=L4) | match: 2.61 / 2.66 % | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| L5 Interactive answer | stored OpenUI answer (L5=1) | fixed · 6.74 / 7.35 % (from 10.05 / 10.37). Owner decisions 2026-12-06: (A) inside a chat answer the chart is drawn inline at 128 px without a card and the table has no title bar; (B) Metric takes `delta_unit` "points" and `better` "down" (layout language, server check, prompt contract, docs, tests). Built: one-line what-if, Status badges, no filter on ten rows or fewer, a 142 px map beside a table; follow-ups are kept through the event journal. Memory: accepted deviation, follow-up L5-MEM. Left, fixture or scroll only: one chart series without legend or annotation, no projected-rate row, the source line, the "Interactive answer" heading shifts the page 25 px against the frame's scroll position |
| L6 Spec · Interactive answer layout | spec board | n/a | [studio-chat-news](studio-chat-news.md) |
| L7 Approve a read-only step | — | owner decision: agents act without asking | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| L7b Approve a step that changes data | — | owner decision: agents act without asking | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| L8 Agent asks before continuing | streamed run waiting on a question | match: 1.37 / 1.42 % | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| L8b Research plan | not built | keputusan owner: tetap otonom (Studio runs research without a plan to approve) | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| L9 Errors and recovery | stopped run with a denied table (L9=1) | match: 3.88 / 4.84 %; access-denied card built from Ranger (Switch to FINANCE); no Request access (no access-request workflow); no retry line or cancelled card in stored steps | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| L10 Artifact panel open | thread t2 with the Q4 deck open (L10=1) | n/a (owner decision 2026-12-06, option 1: superseded by the newer AR frames; an artifact opened from chat uses the same 880 px editor) · 4.56 / 5.70 % | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| C1 Skills | `/studio?view=capabilities` | match: 1.09 / 1.18 % | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| C1b Delete skill | row menu › Delete | match: 0.87 / 1.01 % | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| C2 Upload a skill | Capabilities › Upload a skill, SKILL.md | match: 2.11 / 2.18 % | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| C3 MCP Connectors | MCP Connectors tab | match: 2.09 / 2.28 % | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| C4 Memory | Memory tab, row menu | match: 1.98 / 2.04 % | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| C4b Clear all memory | Memory tab › Clear all memory | match: 1.82 / 1.90 % | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| L11 Account menu | sidebar account › Role (hover) | match: 2.05 / 2.26 % | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| F1 My files | — | other group (16) | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| F1b My files, empty | — | other group (16) | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| F2 File preview | — | other group (16) | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| F3 File menu | — | other group (16) | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| F3b Delete files | — | other group (16) | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| F4 Attach from My files | composer › Attach | fixed (2026-12-07): From a stage added; menu 236×96, radius 10, padding 4, 28 px rows on a 29 px pitch, 14 px icons, as the frame, light and dark | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| F4b Pick from My files | Attach › From My files, two picked | match: 2.79 / 2.93 % | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| F4c Attached from My files | after Attach in the picker | match: 1.65 / 1.75 % | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |

## 15 LakeStudio · News

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| Row · News | board caption | n/a | [responsive-lakestudio](responsive-lakestudio.md) |
| M7 Phone · News · Front page | 390, `?view=news` | match | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| M8 Phone · News · Reading a story | 390, `?story=s1` | match | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| M9 Tablet · News · Front page | 820, `?view=news` | match: Agent/Dataviz switch removed (owner decision); bell and search where the frame draws them | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| N1 Front page | `/studio?view=news` | match | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| N2 Mid page, desks in columns | front page scrolled to Sales | match | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| N3 Reading a story | `?view=news&story=<id>` | match | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| N4a Hovering a number | story, hover a highlighted figure | match | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| N4c Selecting text | story, select text | match | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| N4b Live update while reading | front page, newer pressing | match | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| N5 Monitor alerts desk | `?view=news&desk=alerts&item=<id>` | match | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| N6a Choosing an edition | edition button › calendar | match | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |
| N6b End of edition and your desks | front page end › Your desks | match | [impl-14-15-studio-chat](impl-14-15-studio-chat.md) |

## 16 LakeStudio · Artifacts and My files

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| Row · Artifacts and files | board caption | n/a | [responsive-lakestudio](responsive-lakestudio.md) |
| M17 Phone · Artifacts · Gallery | 390, `?view=artifacts` | fixed · 3.75 / 4.08 | [impl-16-artifacts-core](impl-16-artifacts-core.md) |
| M18 Phone · Artifacts · Sheet viewer | 390, open a sheet | fixed · 6.53 / 6.59 | [impl-16-artifacts-core](impl-16-artifacts-core.md) |
| M19 Phone · Artifacts · Mark an area (touch and hold) | 390, hold a row, drag | fixed · 9.15 / 9.03 | [impl-16-artifacts-core](impl-16-artifacts-core.md) |
| M20 Phone · Artifacts · Ask Astro about this area | M19 › Ask Astro | fixed · 8.27 / 8.56 | [impl-16-artifacts-core](impl-16-artifacts-core.md) |
| M21 Phone · Artifacts · Share sheet | 390, Share | n/a (accepted deviation: no name directory for ordinary users; principal shown, access level in the role column; names are a W5 follow-up through the Nova user store) · 10.80 / 11.48 | [impl-16-artifacts-core](impl-16-artifacts-core.md) |
| AR0 Collaboration with Astro · spec | — | n/a | [studio-artifacts-dash](studio-artifacts-dash.md) |
| AR1 LakeStudio · Artifacts | `/studio?view=artifacts` | n/a (accepted deviation: runs are recorded only when they finish, so the list has no live state to show) · 1.97 / 2.30 | [impl-16-artifacts-core](impl-16-artifacts-core.md) |
| AR2 Sheet, Astro filling a column | panel, pending changes | match | [impl-16-artifact-editors](impl-16-artifact-editors.md) |
| AR3 Doc, tracked changes | panel | n/a (accepted deviation: chart options the native-dataviz engine lacks) | [impl-16-artifact-editors](impl-16-artifact-editors.md) |
| AR4 Slides, Astro moving a chart | panel | n/a (accepted deviation: chart engine options) | [impl-16-artifact-editors](impl-16-artifact-editors.md) |
| AR5 Canvas, Astro rewriting a section | panel | n/a (accepted deviation: chart engine options) | [impl-16-artifact-editors](impl-16-artifact-editors.md) |
| AR5b Canvas, Code tab | panel › Code | match | [impl-16-artifact-editors](impl-16-artifact-editors.md) |
| AR6 Whiteboard, Astro drawing | panel | fixed | [impl-16-artifact-editors](impl-16-artifact-editors.md) |
| AR7 Chart designer, Astro changing colour | panel | fixed | [impl-16-artifact-editors](impl-16-artifact-editors.md) |
| AR8 Review Astro’s changes | More › Review changes | fixed | [impl-16-artifacts-core](impl-16-artifacts-core.md) |
| AR8b Version history | version chip › a version | fixed | [impl-16-artifacts-core](impl-16-artifacts-core.md) |
| AR9 Region edit · Sheet, marking an area | drag an area | match | [impl-16-artifact-editors](impl-16-artifact-editors.md) |
| AR9b Region edit · ask about this area | release the area | match | [impl-16-artifact-editors](impl-16-artifact-editors.md) |
| AR9c Region edit · right-click on a selection | right-click | fixed · 7.19 / 9.06 | [impl-16-artifacts-core](impl-16-artifacts-core.md) |
| AR9d Region edit · Slides, mention | slides area, @ | fixed · 6.42 / 7.28 (page route; no Agents section in one-agent Studio) | [impl-16-artifact-editors](impl-16-artifact-editors.md) |
| AR9e Region edit · Whiteboard | whiteboard area | fixed | [impl-16-artifact-editors](impl-16-artifact-editors.md) |
| AR10 Artifact page · Sheet, full width | `?view=artifacts&artifact=<id>` | match · 3.94 / 4.05 | [impl-16-artifacts-core](impl-16-artifacts-core.md) |
| AR10b Edit with AI · new chat with the artifact | Edit with AI | fixed | [impl-16-artifacts-core](impl-16-artifacts-core.md) |
| AR10c Artifact page · Share | page › Share | n/a (accepted deviation, as M21) · 6.74 / 4.59 | [impl-16-artifacts-core](impl-16-artifacts-core.md) |
| AR10d Artifact page · View only | viewer | fixed · 3.99 / 4.10 | [impl-16-artifacts-core](impl-16-artifacts-core.md) |

## 17 LakeStudio · Dashboards

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| Row · Dashboards | board caption | n/a | [responsive-lakestudio](responsive-lakestudio.md) |
| M10 Phone · Dashboards · List with Favorites | 390, `?tab=dataviz` | fixed · 7.21 / 10.69 (2026-12-06: Astro row hidden on phones; dark thumbnails D7) | [dashboards-view](dashboards-view.md) |
| M11 Phone · Dashboards · Phone layout | 390, open Retail performance | fixed · 20.70 / 75.12, chip row 9.66 / 14.23 (2026-12-06: "Filters (N)" counts the page's filters, as the frame; the row sits 3 px higher; left: mock content; dark D7) | [dashboards-view](dashboards-view.md) |
| M12 Phone · Dashboards · Shapes in the phone layout | 390, shapes on the page | match (note) | [dashboards-build](dashboards-build.md) |
| M13 Phone · Dashboards · Filters sheet | 390, Filters | match (note) | [dashboards-build](dashboards-build.md) |
| M14 Phone · Dashboards · Drill to detail | 390, tap a bar | match | [dashboards-build](dashboards-build.md) |
| M15 Tablet · Dashboards · Two-column reflow | 820, open Retail performance | fixed · 12.97 / 49.77 (iPad status bar, banner and mock content; dark D7; see AUDIT.md) | [dashboards-view](dashboards-view.md) |
| M16 Tablet · Dashboards · Phone layout editor | 820, Edit › Phone | match | [dashboards-build](dashboards-build.md) |
| D1 Home with favorites | `/studio?tab=dataviz` | fixed | [dashboards-view](dashboards-view.md) |
| D1b Home, no favorites yet | same, nothing starred | fixed | [dashboards-view](dashboards-view.md) |
| D2 View, cross-filtered | open "Retail performance" | fixed | [dashboards-view](dashboards-view.md) |
| D3 Edit, free layout | Edit, then Layers, select Weekly net revenue (DASH, FILT, PRES) | fixed · 15.11 / 19.63 (from 15.29 / 23.24). Owner decisions 2026-12-06: (C) the newer D14 Style/Text/Rules pane supersedes D3's Build/Format/Data pane; (D) editing opens the page at 100 % and scrolls, with Fit the page as an option, and viewing still fits. Presence avatars and pointers show with a second editor; layers follow D12e. Left, fixture only: the frame's header shape, map, stickers and icons, and its scroll to the selected card |
| D4 Build a visual | Edit, then Chart | match | [dashboards-build](dashboards-build.md) |
| D5 Calculated field, formula | Edit › Calculated field | match | [dashboards-build](dashboards-build.md) |
| D5b Calculated field, describe it | Calculated field › Describe it | match | [dashboards-build](dashboards-build.md) |
| D6 Astro, prompting | dashboard open, Astro | n/a (accepted deviation: the no-approval decision stands) | [dashboards-collab](dashboards-collab.md) |
| D7 Astro, thinking and drafting | Astro run | n/a (accepted deviation: no approval card) | [dashboards-collab](dashboards-collab.md) |
| D8 Astro, applied for review | after an Astro change | n/a (accepted deviation; follow-up: a reviewable Astro change) | [dashboards-collab](dashboards-collab.md) |
| D9 Visual menu, tooltip page, drill through | a visual’s `…` | fixed · 16.26 / 32.20 (2026-12-06: hover bar sparkles, funnel (Filters on this visual), maximize (focus mode) and ⋯, kept open with its menu. Items show only where they act: Drill down/through need drill targets, Duplicate/Bring to front are edit-only although the frame draws them in view. Left: mock content; dark D7) | [dashboards-widgets](dashboards-widgets.md) |
| D10 Publish changes | Publish | n/a (accepted deviations: every difference left is a recorded decision) · 24.39 / 14.58 whole, dialog 5.69 / 5.82 (2026-12-06: version chain 14 → 15 with four changes; dialog geometry matches. Left: "Shared with 2 roles" (D11 roles only), the Notify caption and disabled Preview as role (decision 7); behind it, the D3 editor) | [dashboards-collab](dashboards-collab.md) |
| D10b Version history | Version history | n/a (accepted deviations: every difference left is a recorded decision) · 11.98 / 19.23 whole, drawer 5.17 / 6.78 (2026-12-06: each saved version is titled by what it changed against the one before. Left: "Proposed by Astro · accepted/undone" titles are the approval flow D6–D8 removed (ours: "Drafted by Astro, saved by"); "Shared with 3 people and 2 roles" is D11; Restore stays disabled on the current draft) | [dashboards-collab](dashboards-collab.md) |
| D11 Share with people and roles | Share | n/a (accepted deviation: roles-only sharing decision stands) | [dashboards-collab](dashboards-collab.md) |
| D12 Insert shapes, icons and images | Edit, then Shape | match | [dashboards-build](dashboards-build.md) |
| D12b Block arrow selected | select a block arrow | fixed | [dashboards-canvas](dashboards-canvas.md) |
| D12c Dragging a shape over cards | drag a shape | fixed | [dashboards-canvas](dashboards-canvas.md) |
| D12d Shape menu, order | right-click a shape | fixed | [dashboards-canvas](dashboards-canvas.md) |
| D12e Layers and order | Layers tab | fixed | [dashboards-canvas](dashboards-canvas.md) |
| D13 Connector arrow between cards | Arrange › Connect with a line | fixed | [dashboards-canvas](dashboards-canvas.md) |
| D14 Style and conditional formatting | Edit chart › Format | match | [dashboards-build](dashboards-build.md) |
| D15 Filters, sync and cross-filter | Edit filters | match | [dashboards-build](dashboards-build.md) |
| D16 Drill to detail, City › Store › Day | click a mark | fixed | [dashboards-view](dashboards-view.md) |
| D17 Bookmarks, show and hide groups, toggle button | Bookmarks | fixed | [dashboards-view](dashboards-view.md) |
| D18 Tooltip page and what-if parameter | Parameters | match | [dashboards-build](dashboards-build.md) |
