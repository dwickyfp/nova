# LakeSpace frames grouped by product page

Every one of the 398 design frames, grouped by the page or app area it belongs to. Each group lists the frame, the route or state that draws it, its status after the audit round of 2026-12-01 and the area report with the measured differences. Use this as the work list: a page is done only when every frame in its group is `match` or `fixed`, or has a recorded owner decision.

| Group | Frames | match | fixed | partial | not built | n/a |
| --- | --- | --- | --- | --- | --- | --- |
| 00 Design system | 49 | 18 | 13 | 2 | 0 | 16 |
| 01 Shell and global | 23 | 1 | 4 | 5 | 4 | 9 |
| 02 Home | 9 | 0 | 1 | 6 | 2 | 0 |
| 03 Data · Database Explorer | 28 | 0 | 1 | 21 | 6 | 0 |
| 04 Data · Connections, Stages, Functions, Files | 14 | 0 | 1 | 10 | 3 | 0 |
| 05 Workspaces · SQL, explorer and sharing | 24 | 0 | 5 | 15 | 4 | 0 |
| 06 Workspaces · Notebook | 6 | 0 | 3 | 3 | 0 | 0 |
| 07 Astro panel | 20 | 2 | 3 | 11 | 3 | 1 |
| 08 Intelligence · Agents, tools, skills, debugging | 26 | 0 | 0 | 19 | 7 | 0 |
| 09 Intelligence · Semantics and ontology | 17 | 0 | 0 | 10 | 7 | 0 |
| 10 Intelligence · AI Search, ML and Feature Store | 10 | 0 | 0 | 7 | 3 | 0 |
| 11 Access | 23 | 2 | 1 | 19 | 1 | 0 |
| 12 Operations · Tasks and Monitor | 28 | 0 | 0 | 24 | 4 | 0 |
| 13 Admin | 13 | 0 | 1 | 10 | 2 | 0 |
| 14 LakeStudio · Chat and Capabilities | 36 | 0 | 0 | 19 | 15 | 2 |
| 15 LakeStudio · News | 13 | 0 | 0 | 8 | 4 | 1 |
| 16 LakeStudio · Artifacts and My files | 26 | 0 | 0 | 0 | 24 | 2 |
| 17 LakeStudio · Dashboards | 33 | 0 | 0 | 25 | 7 | 1 |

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
| Icon tile | kits `IconTile` | n/a | [components](components.md) |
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
| Metric card | `ui/metric-card.tsx` | partial | [components](components.md) |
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
| Patterns | harness: metric row, section header, list rows, data table | partial | [components](components.md) |

## 01 Shell and global

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| S1 Shell · Notifications | `/monitoring/ai`, bell popover | not built | [ops-admin-shell-states](ops-admin-shell-states.md) |
| S2 Shell · Collapsed sidebar | `/monitoring/queries`, `sidebar_state=false`, hover Studio | fixed | [ops-admin-shell-states](ops-admin-shell-states.md) |
| S3 Shell · Section flyout | `/monitoring/queries`, collapsed, click Monitor | fixed | [ops-admin-shell-states](ops-admin-shell-states.md) |
| S4 Shell · Sidebar for ANALYST | `/` as ANALYST | not built | [ops-admin-shell-states](ops-admin-shell-states.md) |
| S5 Shell · Customize sidebar | account menu → Customize sidebar | not built | [ops-admin-shell-states](ops-admin-shell-states.md) |
| 00 Sign in | `/sign-in` | match | [ops-admin-shell-states](ops-admin-shell-states.md) |
| 70 Docs · Article | `/docs/data/stages` | fixed | [ops-admin-shell-states](ops-admin-shell-states.md) |
| 80 Command menu | ⌘K, type "orders" | partial | [ops-admin-shell-states](ops-admin-shell-states.md) |
| 81 Dialogs | reference sheet | n/a | [ops-admin-shell-states](ops-admin-shell-states.md) |
| 82 Account menu · Astro | account card → Switch role | fixed | [ops-admin-shell-states](ops-admin-shell-states.md) |
| 83 States · Empty, loading, error | Ops error state (AI Monitoring, API down) | partial | [ops-admin-shell-states](ops-admin-shell-states.md) |
| Row · Home: the same page at four widths | — | n/a | [responsive-lakespace](responsive-lakespace.md) |
| Row · Data on the go | — | n/a | [responsive-lakespace](responsive-lakespace.md) |
| Row · SQL on phone and tablet | — | n/a | [responsive-lakespace](responsive-lakespace.md) |
| Row · Astro | — | n/a | [responsive-lakespace](responsive-lakespace.md) |
| Row · Monitor and govern | — | n/a | [responsive-lakespace](responsive-lakespace.md) |
| P12 Phone · Menu | Menu tab | partial | [responsive-lakespace](responsive-lakespace.md) |
| P12b Phone · Switch role sheet | role pill | partial | [responsive-lakespace](responsive-lakespace.md) |
| Row · Responsive rules | — | n/a | [responsive-lakespace](responsive-lakespace.md) |
| R0 Responsive rules | — | n/a | [responsive-lakespace](responsive-lakespace.md) |
| Row · More | board caption | n/a | [responsive-lakestudio](responsive-lakestudio.md) |
| M24 Phone · More | 390, drawer → account | not built | [responsive-lakestudio](responsive-lakestudio.md) |
| M25 Phone · More · Switch role | 390, role pill | partial | [responsive-lakestudio](responsive-lakestudio.md) |

