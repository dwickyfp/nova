# LakeSpace precision audit: Access, Operations, Admin

Area agent: `access-ops-admin`. Frames: INDEX.md "Screens · Access" (40–45), "Screens · Operations" (50–55),
"Screens · Admin" (60–62) and "States · Access" (40a–45c), 32 frames in all.

**Summary: 32 frames. match 2 · fixed 1 · partial 28 · not built 1 · n/a 0.** Fourteen of the partial frames also
got fixes; their remaining differences are listed. Most of what remains is content that the API does not provide
(display names, grant dates, role descriptions, locked state, per-node disk) or controls that the frame draws and
the page does not have.

The shared frame for every page measured the same as the design: content surface 1204×840 at x 228, radius 12;
page header padding 16/20/14/20 (16/20/10/20 above tabs), Title/Page 16/24 Medium, Caption description
11/14 muted; underline tabs 32 high; toolbar search 220×26; table header 30, table rows 34 (list tables 52);
list rows 52 with a 6 px gap; table radius 12; body padding 4/20/20/20, or 16/24 under tabs. The differences below
are what is left after that.

How it was checked: Playwright against the Vite server at 1440×900, light and dark, with mocked `/api/**` data
shaped like each frame (`frontend/.shot-access-ops-admin.mjs`, deleted at the end). Each frame has a side-by-side
composite (design | built). Geometry came from `getBoundingClientRect` and computed styles, compared with
`source/s3.mjs`, `source/st_studio_access.mjs` and `source/kit.mjs`. Text colours were sampled from the design
images where the role was in doubt.

"Mock" in the table means a difference caused by the mock data, not by the page.

## Frames

