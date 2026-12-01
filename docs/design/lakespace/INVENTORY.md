<!-- Copied by lakespace-v2/handoff.py from the FigCraft design folder. Edit the source there, not this copy. -->

# LakeSpace design system v2: inventory

The file is `LakeSpace Design System.figcraft` and opens on Foundations. It is rebuilt from scratch from `lakespace-v2/` with:

```bash
node build.mjs && python3 run.py
```

The rules are in `LakeSpace Design Rules.md`. Agents that implement the design start at `LakeSpace Handoff/AGENTS.md`, which holds the generated tokens and a light and dark image of every frame. `python3 lakespace-v2/handoff.py` regenerates it after a build.

## Pages

1. **Foundations**: the type scale (Geist and Geist Mono, Regular and Medium only, including the Display and Reading styles for News), a do/don't example, colour tokens, spacing, radius and elevation.
2. **Icons**: 306 Lucide icons at 16 px.
3. **Components**: the library listed below.
4. **Patterns**: a metric row, a section header with a segmented filter, list rows, a data table and an inspector form.
5. **Screens**: 59 layouts at 1440×900, on the pages listed below.
6. **States**: 129 open states (tabs, menus, popovers, dialogs, drawers) drawn over the real pages, on four pages. Each one is listed by ID in `LakeSpace Design System - States audit.md`.

## Components

| Group | Components |
| --- | --- |
| Actions | Button (Primary, Secondary, Ghost, Danger × md/sm), Icon button |
| Inputs | Input (Default, Filled, Focus, Error, Disabled), Search field, Select, Field, Textarea, Checkbox, Radio, Switch |
| Status and identity | Badge (status pill), Trend, Chip (key · value), Tag, Count, Kbd, Avatar (20/24/32 × 5 tones), Icon tile (6 tints × 24/28/32) |
| Navigation | Nav item, Nav group (Open/Closed), Tab, Editor tab (Default/Active, unsaved dot), Segment, Breadcrumb, Filter chip, Filter chip / applied |
| Menus and feedback | Menu item, Menu item / described, Tooltip, Toast, Callout (Info, Success, Warning, Danger) |
| Data display | Metric card, Table header cell, Table cell, Property row, Inline stat, Progress, Step dots, Empty state, Skeleton row, Activity item |
| Brand | Logo mark, Logo |

## Screens

| Page | Screens |
| --- | --- |
| Home & Data | 01 Home · 02 Workspaces SQL editor (IDE panels, result grid, history) · 02b Astro edit review (inline diff) · 02c Switch workspace · 02d Create workspace (sharing and access) · 02e Rename tab · 02f Tab menu · 02g Shared workspace edit history · 02h Results chart (chart settings, filter chips, grouped columns, hover tooltip) · 03 Notebook (cells, outline rail) · 04 Database Explorer, table with Insights · 04h database overview · 04r Tables group · 04j view · 04k materialized view · 04l stream · 04m pipe · 04n routine load · 04o task · 04p function · 04q semantic view · 04i external catalog (Snowflake) · 05 Connections · 06 Stage files (in the explorer) · 07 Functions group (in the explorer) · 08 Tasks (paginated table) · 09 Task run graph |
| Intelligence | 10 Agents · 11 Agent configuration · 12 Skills · 13 Tools / MCP servers · 14 Semantic Views · 15 Semantic view detail · 16 Business Ontology · 17 AI Search · 18 Entities · 19 Feature Store · 20 ML Models |
| Access | 40 Users · 41 User detail · 42 Roles · 43 Role detail · 44 Data Access · 45 Audit |
| Operations | 50 AI Monitoring · 51 Queries · 52 Data Loads · 53 Cluster Monitor · 54 Production Health · 55 Migration |
| Admin | 60 AI Providers · 61 Admin Settings · 62 Profile |
| Sign in, Docs, Overlays, States | 00 Sign in · 70 Docs article · 80 Command menu · 81 Dialogs (form, decision, destructive) · 82 Account menu, role menu and Astro with a consent card · 83 Empty, loading and error states |

## New pages