## 02 Home

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| 01 Home | `/` | partial | [home-data-screens](home-data-screens.md) |
| 01a Home · New menu | `/` → New query | fixed | [home-data-states](home-data-states.md) |
| 01b Home · Customize | — | not built | [home-data-states](home-data-states.md) |
| 01c Home · Recent work · Queries | `/` → Recent work tab Queries | partial | [home-data-states](home-data-states.md) |
| 01d Home · Metric card menu | `/` → Figure options ⋯ | partial | [home-data-states](home-data-states.md) |
| 01e Home · Pin an item | — | not built | [home-data-states](home-data-states.md) |
| P1 Phone · Home | `/` 390×844 | partial | [responsive-lakespace](responsive-lakespace.md) |
| P1b Phone · Home, scrolled | `/` scrolled 700 | partial | [responsive-lakespace](responsive-lakespace.md) |
| T1 Tablet · Home | `/` 820×1180 | partial | [responsive-lakespace](responsive-lakespace.md) |

## 03 Data · Database Explorer

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| 04 Database Explorer · Table insights | sales_db › Tables › orders | partial | [home-data-screens](home-data-screens.md) |
| 04h Database Explorer · Schema overview | sales_db | partial | [home-data-screens](home-data-screens.md) |
| 04r Database Explorer · Tables in a schema | sales_db › Tables | partial | [home-data-screens](home-data-screens.md) |
| 04j Database Explorer · View | sales_db › Views › v_revenue_daily | partial | [home-data-screens](home-data-screens.md) |
| 04k Database Explorer · Materialized view | Materialized views › mv_weekly_revenue | partial | [home-data-screens](home-data-screens.md) |
| 04l Database Explorer · Stream | — | not built | [home-data-screens](home-data-screens.md) |
| 04m Database Explorer · Pipe | Pipes › orders_pipe | partial | [home-data-screens](home-data-screens.md) |
| 04n Database Explorer · Routine load | — | not built | [home-data-screens](home-data-screens.md) |
| 04o Database Explorer · Task | Tasks › daily_revenue_rollup | partial | [home-data-screens](home-data-screens.md) |
| 04p Database Explorer · Function | Functions › net_revenue | partial | [home-data-screens](home-data-screens.md) |
| 04q Database Explorer · Semantic view | Semantic views › sales_analytics | partial | [home-data-screens](home-data-screens.md) |
| 04i Database Explorer · External catalog | snowflake_prod | partial | [home-data-screens](home-data-screens.md) |
| 06 Database Explorer · Stage files | Stages › raw_stage | partial | [home-data-screens](home-data-screens.md) |
| 07 Database Explorer · Functions | sales_db › Functions | partial | [home-data-screens](home-data-screens.md) |
| 04a Database Explorer · Columns | `/database-explorer` → orders → Columns | partial | [home-data-states](home-data-states.md) |
| 04b Database Explorer · Preview | orders → Data preview | partial | [home-data-states](home-data-states.md) |
| 04c Database Explorer · Lineage | — | not built | [home-data-states](home-data-states.md) |
| 04d Database Explorer · Access | — | not built | [home-data-states](home-data-states.md) |
| 04e Database Explorer · DDL | orders → DDL | fixed | [home-data-states](home-data-states.md) |
| 04f Database Explorer · Table right-click menu | right-click orders | partial | [home-data-states](home-data-states.md) |
| 04g Database Explorer · Drop table | — | not built | [home-data-states](home-data-states.md) |
| P2 Phone · Database Explorer | `/database-explorer` → sales_db | partial | [responsive-lakespace](responsive-lakespace.md) |
| P3 Phone · Table, Columns | → orders → Columns | partial | [responsive-lakespace](responsive-lakespace.md) |
| P4 Phone · Table, Data preview | → orders → Data preview | partial | [responsive-lakespace](responsive-lakespace.md) |
| P5 Phone · SQL file, read and run | `/workspaces` 390×844 | partial | [responsive-lakespace](responsive-lakespace.md) |
| P6 Phone · Long-press a selection | — | not built | [responsive-lakespace](responsive-lakespace.md) |
| P7 Phone · Run all, results | `/workspaces` → Run | partial | [responsive-lakespace](responsive-lakespace.md) |
| T2 Tablet · Database Explorer | `/database-explorer` → orders, 820×1180 | partial | [responsive-lakespace](responsive-lakespace.md) |

## 04 Data · Connections, Stages, Functions, Files

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| 05 Connections | `/connections` | partial | [home-data-screens](home-data-screens.md) |
| 08 Tasks | `/tasks` | partial | [home-data-screens](home-data-screens.md) |
| 09 Task · Run graph | `/tasks/daily_revenue_rollup` | partial | [home-data-screens](home-data-screens.md) |
| 05a Connections · New connection · Type | `/connections` → New connection | partial | [home-data-states](home-data-states.md) |
| 05b Connections · New connection · Details | → Snowflake → Continue | partial | [home-data-states](home-data-states.md) |
| 05c Connections · Row menu | Actions for snowflake_prod | fixed | [home-data-states](home-data-states.md) |
| 05d Connections · Connection detail | Open snowflake_prod | partial | [home-data-states](home-data-states.md) |
| 06a Stages · Upload files | `/stages` → @raw_stage → Upload | partial | [home-data-states](home-data-states.md) |
| 06b Stages · File menu | Actions for orders_2026_11.csv | partial | [home-data-states](home-data-states.md) |
| 06c Stages · Create stage | Create stage | partial | [home-data-states](home-data-states.md) |
| 07a Database Explorer · Functions, AI tab | `/functions` | not built | [home-data-states](home-data-states.md) |
| 07b Functions · New function | New function | partial | [home-data-states](home-data-states.md) |
| M22 Phone · My files | — | not built | [responsive-lakestudio](responsive-lakestudio.md) |
| M23 Phone · My files · File page | — | not built | [responsive-lakestudio](responsive-lakestudio.md) |