| Frame | Section | Route / state | Status | Measured differences (built vs design) | Fix | Images |
| --- | --- | --- | --- | --- | --- | --- |
| 40 Users | Access | `/users` | partial | Header, toolbar, column widths (150/260/140/110/52), row 52, header 30 all match. No checkbox column (design 44 px select column). Segments are All/Standard/Protected (design All/Active/Locked/Service): the API has no locked or service state. Second line under the name is the sign-in method (design: display name); avatar initials come from the login name (DW vs DF). Extra Refresh icon button (26×26) before Export. Page size 10 (design 50). | none | `.lakespace-audit/shots/access-ops-admin/40-comp-light.png`, `40-comp-dark.png` |
| 41 User · Detail | Access | `/users/sara` | partial | Header with back button, card 340 wide, property rows 28 match. Roles table has no Granted/By columns (API has no grant date or grantor). No Danger zone card (Lock user / Delete user) and no Recent activity section. Profile shows Host and Sign-in rows instead of Display name/Created. | none | `41-comp-light.png`, `41-comp-dark.png` |
| 42 Roles | Access | `/roles` | fixed | List-row stats sat 3 px low: InlineStat was 30 high, centred in the row; design stat column is 36 high and top-aligned (label at row top + 8). Now 36 high; row stays 52. Remaining: description line is "Custom role" (API has no role description), extra Refresh icon button and pagination footer. | `InlineStat` `h-9`; `ListRow` `py-[7px]` so the 1 px border is inside 52 | `42-comp-light.png`, `42-comp-dark.png` |
| 43 Role · Detail | Access | `/roles/ANALYST` | partial | Header, tabs, toolbar (x 253, y 167), table widths 120/140/170/120/52 match. Object column was primary; design Mono is `text/secondary` (sampled 82,82,91): fixed. Remaining: segments are per object kind from data plus an extra Any/Can grant/Cannot grant segmented control; description lacks "created by". | Object cell `text-ink-secondary` | `43-comp-light.png`, `43-comp-dark.png` |
| 44 Data Access | Access | `/access-control`, first rule selected | partial | Header, tabs, rule cards, inspector 360 wide match. Rule name was primary; design is `text/secondary`: fixed. Remaining: inspector is a read-only property list with only a Rule tab (design: editable selects, Rule/Preview tabs, preview table, callout); no row ⋯ menus; no applied Database filter chip; extra Roles tab. | Rule name `text-ink-secondary` | `44-comp-light.png`, `44-comp-dark.png` |
| 45 Audit | Access | `/monitoring/audit` | partial | Toolbar and table geometry match. Result count read "12480 events"; design "12,480 events": fixed. Action column was primary; design `text/secondary`: fixed. Remaining: columns are Time/User/Event/Action/Result/Duration/Rows (design Time/User/Role/Action/Result/Rows, no Role in the API); segments All/Succeeded/Failed (design All/Allowed/Masked/Refused); filters Event/Period/User chips (design applied Period chip); description ends "and when" (design "and as which role"). | `toLocaleString` count; Action `text-ink-secondary` | `45-comp-light.png`, `45-comp-dark.png` |
| 50 AI Monitoring | Operations | `/monitoring/ai` | partial | Structure differs: filter row (period, source, model, user selects, updated time) instead of a period select in the header; four metric cards (design three); chart has axes and a Daily breakdown disclosure; By model rows show activity counts; By action table has Reported tokens/Avg/Missing/Failed columns (design Activities/Input/Output/Total). Refresh instead of Export. | none | `50-comp-light.png`, `50-comp-dark.png` |
| 51 Queries | Operations | `/monitoring/queries?tab=running` | partial | Stats strip, toolbar, table (User 180, Database 120, State 110, Time 90, action 80) match. Running now count was missing: added. Remaining: no Ask Astro button; no Autopilot tab count; stats have Running/Slower/Connections (no Queued, no "of 512"); State shows Slow vs Running from duration. | Running now `TabCount` from the active-queries cache | `51-comp-light.png`, `51-comp-dark.png` |
| 52 Data Loads | Operations | `/monitoring/loads` | partial | Toolbar, table geometry match. Durations print "48.00s"/"12.00s" (design "48s", shared `formatDuration`); rows compact "18.2K" (design "18,204"); segments carry no counts; extra Database/Type filters; error card has no Retry load / Fix with Astro buttons and generic title "stopped with an error"; failed row not selected; pagination footer shown. | none | `52-comp-light.png`, `52-comp-dark.png` |
| 53 Cluster Monitor | Operations | `/monitoring/cluster` | partial | Service cards were 62 high (design 60) and the stats strip 66 (design 64): the 1 px border sat outside the padding. Fixed, now 60 and 64. Remaining: no Notebook sandbox card (no API); no warning badge in the header; stats add Connections and a success-rate note; Backends table has Role instead of a Disk bar column; heartbeats are absolute dates (design "2 s ago"); values "212ms"/"1.40s" (design "212 ms"/"1.4 s"). | service card `py-[11px]`; `StatsStrip` cells `py-[11px]` | `53-comp-light.png`, `53-comp-dark.png` |
| 54 Production Health | Operations | `/monitoring/health` | partial | Stats strip (now 64), alert table geometry match. Remaining: readiness shows a verdict badge, finding titles and status labels, and a footnote (design: two plain callouts, "Read only. Checked every hour."); alert rules sort firing → unknown → ok. | `StatsStrip` (shared with 53) | `54-comp-light.png`, `54-comp-dark.png` |
| 55 Migration | Operations | `/migration`, Choose databases step | partial | Stepper 220 wide, source card, section and footer placement match. Database table has only a Database column (design adds Tables, Size, Needs attention: the API returns names only); extra name filter; "0 of 50 selected" counts against the per-job limit (design "3 of 9 selected · 66 GB", wording pinned by tests); "Select shown"/"Clear selection" (design "Select all"/"Clear"); primary "Review selected databases" (design "Continue to review"). | none | `55-comp-light.png`, `55-comp-dark.png` |
| 60 AI Providers | Admin | `/ai-providers` | partial | Provider rows had an 8 px gap (design 6): fixed. Remaining: no tab counts; provider rows show the endpoint instead of Calls/Errors/p50 stats and have no on/off switch; models table has Type and Status badge columns and an Add model button (design: Enabled switch column, rows 40); web search card shows the key prefix. | provider list `gap-1.5` | `60-comp-light.png`, `60-comp-dark.png` |
| 61 Admin Settings | Admin | `/settings?tab=global` | partial | Variable and Value cells were primary; design Mono is `text/secondary` (sampled): fixed. State column 130 → 120 and action column 52 → 56: fixed. Remaining: counts come from loaded rows (All 45 in the mock, design 312 from the server total); Value/Default columns are 19 % (219 px at 1440, within 1 px). | `text-ink-secondary`; widths 120/56 | `61-comp-light.png`, `61-comp-dark.png` |
| 62 Profile | Admin | `/settings/profile` | partial | Breadcrumb read "Admin › Admin Settings": the page now sets "LakeSpace › Profile" like the frame. Card 640 wide matches. Remaining: Details/Security tabs (design none); card has a name header instead of Photo/Upload; fields Username/Email/First/Last name (design Username/Display name/Default role); no Studio News or task-failure switches; no Cancel button. Sidebar still highlights Admin Settings (shell). | `usePageBreadcrumb(["LakeSpace", "Profile"])` | `62-comp-light.png`, `62-comp-dark.png` |
| 40a Users · Create user | Access state | Create user | partial | Drawer 440×884 at x 992, y 8, radius 14 and fields 28 match. Fields Login name/Host/Password/Confirm (design Display name, no Host); no "Ask for a new password" or Studio News switches; no tags inside the Other roles picker. | none | `40a-comp-light.png`, `40a-comp-dark.png` |
| 40b Users · Row menu | Access state | ⋯ on maya | partial | Menu was 212 wide (design 214): fixed. Position x 1186, y 449 and 28 px items match. Items are Open, Grant role, Revoke role, Reset password, Delete user (design adds Change default role, Unlock user, has no Revoke role). | `w-[214px]` | `40b-comp-light.png`, `40b-comp-dark.png` |
| 40c Users · Filter by default role | Access state | Default role chip | match | Popover 250 wide, search row, check rows, Clear/Apply footer match. It sits at x 700 because the segments before the chip are shorter. Counts are the mock's. | none | `40c-comp-light.png`, `40c-comp-dark.png` |
| 41a User · Reset password | Access state | Reset password | partial | Different flow: the new password is generated and shown once, so there are no password fields, rules, sign-in switch or warning callout. Dialog 440 wide (design 460), vertically centred (design y 120). | none | `41a-comp-light.png`, `41a-comp-dark.png` |
| 41b User · Grant role | Access state | Grant role | partial | Dialog 500 wide matches. Has an icon tile (design none); rows 36 without descriptions (design 40 with "Read sales marts · 31 members"); no Selected tags row or "Make … the default role" switch; ACCOUNTADMIN is listed in the picker. Dialog centred (design y 120). | none | `41b-comp-light.png`, `41b-comp-dark.png` |
| 41c User · Revoke role | Access state | ⋯ on FINANCE_STEWARD › Revoke role | partial | Description read "Take one role away from sara."; design "sara loses this role on their next query.": fixed. Remaining: no Granted row; adds the REVOKE statement block; dialog centred (design y 200). | description copy | `41c-comp-light.png`, `41c-comp-dark.png` |
| 42a Roles · Create role | Access state | Create role | partial | Dialog 540 wide at y 90 matches. No Description field and no "Inherit from a role" option; the copy-from select appears only after choosing Copy. | none | `42a-comp-light.png`, `42a-comp-dark.png` |
| 43a Role · Members | Access state | Members tab | partial | Toolbar, segmented filter with counts and 52 px rows match. No checkbox column; no display-name line under the member; columns Host and Last sign-in replace Granted, By and Last used (the API has no grant date or grantor). | none | `43a-comp-light.png`, `43a-comp-dark.png` |
| 43b Role · Nested roles | Access state | Nested roles tab | partial | Callout, flow card and tables are in place. Copy states that Ranger checks each role on its own (design: a nested role passes all its privileges down); the flow shows only the nested role and this role (design PUBLIC → SALES_READ → ANALYST → SALES_ADMIN); tables have "Its own privileges" (design Passes down, Nested by); the inheriting-roles section is empty in the mock. | none | `43b-comp-light.png`, `43b-comp-dark.png` |
| 43c Role · Add privilege | Access state | Add privilege | partial | Dialog 560 wide at y 80, privilege grid match. No Object type segmented control, no "Members can grant this to others" switch, no Runs statement block. | none | `43c-comp-light.png`, `43c-comp-dark.png` |
| 44a Data Access · Check access | Access state | Check access tab | partial | Form card in place, but fields are Person/Role/Database/Table (design Check as Role/User, Role, Object, Action). Only the empty state was captured; the decision card, rule list and "What ANALYST sees" preview were not reached with the mock. | none | `44a-comp-light.png`, `44a-comp-dark.png` |
| 44b Data Access · History | Access state | History tab | partial | Table and footer geometry match. No Created/Changed/Removed segments, Period chip or Changed by filter; column "Rule or role" (design Rule); "What changed" is generic per action. | none | `44b-comp-light.png`, `44b-comp-dark.png` |
| 44c Data Access · New rule | Access state | "Show only some rows" card | partial | Dialog 600 wide at y 64, step header and kind row match. Step 2 has Person/Role/Database/Table/Limit by/Matching column/Allowed values (design Rule name, Database/Table, SQL condition, For roles, row-count preview). | none | `44c-comp-light.png`, `44c-comp-dark.png` |
| 44d Data Access · Rule preview | Access state | Inspector Preview tab | not built | The rule inspector has no Preview tab. | none | `44-comp-light.png` |
| 45a Audit · Event detail | Access state | third row | partial | Drawer 460 wide, header, footer (Copy event ID, Check access) match. Fewer properties (no Role, Source, Client), callout uses the engine error text, no "Literals are hidden" note and no Decision section. | none | `45a-comp-light.png`, `45a-comp-dark.png` |
| 45b Audit · Filter by user | Access state | User chip | partial | Popover 270 wide, search, Clear/Apply match. No People / Agents and services group headings and no per-user event counts. | none | `45b-comp-light.png`, `45b-comp-dark.png` |
| 45c Audit · Date range | Access state | Period chip | match | Popover about 518 wide, presets, month grid, from/to fields and Apply match; the month and time zone are the run's. | none | `45c-comp-light.png`, `45c-comp-dark.png` |