| Page | Screens |
| --- | --- |
| Screens · Workspace split & Astro (21 + board) | 02s two editor groups side by side · 02t resizing the split · 02u dragging a tab to split · 02v split down and the editor menu · A1 welcome · A2 thinking, live preview · A2b thought opened, answer streaming · A3 tool calls (done with input and output, running with Stop, queued) · A3b approval, failed and denied · A4 answer with SQL and the inline rewrite · A5 failed statement · A5b Confirm SQL execution · A6 chat history · A6b model picker · A6c approval mode · A7 writing a longer question with attachments and @ context · A8 Astro components board |
| LakeStudio · Chat (29) | L1 welcome · L2 @ mention · L2b / skills · L3 drop to upload · L3b files attached · L4 thinking · L5 answer with the intelligent UI · L6 answer layout spec · L7 approval to read · L7b approval to change data · L8 clarifying question · L8b research plan · L9 errors and recovery · L10 chat beside an artifact · L11 account menu · Capabilities: Skills, Delete skill, Upload a skill, MCP Connectors, Memory, Clear all memory · F1 My files · F1b no files yet · F2 file preview · F3 file menu · F3b delete files · F4 Attach menu · F4b attach from My files · F4c files attached |
| LakeStudio · Artifacts (20) | AR0 collaboration spec · AR1 gallery · AR2 sheet · AR3 doc · AR4 slides · AR5 canvas · AR5b canvas Code tab · AR6 whiteboard · AR7 chart designer · AR8 review · AR8b version history · AR9 marking an area · AR9b ask Astro about the area · AR9c right-click on a selection · AR9d slides area with @ mention · AR9e Astro editing only that area · AR10 full page · AR10b Edit with AI · AR10c Share · AR10d view only |
| Screens · Agent debugging (6) | O1 Observability · Conversations · O2 trace, planning step (the conversation drawn as in LakeStudio chat, with attachments) · O3 failed step · O3b guard refusal · O4 search in a trace · O5 conversation, full view (read only) |
| Responsive · LakeSpace (22) | Phone and tablet: Home (P1, P1b, T1) · Database Explorer, table, data preview (P2–P4, T2) · SQL with results as cards, long-press Ask Astro, Run all (P5–P7, T3) · Astro thinking, answer, approval sheet (P8, P8b, P9, T4) · Production Health, AI usage, agent trace, Menu and role sheet (P10–P12b) · R0 responsive rules |
| Responsive · LakeStudio (25) | Phone and tablet: chat welcome, answer, Attach and @ sheets, chats list, chat beside an artifact · News front page, story, tablet front page · Dashboards list with Favorites, phone layout, shapes on phones, Filters sheet, drill sheet, tablet view, phone layout editor · artifact gallery, sheet viewer, marking an area by touch, Ask Astro sheet, Share sheet, My files, file page · More and the role sheet |
| Dark · every page (19) | A dark twin of every screen page: Patterns, the seven Screens pages, the four LakeStudio pages, both Responsive pages and the four States pages. Dashboard reports keep their light theme. |
| LakeStudio · News (9) | N1 front page · N2 mid page · N3 reading a story · N4a hovering a number · N4b live update · N4c selecting text · N5 alerts desk · N6a edition picker · N6b end of edition and your desks |
| LakeStudio · Dashboards (25) | D1 home with Favorites · D1b no favorites yet · D2 view with a cross-filter · D3 free layout editing · D4 build and data panes · D5 calculated field · D5b describe it to Astro · D6 prompting · D7 thinking · D8 applying · D9 visual menu and drill-through · D10 publish · D10b version history · D11 Share · D12 shapes and icons (PowerPoint-style gallery) · D12b block arrow selected, over two cards · D12c dragging a shape over cards (guides, no grid) · D12d shape menu and order · D12e Layers and order · D13 connector arrow · D14 style and conditional formatting · D15 filter pane · D16 drill to detail · D17 bookmarks and selection · D18 tooltip page and what-if |

The old Studio screens (30 Chat, 31 News, 32 Dashboard editor) and their states are retired; LakeStudio replaces them.

## Navigation

The LakeSpace sidebar has seven sections: Develop, AI, Semantics, Machine learning, Governance, Monitor and Admin. A role only sees the sections it can use. Stages and Functions live in the Database Explorer tree, under each database. LakeStudio has its own sidebar: New chat, News, Dashboards, Artifacts, My files, Capabilities, Recent.

## Not drawn yet

Nothing on the earlier list is left. Display/Reading styles, the Canvas Code tab, dark mode and phone/tablet layouts are now drawn.

On dashboard screens with a pane open on the right, the header and the insert bar narrow: Ask Astro and Share keep only their icon, and the less used insert items are icon only, so Publish and Layers stay visible.