## 05 Workspaces · SQL, explorer and sharing

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| 02 Workspaces · SQL editor | `/workspaces`, run | partial | [home-data-screens](home-data-screens.md) |
| 02b Workspaces · Astro edit review | Astro rewrite proposal | partial | [home-data-screens](home-data-screens.md) |
| 02c Workspaces · Switch workspace | workspace switcher open | partial | [home-data-screens](home-data-screens.md) |
| 02d Workspaces · Create workspace | switcher, then Create workspace | partial | [home-data-screens](home-data-screens.md) |
| 02e Workspaces · Rename tab | tab ⋮ | fixed | [home-data-screens](home-data-screens.md) |
| 02f Workspaces · Tab menu | right-click at (800, 82) | partial | [home-data-screens](home-data-screens.md) |
| 02g Shared workspace · Edit history | file history | partial | [home-data-screens](home-data-screens.md) |
| 02h Workspaces · Results chart | run, Chart | partial | [home-data-screens](home-data-screens.md) |
| 03 Workspaces · Notebook | `/workspaces`, notebook file | partial | [home-data-screens](home-data-screens.md) |
| 02i Workspaces · Run options | `/workspaces` → More ways to run | fixed | [home-data-states](home-data-states.md) |
| 02j Workspaces · Database picker | `/workspaces` → Database: … | fixed | [home-data-states](home-data-states.md) |
| 02k Workspaces · File menu | `/workspaces` → File menu ⋯ | partial | [home-data-states](home-data-states.md) |
| 02l Workspaces · Add new | `/workspaces` → Add new | partial | [home-data-states](home-data-states.md) |
| 02m Workspaces · File right-click menu | `/workspaces` → right-click margin_by_plan.sql | fixed | [home-data-states](home-data-states.md) |
| 02n Workspaces · Query details | `/workspaces` → run → Query details | partial | [home-data-states](home-data-states.md) |
| 02o Workspaces · Query running | `/workspaces` → run (60 s mock) | fixed | [home-data-states](home-data-states.md) |
| 02p Workspaces · Query error | `/workspaces` → run with engine error | partial | [home-data-states](home-data-states.md) |
| 02q Workspaces · Result column menu | `/workspaces` → run → Options for REVENUE | partial | [home-data-states](home-data-states.md) |
| 02r Workspaces · Autocomplete | `/workspaces` → `JOIN sales_db.re` + Ctrl+Space | partial | [home-data-states](home-data-states.md) |
| T3 Tablet · SQL editor with the file drawer | `/workspaces` 820×1180 | partial | [responsive-lakespace](responsive-lakespace.md) |
| 02s Workspaces · Split editors | `/workspaces`, two editor groups | not built | [workspace-astro](workspace-astro.md) |
| 02t Workspaces · Resize split | splitter drag | not built | [workspace-astro](workspace-astro.md) |
| 02u Workspaces · Drag a tab to split | tab drag over editor | not built | [workspace-astro](workspace-astro.md) |
| 02v Workspaces · Split down and editor menu | split down + tab menu | not built | [workspace-astro](workspace-astro.md) |

## 06 Workspaces · Notebook

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| 03a Notebook · Cell menu | `/workspaces` churn_features.ipynb → Cell actions | fixed | [home-data-states](home-data-states.md) |
| 03b Notebook · Insert cell | churn_features.ipynb → Add cell | fixed | [home-data-states](home-data-states.md) |
| 03c Notebook · Kernel and packages | churn_features.ipynb → Runtime: … | partial | [home-data-states](home-data-states.md) |
| 03d Notebook · Notebook menu | churn_features.ipynb → Notebook menu ⋯ | fixed | [home-data-states](home-data-states.md) |
| 02y Workspaces · Run all, running | Run all on a 5-statement script, statement 3 hangs | partial | [workspace-astro](workspace-astro.md) |
| 02z Workspaces · Run all, results and a failed statement | Run all with statement 3 failing | partial | [workspace-astro](workspace-astro.md) |

## 07 Astro panel

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| P8 Phone · Astro, thinking and tools | Astro tab | partial | [responsive-lakespace](responsive-lakespace.md) |
| P8b Phone · Astro, answer | — | partial | [responsive-lakespace](responsive-lakespace.md) |
| P9 Phone · Astro, approval sheet | — | not built | [responsive-lakespace](responsive-lakespace.md) |
| T4 Tablet · Astro panel over the editor | `/workspaces` → Ask Astro, 820×1180 | partial | [responsive-lakespace](responsive-lakespace.md) |
| 02w Workspaces · Ask Astro on a selection | `/workspaces`, lines 2–6 selected, right-click | partial | [workspace-astro](workspace-astro.md) |
| 02x Workspaces · Selection attached to Astro | toolbar "Ask Astro about this query" with a selection | fixed | [workspace-astro](workspace-astro.md) |
| 02xb Workspaces · Selection chip preview | hover on chip | not built | [workspace-astro](workspace-astro.md) |
| A1 Astro · Welcome | `/workspaces`, Astro open, new chat | fixed | [workspace-astro](workspace-astro.md) |
| A2 Astro · Thinking, live preview | turn with a live `thinking` event | partial | [workspace-astro](workspace-astro.md) |
| A2b Astro · Thought, opened, answer streaming | finished thinking, two tools, streaming text | partial | [workspace-astro](workspace-astro.md) |
| A3 Astro · Tool calls | three tool calls (done, done, running) | partial | [workspace-astro](workspace-astro.md) |
| A3b Astro · Approval, failed and denied | failed, pending approval, denied | partial | [workspace-astro](workspace-astro.md) |
| A4 Astro · Answer with SQL | answer with SQL, source, follow-ups | partial | [workspace-astro](workspace-astro.md) |
| A5 Astro · Failed statement | code card Run → engine error | match | [workspace-astro](workspace-astro.md) |
| A5b Astro · Confirm SQL execution | code card Run on a DELETE | partial | [workspace-astro](workspace-astro.md) |
| A6 Astro · Chat history | header History open | match | [workspace-astro](workspace-astro.md) |
| A6b Astro · Model picker | composer Model picker open | fixed | [workspace-astro](workspace-astro.md) |
| A6c Astro · Approval mode | composer Approval mode picker | not built | [workspace-astro](workspace-astro.md) |
| A7 Astro · Writing a longer question | 4-line draft | partial | [workspace-astro](workspace-astro.md) |
| A8 Astro · Components | component board | n/a | [workspace-astro](workspace-astro.md) |