## Shared component findings

- `frontend/src/components/ui/dialog.tsx`: dialogs open vertically centred (Reset password y 361, Grant roles y 234,
  Revoke y about 330 at 900 high). The frames place them at a fixed top: 41a y 120, 41b y 120, 41c y 200.
  42a, 43c and 44c already pass their own top and match.
- `frontend/src/lib/format.ts` `formatDuration`: prints "48.00s" and "12.00s"; frames show "48s", "1m 03s".
  Cluster values "212ms"/"1.40s" vs "212 ms"/"1.4 s" come from the same family of formatters.
- `frontend/src/components/layout/` sidebar: on `/settings/profile` the Admin › Admin Settings nav item is
  highlighted; frame 62 has no Admin item active. The breadcrumb is fixed in the page.
- Inside strokes: FigCraft strokes sit inside the frame, so a 1 px border card with 12 px padding is 60 high in the
  design and 62 when built with `border` plus `py-3`. I fixed it locally where I measured it (cluster service cards,
  `StatsStrip`, `ListRow`). Other cards that combine `border` with the design padding are likely 2 px taller too.

## Commands and results

- Vite at `http://127.0.0.1:5174`: up (HTTP 200).
- Harness `frontend/.shot-access-ops-admin.mjs` (copy of `shot-ops-2.mjs`, extended mocks), run per frame, light
  and dark. Failed attempts, retained:
  - First batch: 42, 43, 44 and others were drawn under a Vite error overlay from another agent's broken
    `native-dataviz/dashboard/insert-menu.tsx`; batch stopped, harness taught to wait for the overlay to clear, all
    reshot.
  - 43a: `page.goto` timed out at 30 s under load; timeout raised to 120 s and reshot.
  - 44d: `[role=tab]:has-text("Preview")` never appeared; the tab does not exist (not built).
  - Mocks corrected after the first look: load progress as a fraction, alert `detail` as the signal, readiness
    verdict code, AI activity rows.
