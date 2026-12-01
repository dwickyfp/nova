<!-- Copied by lakespace-v2/handoff.py from the FigCraft design folder. Edit the source there, not this copy. -->

# LakeSpace states audit

This audit lists every control on the 59 base screens that opens something: a tab, a dropdown, a menu, a dialog, a drawer or a popover. Each item says on which screen that open state is drawn. All 129 states are now drawn.

They are on four pages:

- **States · Home & Data**: 43 screens.
- **States · Intelligence**: 36 screens.
- **States · Access**: 17 screens. Studio states moved to the LakeStudio pages.
- **States · Operations, Admin & Shell**: 23 screens.

Each screen shows one state over the real page, with a lake focus ring on the control that opened it. A screen ID such as `04b` means a state of base screen `04`. To leave a critique, name the ID.

## Shell (every page)

- [x] Notifications popover (bell): `S1`
- [x] Collapsed sidebar, one icon per section, with a tooltip: `S2`
- [x] Section flyout from the collapsed rail: `S3`
- [x] Sidebar for ANALYST, Governance and Admin hidden: `S4`
- [x] Customize sidebar: `S5`
- [x] Role menu, account menu and Astro panel: `82`
- [x] Command menu (search, ⌘K): `80`

## Home & Data

- 01 Home:
  - [x] New menu `01a`
  - [x] Customize dialog `01b`
  - [x] Recent work: Queries `01c`
  - [x] Metric card ⋯ menu `01d`
  - [x] Pinned add-item picker `01e`
- 02 SQL editor:
  - [x] Run options `02i`
  - [x] Database context picker `02j`
  - [x] Toolbar ⋯ menu `02k`
  - [x] "Add new" menu `02l`
  - [x] File tree right-click `02m`
  - [x] Query details tab `02n`
  - [x] Query running `02o`
  - [x] Query error with "Ask Astro to fix" `02p`
  - [x] Column header menu `02q`
  - [x] Autocomplete `02r`
- 03 Notebook:
  - [x] Cell ⋯ menu `03a`
  - [x] Insert cell `03b`
  - [x] Kernel and packages `03c`
  - [x] Notebook ⋯ menu `03d`
- 04 Database Explorer:
  - [x] Columns `04a`
  - [x] Preview `04b`
  - [x] Lineage `04c`
  - [x] Access `04d`
  - [x] DDL `04e`
  - [x] Object menu (right-click on the tree) `04f`
  - [x] Drop table confirm, by typing the name `04g`
- 05 Connections:
  - [x] New connection, type `05a`
  - [x] Details and test `05b`
  - [x] Row ⋯ menu `05c`
  - [x] Detail drawer `05d`
- 04h–04r Database Explorer object pages (base screens, each opens on Insights): 04h database, 04r Tables group, 04j view, 04k materialized view, 04l stream, 04m pipe, 04n routine load, 04o task, 04p function, 04q semantic view, 04i external catalog. Their other tabs reuse the table tab patterns of `04a`–`04e`.
- 06 Stage files, in the Database Explorer:
  - [x] Upload with progress `06a`
  - [x] File ⋯ menu `06b`
  - [x] Create stage `06c`
- 07 Functions group, in the Database Explorer:
  - [x] AI tab `07a`. The SQL and Python tabs reuse the same table.
  - [x] New function `07b`
- 08 Tasks:
  - [x] New task, schedule step `08a`
  - [x] Templates `08b`
  - [x] Row ⋯ menu `08c`
  - [x] Bulk selection bar `08d`
  - [x] Owner filter `08e`. The Status filter uses the same pattern.
- 09 Run graph:
  - [x] Settings `09a`
  - [x] Runs `09b`
  - [x] Step failed with logs `09c`

## Intelligence

- 10 Agents:
  - [x] New agent `10a`
  - [x] Templates `10b`
  - [x] Sort menu `10c`
  - [x] Row ⋯ menu `10d`
- 11 Agent configuration:
  - [x] Data `11a`
  - [x] Tools `11b`
  - [x] Evaluations `11c`
  - [x] Usage `11d`
  - [x] Model list `11e`
  - [x] Test agent drawer `11f`
- 12 Skills:
  - [x] Import `12a`
  - [x] New skill editor `12b`
- 13 Tools:
  - [x] Built-in tab `13a`
  - [x] Add MCP server `13b`
  - [x] Tool permission popover `13c`
- 14 Semantic Views:
  - [x] New view `14a`
- 15 Semantic view detail:
  - [x] Dimensions `15a`
  - [x] Relationships `15b`
  - [x] YAML `15c`
  - [x] Versions `15d`
  - [x] Inspector Preview `15e`
  - [x] Inspector Lineage `15f`
- 16 Ontology:
  - [x] New concept `16a`
  - [x] Releases drawer `16b`
  - [x] Relations `16c`
  - [x] Data `16d`
  - [x] Focus on a concept `16e`
  - [x] Hover on a relation `16f`
- 17 AI Search:
  - [x] Index picker `17a`
  - [x] New index `17b`
- 18 Entities:
  - [x] New entity `18a`
- 19 Feature Store:
  - [x] Features `19a`
  - [x] Materialization `19b`
  - [x] New feature view `19c`
- 20 ML Models:
  - [x] Train model `20a`
  - [x] Model version drawer `20b`

## Access

- 40 Users:
  - [x] Create user drawer `40a`
  - [x] Row ⋯ menu `40b`
  - [x] Default role filter `40c`
- 41 User detail:
  - [x] Reset password `41a`
  - [x] Grant roles `41b`
  - [x] Revoke role confirm `41c`
- 42 Roles:
  - [x] Create role `42a`. ACCOUNTADMIN cannot be copied or nested.
- 43 Role detail:
  - [x] Members `43a`
  - [x] Nested roles `43b`
  - [x] Add privilege, with a GRANT preview `43c`
- 44 Data Access:
  - [x] Check access `44a`
  - [x] History `44b`
  - [x] New rule `44c`
  - [x] Inspector Preview `44d`
- 45 Audit:
  - [x] Event detail drawer `45a`
  - [x] User filter `45b`
  - [x] Date range picker `45c`

## Operations and Admin

- 50 AI Monitoring:
  - [x] Date range `50a`
  - [x] Export `50b`
- 51 Queries:
  - [x] History `51a`
  - [x] Cost `51b`
  - [x] Autopilot `51c`
  - [x] Query detail drawer `51d`
  - [x] Stop query confirm `51e`
- 52 Data Loads:
  - [x] Load detail with errors `52a`
- 53 Cluster Monitor:
  - [x] Node detail `53a`
- 54 Production Health:
  - [x] Edit alert rule `54a`
- 55 Migration:
  - [x] Review and run `55a`
  - [x] Job status `55b`
- 60 AI Providers:
  - [x] Add provider `60a`
  - [x] SQL AI functions `60b`
  - [x] Model list `60c`
  - [x] Stored key (masked, Replace key only) `60d`
- 61 Admin Settings:
  - [x] Session tab `61a`
  - [x] Edit variable `61b`
- 62 Profile:
  - [x] Change password, on the new Security tab `62a`
  - [x] Sign out of other sessions `62b`

## Gaps found while drawing

Both gaps are now fixed:

- **Base 03 Notebook:** the toolbar ends with a ⋯ button on the base screen, and `03d` opens its menu from that button.
- **The Input component:** it has a Filled variant, with the value in primary text, so a filled field no longer looks like a placeholder.