## 08 Intelligence · Agents, tools, skills, debugging

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| 10 Agents | `/agents` | partial | [intelligence-screens](intelligence-screens.md) |
| 11 Agent · Configuration | `/agents/a1`, Configuration tab | partial | [intelligence-screens](intelligence-screens.md) |
| 12 Skills | `/agents/skills` | partial | [intelligence-screens](intelligence-screens.md) |
| 13 Tools · MCP servers | `/agents/tools`, MCP servers tab | partial | [intelligence-screens](intelligence-screens.md) |
| 17 AI Search | `/ai-search` | partial | [intelligence-screens](intelligence-screens.md) |
| O1 Conversations | `/agents/a1`, Observability tab | partial | [intelligence-screens](intelligence-screens.md) |
| O2 Trace, planning step | Observability, open a conversation, select LLM planning | partial | [intelligence-screens](intelligence-screens.md) |
| O3 Trace, failed step | Conversation with a failed tool step | partial | [intelligence-screens](intelligence-screens.md) |
| O3b Trace, guard refusal | Conversation with a guard block, guard step selected | partial | [intelligence-screens](intelligence-screens.md) |
| O4 Trace, search in trace | — | not built | [intelligence-screens](intelligence-screens.md) |
| O5 Conversation, full view | — | not built | [intelligence-screens](intelligence-screens.md) |
| 10a Agents · New agent | `/agents` › New agent | partial | [intelligence-states](intelligence-states.md) |
| 10b Agents · Templates | Templates dialog | not built | [intelligence-states](intelligence-states.md) |
| 10c Agents · Sort menu | `/agents` › Sort | partial | [intelligence-states](intelligence-states.md) |
| 10d Agents · Row menu | `/agents` › row ⋯ | partial | [intelligence-states](intelligence-states.md) |
| 11a Agent · Data | `/agents/a1` › Configuration › Resources | partial | [intelligence-states](intelligence-states.md) |
| 11b Agent · Tools | Configuration › Tools | partial | [intelligence-states](intelligence-states.md) |
| 11c Agent · Evaluations | Improve tab | partial | [intelligence-states](intelligence-states.md) |
| 11d Agent · Usage | Observability tab | partial | [intelligence-states](intelligence-states.md) |
| 11e Agent · Model list | Configuration › Instructions › Model | partial | [intelligence-states](intelligence-states.md) |
| 11f Agent · Test agent | Test agent drawer | not built | [intelligence-states](intelligence-states.md) |
| 12a Skills · Import | Import dialog | not built | [intelligence-states](intelligence-states.md) |
| 12b Skills · New skill | `/agents/skills` › New skill | partial | [intelligence-states](intelligence-states.md) |
| 13a Tools · Built-in | Built-in tab | not built | [intelligence-states](intelligence-states.md) |
| 13b Tools · Add MCP server | `/agents/tools` › Add MCP server (ACCOUNTADMIN) | partial | [intelligence-states](intelligence-states.md) |
| 13c Tools · Tool permission | Ask-first popover | not built | [intelligence-states](intelligence-states.md) |

## 09 Intelligence · Semantics and ontology

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| 14 Semantic Views | `/semantic-views` | partial | [intelligence-screens](intelligence-screens.md) |
| 15 Semantic View · Detail | `/semantic-views/sv1` | partial | [intelligence-screens](intelligence-screens.md) |
| 16 Business Ontology | `/business-ontology` | not built | [intelligence-screens](intelligence-screens.md) |
| 14a Semantic Views · New view | New view | not built | [intelligence-states](intelligence-states.md) |
| 15a Semantic View · Dimensions | `/semantic-views/sv1` › Dimensions | partial | [intelligence-states](intelligence-states.md) |
| 15b Semantic View · Relationships | Relationships | partial | [intelligence-states](intelligence-states.md) |
| 15c Semantic View · YAML | Definition tab | partial | [intelligence-states](intelligence-states.md) |
| 15d Semantic View · Versions | Versions | partial | [intelligence-states](intelligence-states.md) |
| 15e Semantic View · Metric preview | Inspector › Preview | partial | [intelligence-states](intelligence-states.md) |
| 15f Semantic View · Metric lineage | Inspector › Lineage | partial | [intelligence-states](intelligence-states.md) |
| 16a Business Ontology · New concept | New concept | partial | [intelligence-states](intelligence-states.md) |
| 16b Business Ontology · Releases | Releases | not built | [intelligence-states](intelligence-states.md) |
| 16c Business Ontology · Relations | Graph inspector › Relations | not built | [intelligence-states](intelligence-states.md) |
| 16d Business Ontology · Data | Graph inspector › Data | not built | [intelligence-states](intelligence-states.md) |
| 16e Business Ontology · Focus on a concept | Focused concept | not built | [intelligence-states](intelligence-states.md) |
| 16f Business Ontology · Hover on a relation | Relation hover card | not built | [intelligence-states](intelligence-states.md) |
| 18a Entities · New entity | `/entities` › New entity | partial | [intelligence-states](intelligence-states.md) |