- `pnpm exec tsc -b --noEmit`: passed (no output), run twice, the second time after the last edit (exit 0).
- `pnpm exec eslint` on the changed files: 0 errors, 3 existing `react-refresh/only-export-components` warnings
  (`lake-kit.tsx` 673, 679; `queries/index.tsx` 25).
- `pnpm exec vitest run --maxWorkers=2 src/features/users src/features/access-control src/features/monitoring
  src/features/admin-settings src/features/settings src/features/cluster src/features/ai-providers
  src/features/roles`: 18 files, 109 tests passed (229 s).
- Re-measured after the fixes: Roles row 52, stats 36 at row top + 8, row gap 6; provider rows gap 6; cluster
  service card 60, stats strip 64; Running now tab shows its count; Profile breadcrumb "LakeSpace › Profile";
  user row menu 214 wide.
- The harness copy was deleted at the end.

## Files changed

- `frontend/src/features/monitoring/components/lake-kit.tsx`: `InlineStat` 36 high; `ListRow` `py-[7px]`; `StatsStrip` cells `py-[11px]`.
- `frontend/src/features/monitoring/queries/index.tsx`: Running now tab count.
- `frontend/src/features/monitoring/audit-trail/index.tsx`: grouped event count; Action cell secondary.
- `frontend/src/features/roles/role-detail.tsx`: Object cell secondary.
- `frontend/src/features/access-control/index.tsx`: rule name secondary.
- `frontend/src/features/users/index.tsx`: row menu 214 wide.
- `frontend/src/features/users/components/user-access-dialogs.tsx`: revoke dialog description.
- `frontend/src/features/ai-providers/providers-tab.tsx`: provider list gap 6.
- `frontend/src/features/admin-settings/variables-tab.tsx`: secondary mono cells, column widths 120/56.
- `frontend/src/features/settings/index.tsx`: Profile breadcrumb.
- `frontend/src/features/cluster/index.tsx`: service card padding.