## 10 Intelligence · AI Search, ML and Feature Store

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| 18 Entities | `/entities` | partial | [intelligence-screens](intelligence-screens.md) |
| 19 Feature Store | `/feature-store` | partial | [intelligence-screens](intelligence-screens.md) |
| 20 ML Models | `/ml-models` | partial | [intelligence-screens](intelligence-screens.md) |
| 17a AI Search · Index picker | Index picker | not built | [intelligence-states](intelligence-states.md) |
| 17b AI Search · New index | `/ai-search` › New index | partial | [intelligence-states](intelligence-states.md) |
| 19a Feature Store · Features | Features tab | not built | [intelligence-states](intelligence-states.md) |
| 19b Feature Store · Materialization | Materialization tab | not built | [intelligence-states](intelligence-states.md) |
| 19c Feature Store · New feature view | New feature view | partial | [intelligence-states](intelligence-states.md) |
| 20a ML Models · Train model | `/ml-models` › Train model | partial | [intelligence-states](intelligence-states.md) |
| 20b ML Models · Model versions | row ⋯ › View versions | partial | [intelligence-states](intelligence-states.md) |

## 11 Access

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| 40 Users | `/users` | partial | [access-ops-admin](access-ops-admin.md) |
| 41 User · Detail | `/users/sara` | partial | [access-ops-admin](access-ops-admin.md) |
| 42 Roles | `/roles` | fixed | [access-ops-admin](access-ops-admin.md) |
| 43 Role · Detail | `/roles/ANALYST` | partial | [access-ops-admin](access-ops-admin.md) |
| 44 Data Access | `/access-control`, first rule selected | partial | [access-ops-admin](access-ops-admin.md) |
| 45 Audit | `/monitoring/audit` | partial | [access-ops-admin](access-ops-admin.md) |
| 40a Users · Create user | Create user | partial | [access-ops-admin](access-ops-admin.md) |
| 40b Users · Row menu | ⋯ on maya | partial | [access-ops-admin](access-ops-admin.md) |
| 40c Users · Filter by default role | Default role chip | match | [access-ops-admin](access-ops-admin.md) |
| 41a User · Reset password | Reset password | partial | [access-ops-admin](access-ops-admin.md) |
| 41b User · Grant role | Grant role | partial | [access-ops-admin](access-ops-admin.md) |
| 41c User · Revoke role | ⋯ on FINANCE_STEWARD › Revoke role | partial | [access-ops-admin](access-ops-admin.md) |
| 42a Roles · Create role | Create role | partial | [access-ops-admin](access-ops-admin.md) |
| 43a Role · Members | Members tab | partial | [access-ops-admin](access-ops-admin.md) |
| 43b Role · Nested roles | Nested roles tab | partial | [access-ops-admin](access-ops-admin.md) |
| 43c Role · Add privilege | Add privilege | partial | [access-ops-admin](access-ops-admin.md) |
| 44a Data Access · Check access | Check access tab | partial | [access-ops-admin](access-ops-admin.md) |
| 44b Data Access · History | History tab | partial | [access-ops-admin](access-ops-admin.md) |
| 44c Data Access · New rule | "Show only some rows" card | partial | [access-ops-admin](access-ops-admin.md) |
| 44d Data Access · Rule preview | Inspector Preview tab | not built | [access-ops-admin](access-ops-admin.md) |
| 45a Audit · Event detail | third row | partial | [access-ops-admin](access-ops-admin.md) |
| 45b Audit · Filter by user | User chip | partial | [access-ops-admin](access-ops-admin.md) |
| 45c Audit · Date range | Period chip | match | [access-ops-admin](access-ops-admin.md) |

## 12 Operations · Tasks and Monitor

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| 50 AI Monitoring | `/monitoring/ai` | partial | [access-ops-admin](access-ops-admin.md) |
| 51 Queries | `/monitoring/queries?tab=running` | partial | [access-ops-admin](access-ops-admin.md) |
| 52 Data Loads | `/monitoring/loads` | partial | [access-ops-admin](access-ops-admin.md) |
| 53 Cluster Monitor | `/monitoring/cluster` | partial | [access-ops-admin](access-ops-admin.md) |
| 54 Production Health | `/monitoring/health` | partial | [access-ops-admin](access-ops-admin.md) |
| 55 Migration | `/migration`, Choose databases step | partial | [access-ops-admin](access-ops-admin.md) |
| 08a Tasks · New task · Schedule | — | not built | [home-data-states](home-data-states.md) |
| 08b Tasks · Templates | — | not built | [home-data-states](home-data-states.md) |
| 08c Tasks · Row menu | Actions for (row 2) | partial | [home-data-states](home-data-states.md) |
| 08d Tasks · Bulk selection | Select row 1 | partial | [home-data-states](home-data-states.md) |
| 08e Tasks · Owner filter | Owner: Any role | partial | [home-data-states](home-data-states.md) |
| 09a Task run graph · Step settings | `/tasks/daily_revenue_rollup` → extract_orders → Settings | partial | [home-data-states](home-data-states.md) |
| 09b Task run graph · Step runs | → extract_orders → Runs | partial | [home-data-states](home-data-states.md) |
| 09c Task run graph · Step failed | failed run → build_revenue_mart → Runs | partial | [home-data-states](home-data-states.md) |
| 50a AI Monitoring · Date range | `/monitoring/ai`, Period select open | partial | [ops-admin-shell-states](ops-admin-shell-states.md) |
| 50b AI Monitoring · Export | `/monitoring/ai`, Export dialog | not built | [ops-admin-shell-states](ops-admin-shell-states.md) |
| 51a Queries · History | `/monitoring/queries?tab=history` | partial | [ops-admin-shell-states](ops-admin-shell-states.md) |
| 51b Queries · Cost | `/monitoring/queries?tab=cost` | partial | [ops-admin-shell-states](ops-admin-shell-states.md) |
| 51c Queries · Autopilot | `/monitoring/queries?tab=autopilot` | partial | [ops-admin-shell-states](ops-admin-shell-states.md) |
| 51d Queries · Query detail | Running row → drawer | partial | [ops-admin-shell-states](ops-admin-shell-states.md) |
| 51e Queries · Stop query | Running → Stop | partial | [ops-admin-shell-states](ops-admin-shell-states.md) |
| 52a Data Loads · Load detail | `/monitoring/loads`, open a load | partial | [ops-admin-shell-states](ops-admin-shell-states.md) |
| 53a Cluster Monitor · Node detail | `/monitoring/cluster`, open a backend | partial | [ops-admin-shell-states](ops-admin-shell-states.md) |
| 54a Production Health · Edit alert rule | `/monitoring/health`, edit a rule | not built | [ops-admin-shell-states](ops-admin-shell-states.md) |
| P10 Phone · Production Health | `/monitoring/health` | partial | [responsive-lakespace](responsive-lakespace.md) |
| P10b Phone · AI usage | `/monitoring/ai` | partial | [responsive-lakespace](responsive-lakespace.md) |
| P11 Phone · Agent trace, Steps | Agent trace (from source) | partial | [responsive-lakespace](responsive-lakespace.md) |
| P11b Phone · Agent trace, step detail | Agent trace → Detail (from source) | partial | [responsive-lakespace](responsive-lakespace.md) |

## 13 Admin

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| 60 AI Providers | `/ai-providers` | partial | [access-ops-admin](access-ops-admin.md) |
| 61 Admin Settings | `/settings?tab=global` | partial | [access-ops-admin](access-ops-admin.md) |
| 62 Profile | `/settings/profile` | partial | [access-ops-admin](access-ops-admin.md) |
| 55a Migration · Review and run | `/migration`, step 3 | partial | [ops-admin-shell-states](ops-admin-shell-states.md) |
| 55b Migration · Job status | `/migration`, step 4 | partial | [ops-admin-shell-states](ops-admin-shell-states.md) |
| 60a AI Providers · Add provider | `/ai-providers` → Add provider | partial | [ops-admin-shell-states](ops-admin-shell-states.md) |
| 60b AI Providers · SQL AI functions | `/ai-providers`, SQL AI functions tab | partial | [ops-admin-shell-states](ops-admin-shell-states.md) |
| 60c AI Providers · Model list | Default assistant model select open | partial | [ops-admin-shell-states](ops-admin-shell-states.md) |
| 60d AI Providers · Provider key | provider row → drawer | not built | [ops-admin-shell-states](ops-admin-shell-states.md) |
| 61a Admin Settings · Session | `/settings`, Session tab | partial | [ops-admin-shell-states](ops-admin-shell-states.md) |
| 61b Admin Settings · Edit variable | Global → query_timeout → Edit value | partial | [ops-admin-shell-states](ops-admin-shell-states.md) |
| 62a Profile · Change password | `/settings/profile`, Security → Change password | fixed | [ops-admin-shell-states](ops-admin-shell-states.md) |
| 62b Profile · Sign out of other sessions | Security tab, session list | not built | [ops-admin-shell-states](ops-admin-shell-states.md) |

## 14 LakeStudio · Chat and Capabilities

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| Row · Chat | board caption | n/a | [responsive-lakestudio](responsive-lakestudio.md) |
| M1 Phone · Chat · Welcome | 390, drawer → New chat | partial | [responsive-lakestudio](responsive-lakestudio.md) |
| M2 Phone · Chat · Answer | 390, `?agent=revenue&thread=t1` | partial | [responsive-lakestudio](responsive-lakestudio.md) |
| M3 Phone · Chat · Attach sheet | Add file | not built | [responsive-lakestudio](responsive-lakestudio.md) |
| M4 Phone · Chat · @ mention sheet | type `@` | not built | [responsive-lakestudio](responsive-lakestudio.md) |
| M5 Phone · Chat · Chats | 390, open the drawer | partial | [responsive-lakestudio](responsive-lakestudio.md) |
| M6 Tablet · Chat beside an artifact | 820, thread t1 | partial | [responsive-lakestudio](responsive-lakestudio.md) |
| L1 Welcome | `/studio?agent=revenue`, New chat | partial | [studio-chat-news](studio-chat-news.md) |
| L2 Mention data with @ | thread, type `@` | not built | [studio-chat-news](studio-chat-news.md) |
| L2b Use a skill with / | Weekly sales memo thread, type `/` | partial | [studio-chat-news](studio-chat-news.md) |
| L3 Drop files to add | drag over a thread | not built | [studio-chat-news](studio-chat-news.md) |
| L3b Files attached | composer with attachments (not captured) | partial | [studio-chat-news](studio-chat-news.md) |
| L4 Thinking | live run (not captured) | partial | [studio-chat-news](studio-chat-news.md) |
| L5 Interactive answer | stored OpenUI answer (not captured) | partial | [studio-chat-news](studio-chat-news.md) |
| L6 Spec · Interactive answer layout | spec board | n/a | [studio-chat-news](studio-chat-news.md) |
| L7 Approve a read-only step | — | not built | [studio-chat-news](studio-chat-news.md) |
| L7b Approve a step that changes data | — | not built | [studio-chat-news](studio-chat-news.md) |
| L8 Agent asks before continuing | pending question (not captured) | partial | [studio-chat-news](studio-chat-news.md) |
| L8b Research plan | Deep research (not captured) | partial | [studio-chat-news](studio-chat-news.md) |
| L9 Errors and recovery | failed run (mock `mocks-error.mjs`) | partial | [studio-chat-news](studio-chat-news.md) |
| L10 Artifact panel open | (not captured) | partial | [studio-chat-news](studio-chat-news.md) |
| C1 Skills | `/studio?view=capabilities` | partial | [studio-chat-news](studio-chat-news.md) |
| C1b Delete skill | row menu › Delete | partial | [studio-chat-news](studio-chat-news.md) |
| C2 Upload a skill | Upload a skill | partial | [studio-chat-news](studio-chat-news.md) |
| C3 MCP Connectors | MCP Connectors tab | partial | [studio-chat-news](studio-chat-news.md) |
| C4 Memory | Memory tab, row menu | partial | [studio-chat-news](studio-chat-news.md) |
| C4b Clear all memory | — | not built | [studio-chat-news](studio-chat-news.md) |
| L11 Account menu | sidebar account › Role (hover) | partial | [studio-chat-news](studio-chat-news.md) |
| F1 My files | — | not built | [studio-chat-news](studio-chat-news.md) |
| F1b My files, empty | — | not built | [studio-chat-news](studio-chat-news.md) |
| F2 File preview | — | not built | [studio-chat-news](studio-chat-news.md) |
| F3 File menu | — | not built | [studio-chat-news](studio-chat-news.md) |
| F3b Delete files | — | not built | [studio-chat-news](studio-chat-news.md) |
| F4 Attach from My files | — | not built | [studio-chat-news](studio-chat-news.md) |
| F4b Pick from My files | — | not built | [studio-chat-news](studio-chat-news.md) |
| F4c Attached from My files | — | not built | [studio-chat-news](studio-chat-news.md) |

## 15 LakeStudio · News

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| Row · News | board caption | n/a | [responsive-lakestudio](responsive-lakestudio.md) |
| M7 Phone · News · Front page | 390, `?view=news` | partial | [responsive-lakestudio](responsive-lakestudio.md) |
| M8 Phone · News · Reading a story | 390, `?story=s1` | partial | [responsive-lakestudio](responsive-lakestudio.md) |
| M9 Tablet · News · Front page | 820, `?view=news` | partial | [responsive-lakestudio](responsive-lakestudio.md) |
| N1 Front page | `/studio?view=news` (mock `mocks-news.mjs`) | partial | [studio-chat-news](studio-chat-news.md) |
| N2 Mid page, desks in columns | front page scrolled | partial | [studio-chat-news](studio-chat-news.md) |
| N3 Reading a story | `?view=news&story=s1` | partial | [studio-chat-news](studio-chat-news.md) |
| N4a Hovering a number | — | not built | [studio-chat-news](studio-chat-news.md) |
| N4c Selecting text | — | not built | [studio-chat-news](studio-chat-news.md) |
| N4b Live update while reading | — | not built | [studio-chat-news](studio-chat-news.md) |
| N5 Monitor alerts desk | `?view=news&desk=alerts` | partial | [studio-chat-news](studio-chat-news.md) |
| N6a Choosing an edition | — | not built | [studio-chat-news](studio-chat-news.md) |
| N6b End of edition and your desks | front page, end | partial | [studio-chat-news](studio-chat-news.md) |

## 16 LakeStudio · Artifacts and My files

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| Row · Artifacts and files | board caption | n/a | [responsive-lakestudio](responsive-lakestudio.md) |
| M17 Phone · Artifacts · Gallery | — | not built | [responsive-lakestudio](responsive-lakestudio.md) |
| M18 Phone · Artifacts · Sheet viewer | — | not built | [responsive-lakestudio](responsive-lakestudio.md) |
| M19 Phone · Artifacts · Mark an area (touch and hold) | — | not built | [responsive-lakestudio](responsive-lakestudio.md) |
| M20 Phone · Artifacts · Ask Astro about this area | — | not built | [responsive-lakestudio](responsive-lakestudio.md) |
| M21 Phone · Artifacts · Share sheet | — | not built | [responsive-lakestudio](responsive-lakestudio.md) |
| AR0 Collaboration with Astro · spec | — | n/a | [studio-artifacts-dash](studio-artifacts-dash.md) |
| AR1 LakeStudio · Artifacts | `/studio?view=artifacts` | not built | [studio-artifacts-dash](studio-artifacts-dash.md) |
| AR2 Sheet, Astro filling a column | — | not built | [studio-artifacts-dash](studio-artifacts-dash.md) |
| AR3 Doc, tracked changes | — | not built | [studio-artifacts-dash](studio-artifacts-dash.md) |
| AR4 Slides, Astro moving a chart | — | not built | [studio-artifacts-dash](studio-artifacts-dash.md) |
| AR5 Canvas, Astro rewriting a section | — | not built | [studio-artifacts-dash](studio-artifacts-dash.md) |
| AR5b Canvas, Code tab | — | not built | [studio-artifacts-dash](studio-artifacts-dash.md) |
| AR6 Whiteboard, Astro drawing | — | not built | [studio-artifacts-dash](studio-artifacts-dash.md) |
| AR7 Chart designer, Astro changing colour | — | not built | [studio-artifacts-dash](studio-artifacts-dash.md) |
| AR8 Review Astro’s changes | — | not built | [studio-artifacts-dash](studio-artifacts-dash.md) |
| AR8b Version history | — | not built | [studio-artifacts-dash](studio-artifacts-dash.md) |
| AR9 Region edit · Sheet, marking an area | — | not built | [studio-artifacts-dash](studio-artifacts-dash.md) |
| AR9b Region edit · ask about this area | — | not built | [studio-artifacts-dash](studio-artifacts-dash.md) |
| AR9c Region edit · right-click on a selection | — | not built | [studio-artifacts-dash](studio-artifacts-dash.md) |
| AR9d Region edit · Slides, mention | — | not built | [studio-artifacts-dash](studio-artifacts-dash.md) |
| AR9e Region edit · Whiteboard | — | not built | [studio-artifacts-dash](studio-artifacts-dash.md) |
| AR10 Artifact page · Sheet, full width | — | not built | [studio-artifacts-dash](studio-artifacts-dash.md) |
| AR10b Edit with AI · new chat with the artifact | — | not built | [studio-artifacts-dash](studio-artifacts-dash.md) |
| AR10c Artifact page · Share | — | not built | [studio-artifacts-dash](studio-artifacts-dash.md) |
| AR10d Artifact page · View only | — | not built | [studio-artifacts-dash](studio-artifacts-dash.md) |

## 17 LakeStudio · Dashboards

| Frame | Route / state | Status | Report |
| --- | --- | --- | --- |
| Row · Dashboards | board caption | n/a | [responsive-lakestudio](responsive-lakestudio.md) |
| M10 Phone · Dashboards · List with Favorites | 390, `?view=dashboards` | partial | [responsive-lakestudio](responsive-lakestudio.md) |
| M11 Phone · Dashboards · Phone layout | 390, open Retail performance | partial | [responsive-lakestudio](responsive-lakestudio.md) |
| M12 Phone · Dashboards · Shapes in the phone layout | — | not built | [responsive-lakestudio](responsive-lakestudio.md) |
| M13 Phone · Dashboards · Filters sheet | 390, filter bar | partial | [responsive-lakestudio](responsive-lakestudio.md) |
| M14 Phone · Dashboards · Drill to detail | tap a bar (not captured) | partial | [responsive-lakestudio](responsive-lakestudio.md) |
| M15 Tablet · Dashboards · Two-column reflow | 820, open Retail performance | partial | [responsive-lakestudio](responsive-lakestudio.md) |
| M16 Tablet · Dashboards · Phone layout editor | 820, Edit | not built | [responsive-lakestudio](responsive-lakestudio.md) |
| D1 Home with favorites | `/studio?view=dashboards` | partial | [studio-artifacts-dash](studio-artifacts-dash.md) |
| D1b Home, no favorites yet | same, nothing starred | partial | [studio-artifacts-dash](studio-artifacts-dash.md) |
| D2 View, cross-filtered | open "Retail performance" | partial | [studio-artifacts-dash](studio-artifacts-dash.md) |
| D3 Edit, free layout | Edit, then Layers | partial | [studio-artifacts-dash](studio-artifacts-dash.md) |
| D4 Build a visual | Edit, then Chart | partial | [studio-artifacts-dash](studio-artifacts-dash.md) |
| D5 Calculated field, formula | — | not built | [studio-artifacts-dash](studio-artifacts-dash.md) |
| D5b Calculated field, describe it | — | not built | [studio-artifacts-dash](studio-artifacts-dash.md) |
| D6 Astro, prompting | `/studio?tab=dataviz`, dashboard open | partial | [studio-artifacts-dash](studio-artifacts-dash.md) |
| D7 Astro, thinking and drafting | — | partial | [studio-artifacts-dash](studio-artifacts-dash.md) |
| D8 Astro, applied for review | — | partial | [studio-artifacts-dash](studio-artifacts-dash.md) |
| D9 Visual menu, tooltip page, drill through | Edit, then a visual's `…` | partial | [studio-artifacts-dash](studio-artifacts-dash.md) |
| D10 Publish changes | Publish | partial | [studio-artifacts-dash](studio-artifacts-dash.md) |
| D10b Version history | Version history | partial | [studio-artifacts-dash](studio-artifacts-dash.md) |
| D11 Share with people and roles | Share | partial | [studio-artifacts-dash](studio-artifacts-dash.md) |
| D12 Insert shapes, icons and images | Edit, then Shape | partial | [studio-artifacts-dash](studio-artifacts-dash.md) |
| D12b Block arrow selected | — | not built | [studio-artifacts-dash](studio-artifacts-dash.md) |
| D12c Dragging a shape over cards | — | partial | [studio-artifacts-dash](studio-artifacts-dash.md) |
| D12d Shape menu, order | Edit, then Arrange | partial | [studio-artifacts-dash](studio-artifacts-dash.md) |
| D12e Layers and order | Edit, Layers, Layers tab | partial | [studio-artifacts-dash](studio-artifacts-dash.md) |
| D13 Connector arrow between cards | Arrange › Connect with a line | partial | [studio-artifacts-dash](studio-artifacts-dash.md) |
| D14 Style and conditional formatting | Edit chart › Format | partial | [studio-artifacts-dash](studio-artifacts-dash.md) |
| D15 Filters, sync and cross-filter | Edit, then Edit filters | partial | [studio-artifacts-dash](studio-artifacts-dash.md) |
| D16 Drill to detail, City › Store › Day | click a mark | partial | [studio-artifacts-dash](studio-artifacts-dash.md) |
| D17 Bookmarks, show and hide groups, toggle button | — | not built | [studio-artifacts-dash](studio-artifacts-dash.md) |
| D18 Tooltip page and what-if parameter | — | not built | [studio-artifacts-dash](studio-artifacts-dash.md) |
