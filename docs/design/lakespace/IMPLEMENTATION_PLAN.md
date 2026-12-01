# LakeSpace redesign and rebrand: implementation plan

Status: **approved 2026-12-01**; implementation stages in progress. This file
is the plan the owner approved. It is written by hand and is
not part of the generated package; a `handoff.py` mirror leaves it in place
(see risk R14).

Branch: `feat/lakespace-redesign`, from `origin/main` (owner decision,
2026-12-01). The first commit brings `docs/design/lakespace/` and the
DESIGN.md section 0 / `frontend/AGENTS.md` notes over from `9248974c`, without
the 22 Native Dataviz commits of `feat/dataviz-native`.

Binding owner decisions:

- Product Nova → **LakeSpace**, Studio → **LakeStudio**, assistant Neva → **Astro**.
  This replaces the "separate decision" notes in DESIGN.md 0.3 and
  `frontend/AGENTS.md`. Stage 2 updates both notes.
- The whole UI moves to LakeSpace through the DESIGN.md 0.3 cutover: one theme,
  `theme.css` values replaced by LakeSpace tokens, no flag and no old/new mode.
- "Exactly the same": every page with a frame matches it at frame size, light and
  dark. At Compact it matches the `Responsive ·` frames. Every remaining
  difference is written down with its reason.
- Only the UI is rebranded. API, SQL, `novaduck`, package names, env vars,
  database/schema names, opaque IDs, internal paths, and StarRocks, Ranger and
  ACCOUNTADMIN flows stay the same.

Sources, in order of authority: `tokens.json` for values, `SPEC.md` /
`spec.json` for the geometry of each component part, the shell and the
patterns (padding, gap, alignment, radius, border sides, shadow, icon size,
text style), `RULES.md` for behaviour and token use, the generator and
`.figcraft` for remaining geometry, images for composition. `SPEC.md` arrived
in `e29f71ae` (owner commit `71c03f1e`); it moved the radius scale to radius
by role (4, 6, 7, 8, 10, 12, 14), the content surface to 12 and dialogs to 14.

How the evidence was gathered: the routes in `frontend/src/routes/`, the
feature folders, `theme.css`, `fonts.css`, `index.html`, the lint gate files and
`screens/INDEX.md`. Feature presence was checked by searching source for the
designed control. That is good enough for planning, not for sign-off: each page
stage re-checks its rows against the running page before it records a gap.

---

## 0. Base: main vs feat/dataviz-native

Decided: **main**. Kept here so the consequences stay recorded.

| | (a) from `main` + package from `9248974c` (chosen) | (b) from `feat/dataviz-native` |
| --- | --- | --- |
| Theme the cutover starts from | Graphite primary + steel-blue `--brand` (PR #244/#248), wordmark spark (#249) | Older brick-red/orange theme, 165 commits behind main |
| Native Dataviz QA rounds 7–9 (22 commits) | Not included. They land on main through their own PR; this branch then rebases. Dataviz pages are restyled from main's code, so those 22 commits will conflict with the Dataviz page stage if they land later (same files: `native-dataviz/**`, `studio/dataviz/**`). | Included, but the branch would first have to absorb 165 main commits, including the theme rewrite, which conflicts with every page |
| Conflicts | Only design docs (section 0 applied cleanly onto main's DESIGN.md). | Large: theme.css, index.css, DESIGN.md, sidebar, wordmark |
| Delivery | PR to main | PR to main that also carries 22 unreviewed dataviz commits |

**Risk to watch:** if the dataviz-native branch merges into main while this work
is in progress, the Dataviz/Dashboards page stage (5i) must be redone on top of
it. Doing stage 5i last keeps that cost low.

### The ~87 MiB design package in Git, without LFS

Measured from the tree of `9248974c`: 787 files, 87 MiB in total.
`LakeSpace Design System.figcraft` is 25 MiB; `screens/` is 31 MiB and
`screens-dark/` 29 MiB of WebP; `source/` is 1.3 MiB.

- GitHub refuses files over 100 MiB and warns over 50 MiB. The largest file is
  25 MiB, so a push succeeds without LFS.
- Every clone gets the 87 MiB, and **every regeneration adds about 87 MiB of new
  blobs** (the package README already says to commit a refresh only with a
  design change the frontend needs). WebP and `.figcraft` do not delta-compress well.
- No `.gitattributes` entry is needed for correctness. If history size becomes a
  problem later, the owner can move `*.figcraft` and `screens*/**` to LFS or to
  release assets; that needs `git-lfs`, which is not installed here and which
  this plan does not install.
- Recommendation: keep it in Git as committed now. During this work do not
  regenerate the package unless the owner changes the design.

---

## 1. Route ↔ frame map

Frame IDs come from `screens/INDEX.md`. "States" lists the open-state frames
from `STATES.md` the page must also build. Every page also uses the shell
frames (S1–S5, 80, 82) and the empty/loading/error patterns of frame 83.

### 1a. Product route → design frame

| Route | Feature (owner) | Frame | States to build | Notes |
| --- | --- | --- | --- | --- |
| `/sign-in` | `auth/sign-in` | 00 | – | Splash and password-change flow have no frame: use 00 + 81 form dialog |
| `/` | `dashboard` | 01 | 01a–01e | Product Home has search, quick actions, recent work, docs matches, samples. Frame has metric cards, query volume chart, Pinned, Activity, Customize. See gaps G1–G4 |
| `/workspaces` (SQL) | `workspaces` | 02, 02b–02h, 02s–02z | 02i–02r | Workspace panel 244, editor toolbar 38, status bar 28 (§10) |
| `/workspaces` (notebook file) | `workspaces/notebook` | 03 | 03a–03d | Document column 740, outline rail 168 |
| `/database-explorer` | `database-explorer` | 04, 04h, 04r, 04j–04q, 04i | 04a–04g | Product tabs today: Information, Preview. Frame opens on Insights, tabs Columns/Preview/Lineage/Access/DDL. See G6 |
| `/database-explorer` (stage node) | `database-explorer/stage-files-panel` | 06 | 06a–06c | |
| `/stages` | `stages` | 06 | 06a–06c | Design has no Stages page; stages live in the explorer (§10a). Keep the route working, restyle with 06 |
| `/functions` | `functions` | 07 | 07a, 07b | Same: design puts Functions in the explorer. Keep the route, restyle with 07 |
| `/connections` | `connections` | 05 | 05a–05d | Not in today's sidebar; frame puts it under Develop |
| `/external-catalogs` | redirect → `/connections` | – | – | Redirect stays |
| `/tasks` | `task-orchestration`, `tasks` | 08 | 08a–08e | Paginated table (§7) |
| `/tasks/$graphId` | `task-orchestration` | 09 | 09a–09c | |
| `/agents` | `agents` | 10 | 10a–10d | List rows (§8) |
| `/agents/$agentId` | `agents/agent-builder-page`, `agent-detail/*` | 11, O1–O5 | 11a–11f | Product tabs: Overview, Configuration, Access, Observability, Improve. Frame tabs: Configuration, Data, Tools, Evaluations, Usage, Observability. See G9 |
| `/agents/skills` | `agents/skills-registry-page` | 12 | 12a, 12b | |
| `/agents/tools` | `agents/tools-registry-page` | 13 | 13a–13c | |
| `/semantic-views` | `intelligence` (section=semantic) | 14 | 14a | |
| `/semantic-views/$viewId` | `intelligence/semantic-view-route-page` | 15 | 15a–15f | |
| `/semantic-views/builder` | `agents/semantic-builder-page` | **no frame** | – | Closest: 14a dialog + 15 detail layout |
| `/business-ontology` | `ontology` | 16 | 16a–16f | Product is 8 tabs (Overview, Concepts, Derived, Checks, Proposals, Evaluation, Releases, Domains); frame is a diagram with a concept panel. See G10 |
| `/ai-search` | `intelligence` (section=search) | 17 | 17a, 17b | |
| `/entities` | `intelligence` (section=entities) | 18 | 18a | |
| `/feature-store` | `intelligence` (section=features) | 19 | 19a–19c | |
| `/ml-models` | `ml-models` | 20 | 20a, 20b | |
| `/users` | `users` | 40 | 40a–40c | |
| `/users/$username` | `users/user-detail` | 41 | 41a–41c | |
| `/roles` | `roles` | 42 | 42a | ACCOUNTADMIN cannot be copied or nested (unchanged guard) |
| `/roles/$name` | `roles/role-detail` | 43 | 43a–43c | |
| `/access-control` | `access-control` | 44 | 44a–44d | |
| `/monitoring/audit` | `monitoring/audit-trail` | 45 | 45a–45c | Today it is in the sidebar twice (Access Control › Audit and Monitoring › Audit Trail). Frame: Governance only |
| `/monitoring/ai` | `monitoring/ai` | 50 | 50a, 50b | |
| `/monitoring/queries` (tabs running, history, cost, autopilot) | `monitoring/queries` | 51 | 51a–51e | Redirects `/active-query`, `/query-history`, `/query-cost`, `/monitoring/{index,active,autopilot}` stay |
| `/monitoring/loads` | `monitoring/data-loads` | 52 | 52a | |
| `/monitoring/cluster` | `cluster` | 53 | 53a | |
| `/monitoring/health` | `monitoring/health` | 54 | 54a | |
| `/monitoring/tasks` | redirect → `/tasks` | – | – | |
| `/migration` | `migration` | 55 | 55a, 55b | Moves from Operations to Admin (§10c) |
| `/ai-providers` | `ai-providers` | 60 | 60a–60d | Stored key masked, Replace key only (unchanged secret rule) |
| `/settings` | `admin-settings` | 61 | 61a, 61b | |
| `/settings/profile` | `settings` | 62 | 62a, 62b | |
| `/docs` | `docs/docs-page` (home) | **no frame** | – | Closest: 70 layout with a list of sections |
| `/docs/$section/$slug` | `docs` | 70 | – | |
| `/studio` (chat) | `studio/studio-chat` | L1–L11 | L2, L2b, L3, L3b, L7, L7b, L8, L11 | Composer per §10b: no Deep research button, no approval-mode control. See G13 |
| `/studio` (Capabilities) | `studio/studio-capabilities` | C1–C4b | C1b, C2, C4b | Product tabs: Skills, MCP Connectors. Memory tab is in design, memory exists as a dialog (G14) |
| `/studio` (News) | `studio/news` | N1–N6b | N4a–N4c, N6a | |
| `/studio` (Artifacts view = native dashboards) | `studio/studio-artifacts` → `native-dataviz/dashboard` | D1–D18 | D9–D18 | Product calls the dashboard list "Artifacts". Design: Dashboards and Artifacts are separate items. See G15 |
| `/studio?tab=dataviz` | `studio/dataviz`, `native-dataviz` | D4, D5, D5b (closest) | – | Dataset/chart authoring has no exact frame; uses D4 build pane pattern |
| Astro panel (every console page) | `assistant` | A1–A8, 82 | A6, A6b, A6c, A5b | 352 px default, 320–720 resize (§10d) |
| Command menu (⌘K) | `components/command-menu` | 80 | – | |
| Dialogs (all pages) | `components/ui/dialog`, `confirm-dialog` | 81 | – | |
| Error pages (404, 500, …) | `errors` | **no frame** | – | Use 83 error pattern |
| Connection info dialog | `components/connection-info-dialog` | **no frame** | – | Use 81 form dialog |
| Config drawer / theme switch | `components/config-drawer`, `theme-switch` | **no frame** | – | Appearance lives in the account menu (82, L11); see G18 |

### 1b. Design frame → product route

| Frames | Route | In product? |
| --- | --- | --- |
| Foundations, Icons, Components, Patterns | – (system) | Built in stages 2–3 |
| 00 | `/sign-in` | Yes |
| 01, 01a–01e | `/` | Partly: page exists; metric cards, Pinned, Activity, Customize, metric ⋯ menu not (G1–G4) |
| 02, 02b, 02e, 02h, 02i–02r | `/workspaces` | Mostly. Missing: tab rename popover via ⋮ and tab menu items (02f), Query details tab (02n), result-grid distribution strip (02h header), Astro edit review per hunk exists in part (`rewrite-review`) |
| 02c, 02d, 02g | `/workspaces` | Shared workspaces and file history exist; switcher menu (02c), Create workspace dialog with member access pills (02d) need checking against the sharing API |
| 02s–02v (split editors) | `/workspaces` | **Not in product yet** (G7) |
| 02w–02xb (Ask Astro on a selection) | `/workspaces` | Yes (attach query to assistant) |
| 02y, 02z (Run all) | `/workspaces` | Run all exists in notebooks; SQL run-all to be checked |
| 03, 03a–03d | `/workspaces` notebook | Yes |
| 04, 04a–04g, 04h–04r, 04i | `/database-explorer` | Partly: tree, preview, metadata, lineage exist. Insights tab with popularity, top roles/people, storage cards **not in product** (G6) |
| 05, 05a–05d | `/connections` | Yes |
| 06, 06a–06c | `/database-explorer`, `/stages` | Yes |
| 07, 07a, 07b | `/database-explorer`, `/functions` | Yes |
| 08, 08a–08e | `/tasks` | Yes; templates (08b) and bulk bar (08d) to be checked |
| 09, 09a–09c | `/tasks/$graphId` | Yes |
| 10, 10a–10d | `/agents` | Yes; templates (10b) and sort menu (10c) to be checked |
| 11, 11a–11f | `/agents/$agentId` | Partly; tab set differs (G9) |
| O1–O5 | `/agents/$agentId` Observability | Yes (observability tab, thread trace view); search in trace (O4) and full view (O5) to be checked |
| 12–20 with states | Intelligence routes | Yes, except 16 diagram layout (G10) |
| 40–45 with states | Access routes | Yes |
| 50–55 with states | Monitor routes | Yes; AI Monitoring export (50b) to be checked |
| 60–62 with states | Admin routes | Yes |
| 70 | `/docs/$section/$slug` | Yes |
| 80, 81, 82, 83 | Shell, dialogs, account/role menu, states | Yes |
| S1 Notifications | Shell | **Not in product yet** (G5) |
| S2, S3 Collapsed rail + flyout | Shell | Collapse exists; flyout per section is new UI on existing data |
| S4 Sidebar by role | Shell | Section hiding by role: to be checked against today's role-based nav |
| S5 Customize sidebar | Shell | **Not in product yet** (G5) |
| A1–A8 | Astro panel | Yes, except approval-mode control (A6c) to be checked (G12) |
| L1–L11 | `/studio` chat | Yes; @ mention restricted to Semantic views and Files (§10b) is a behaviour change (G13) |
| C1–C4b | `/studio` Capabilities | Skills, MCP: yes. Memory tab: memory exists, not as a tab (G14) |
| F1–F4c My files (inside L/LakeStudio · Chat page and M22/M23) | – | **Not in product yet** (G16) |
| AR0–AR10d Artifacts (sheet, doc, slides, canvas, whiteboard, region edit) | – | **Not in product yet** (G15). Today's "Artifacts" view is the dashboard list |
| N1–N6b | `/studio` News | Yes; edition picker (N6a) and live update (N4b) to be checked |
| D1, D1b, D2, D4–D11, D14–D16 | `/studio` Dashboards | Yes in Native Dataviz: home, editor, data pane, calculated fields, Astro on dashboards, publish, share by role, conditional formatting, drill, filters. Favorites (D1) to be checked |
| D3 free layout, D12–D13 shapes and connectors, D17 bookmarks/selection pane, D18 tooltip page and what-if | – | **Not in product yet** (G17) |
| P1–P12b, T1–T4 | Compact / Medium layouts of the routes above | Stage 6 |
| M1–M25, except M17–M23 | Compact LakeStudio | Stage 6; M17–M21 (artifacts) and M22–M23 (My files) follow G15/G16 |
| R0 | Responsive rules board | Reference only |

---

## 2. Theme and component inventory

### 2a. `theme.css` variables → LakeSpace tokens

Starting point: the DESIGN.md 0.3 table (with the `--brand` and `--brand-mark`
rows added in this branch's first commit). Light and `.dark` both come from
`tokens.css`. Variable names stay, so components keep working.

| Variable today (main) | LakeSpace token | Note |
| --- | --- | --- |
| `--background` | `bg/canvas` `#EFEFF1` / `#0E0E10` | Pages that paint `bg-background` as their content colour must move to `--card` (the surface) or they turn grey. Audit in stage 4 |
| `--card`, `--popover`, `--surface-2`, `--surface-3` | `bg/surface` | |
| `--surface-1` | `bg/subtle` | |
| `--secondary`, `--muted` | `bg/muted` | |
| `--accent` | `bg/selected` | |
| `--accent-foreground` | `accent/lake` | Product uses it as text on `--accent` |
| `--foreground`, `--card-foreground`, `--popover-foreground`, `--secondary-foreground` | `text/primary` | |
| `--ink-secondary` | `text/secondary` | |
| `--muted-foreground` | `text/muted` | |
| `--border`, `--surface-border` | `border/default` | |
| `--input` | `border/strong` | |
| new `--border-subtle`, `--border-shell` | `border/subtle`, `border/shell` | Rows and shell edges (§5) |
| `--primary` | `action/primary` | Was graphite; becomes Lake |
| `--primary-foreground`, `--brand-foreground` | `text/inverse` | |
| `--brand`, `--ring`, `--viz-highlight` | `accent/lake` | One accent |
| new `--primary-hover` | `action/primary-hover` | |
| `--destructive`, `--danger` | `status/danger` | |
| `--success-strong`, `--warning-strong`, `--info-strong` | `status/success`, `status/warning`, `status/info` | |
| `--success`, `--warning`, `--info` (fill role) | `status/*` with `status/*-bg` | Status is a dot + label on the soft bg (§4) |
| `--chart-1` … `--chart-7` | `chart/1` … `chart/7` | |
| `--chart-8`, `--chart-9`, `--chart-tone-1…6` | **no token** | Owner/design decision D5 |
| `--code-keyword/string/number/comment` | `code/*` | |
| `--code-function/type/attr`, `.sql-code-block` overrides | **no token** | Map to `code/keyword` / `text/primary` unless the design adds tokens (D5) |
| `--tool-*` (6) | `tile/*` (lake, rose, amber, green, teal, slate) | Icon tiles tell categories apart (§4) |
| `--pill-discrete*`, `--pill-continuous*` | `tile/lake`, `tile/teal` + bg | |
| `--viz-mark/line/reference/grid/axis` | `text/muted`, `border/subtle`, `border/strong` (§10 chart rules) | |
| `--search-highlight*` | **no token** | Closest: `status/warning-bg` + `text/primary`; D5 |
| `--editor-selection`, `--editor-surface-clear` | `bg/selected`, transparent | Monaco needs hex; generated from tokens |
| `--tooltip-neutral` | `ink` | Tooltips are ink (§4) |
| `--shell-backdrop`, `--shell-pane-tint`, `--sidebar-navigation-*`, `--inset-*` | **removed** | No glass (§5). The Nova Glass Shell section of DESIGN.md goes |
| `--brand-mark`, `--brand-mark-accent` | **removed** | LakeSpace logo uses `ink` |
| `--weight-medium` 450/500, `--weight-semibold` 550/600 | 500, 500 | `--font-weight-bold`/`heading` → 500 |
| `--radius` 0.625rem and `sm/md/lg/xl` | `radius/control` 8, `menu` 10, `card` 12, `surface` 16; dialogs 14 (§9a) | Tailwind `rounded-*` names stay, values change |
| fonts: Inter, IBM Plex Sans, JetBrains Mono (Google Fonts) | Geist, Geist Mono, self-hosted | See 2c |
| new | `--shadow-surface`, `--shadow-popover`, `--shadow-dialog`, `--scrim-dialog`, `--row-*`, `--control-*`, `--space-*` | From tokens.css |
| `@utility type-*` (display, answer, figure, title, …) | `.type-*` from tokens.css (17 styles) | Same names collide (`type-display`, `type-body`); the old ones are replaced, not kept |

Disagreement to report (authority rule): `RULES.md` §10 gives removed diff
lines `#FDEDED`, but no token has that value (`status/danger-bg` is `#FEF1F1`).
The token wins; the design should confirm.

### 2b. Components (`frontend/src/components/ui`) → LakeSpace Components page

| In use today | LakeSpace component | Change |
| --- | --- | --- |
| `button` | Button (Primary, Secondary, Ghost, Danger × md/sm), Icon button | Heights 26/22, label Medium, icon left; `outline`/`link` variants map to Secondary/Ghost |
| `input`, `password-input`, `textarea`, `searchable-select` search | Input (Default, Filled, Focus, Error, Disabled), Search field, Textarea | Field height 28 |
| `select`, `select-dropdown`, `searchable-select` | Select | |
| `checkbox`, `radio-group`, `switch` | Checkbox, Radio, Switch | Lake when on |
| `badge`, `status-badge`, `status-tone` | Badge (status pill: 6 px dot + Caption), Tag, Chip, Count | Status always dot + label |
| `avatar` | Avatar 20/24/32 × 5 tones | |
| new | Icon tile (6 tints × 24/28/32), Trend, Kbd, Step dots, Inline stat, Property row, Activity item | |
| `sidebar` (shadcn) | Nav item, Nav group (Open/Closed) | See 2d |
| `tabs` | Tab (2 px ink underline), Segment (with counts) | |
| workspace tab strip | Editor tab (Default/Active, unsaved dot) | |
| page header breadcrumbs | Breadcrumb | |
| `dropdown-menu`, `context-menu`, `command` | Menu item, Menu item / described | 28 / 40 rows, radius 10, popover shadow |
| `tooltip` | Tooltip (ink) | |
| `sonner` | Toast | |
| `alert` | Callout (Info, Success, Warning, Danger) | |
| `metric-card` | Metric card | |
| `table`, `data-table/*` | Table header cell (30), Table cell (34), pagination footer | No zebra, no vertical lines (§7) |
| list-like cards in features | List row (52, §8) | New shared component |
| `empty-state`, `loading-overlay`, `skeleton` | Empty state, Skeleton row | |
| `dialog`, `alert-dialog`, `confirm-dialog` | Dialog 440/480/520–600, footer 52 (§9a, frame 81) | |
| `sheet` | Drawer (right sheet, 8 px inset, 420–480, radius 14) | |
| `popover`, `calendar`, `date-picker` | Popover, Date range (§9a) | |
| `progress` (inline today) | Progress | |
| `card` | Card (radius 12, 1 px border, no shadow) | |
| `assets/logo.tsx`, `assets/wordmark.tsx` | Logo mark, Logo | New LakeSpace mark; phoenix PNGs retire |
| `components/ai-elements/*`, `assistant/*` cards | Astro components board A8 | |
| `ui/map/*` | no frame | Restyle with tokens only |

### 2c. Fonts

`index.html` loads JetBrains Mono from Google Fonts today (not self-hosted) and
`fonts.css` self-hosts Inter and IBM Plex Sans. LakeSpace: Geist and Geist Mono
only, weights 400 and 500.

- Source: the OFL-licensed Geist release (npm `geist` or `@fontsource-variable/geist`
  and `geist-mono`), copied as WOFF2 into `public/fonts/` with its licence, the
  same way Inter is today. The Google Fonts `<link>` and the Inter/Plex files go.
- `check-licenses.mjs` already allows OFL. The bundle check must still pass.

### 2d. Shell

| Today | LakeSpace |
| --- | --- |
| shadcn `Sidebar` with the Nova Glass Shell: backdrop gradient, tinted chrome, blur, inset pane | Sidebar 212 px directly on the grey canvas, no panel, border or blur; active item white pill with lake icon (§5, §9) |
| Groups: General (Home), Data Management (Workspaces, Database Explorer, Tasks, AI & ML › …), Access Control, Administrator, Operations › Monitoring | Home, Studio, then 7 sections: Develop, AI, Semantics, Machine learning, Governance, Monitor, Admin (§10c). Docs and the account card at the bottom |
| Page `Header` 64 px with sidebar trigger, per page | Top bar 44 px on the canvas: breadcrumb, search ⌘K, role switcher (white pill, green dot), Astro ghost button, notifications |
| Collapsed sidebar: shadcn icon mode | 44 px icon rail, one icon per section, ink tooltip, section flyout (S2, S3) |
| Page content on `SidebarInset` | One white content surface: radius 12/16, `border/shell`, `shadow-surface`; an inspector is a right column inside it |
| Assistant dock (`AssistantDock`) | Astro right panel 352 (320–720) |
| Studio's own sidebar (`studio-sidebar`) with New chat, News, Artifacts, Capabilities, threads | LakeStudio sidebar: New chat, News, Dashboards, Artifacts, My files, Capabilities, Recent, Back to LakeSpace, account menu |
| Phoenix logo, `Nova` wordmark with spark | LakeSpace logo mark + wordmark (Components › Logo) |

IA changes in the sidebar (all routes stay):

- Studio and Dataviz move out of "AI & ML" to the top-level **Studio** item.
- Connections is added under Develop.
- Migration moves to Admin.
- Audit appears once, under Governance.

---

## 3. Rebrand inventory

Counted on main (non-test source, excluding `/docs` content unless stated):

- `Nova`: 189 lines in 105 files.
- `Neva`: 56 lines in 30 files.
- `Studio`: 105 lines in 65 files.
- Tests naming them: 32, 23 and 20 files.
- `/docs` content: 61 files say Nova, 6 say Neva, 21 say Studio ("Nova Studio" 20 times).
- Backend: `Neva` in 75 lines (25 files), `Nova` in about 1,000 lines (307 files),
  mostly code comments and SQL error text.

### 3a. Safe to change (user-visible text) → done in stage 4b

| Where | Examples | Becomes |
| --- | --- | --- |
| `index.html` | `<title>`, `meta title`, `og:title`, `twitter:title` "Nova"; favicon set and apple-touch icon | LakeSpace; new icon set from the Logo mark |
| `public/images/` | `nova-mark-*.png`, `nova-phoenix-master*.png`, `BRAND.md` | LakeSpace mark assets. Old files removed once nothing uses them |
| `assets/wordmark.tsx`, `assets/logo.tsx` | `Nova ${label}` | LakeSpace / LakeStudio |
| Sidebar data | "Nova Studio", section "Nova AI" | Studio item (see D1), sections per §10c |
| Sign-in | "Sign in to Nova", "Welcome to Nova!", "Opening Nova", "Nova Enterprise Intelligence OS illustration", "Nova phoenix" alt | LakeSpace wording, without the exclamation mark (§11) |
| Assistant (`assistant/*`) | "Ask Neva", "Neva", "Fix with Neva", "Neva can make mistakes. Check important details.", "How can I help you with Nova?", "From Nova's guides" | "Ask Astro", "Astro", "Fix with Astro", "Astro can make mistakes. Double-check what matters." (§10d) |
| Workspaces, notebook | "Attach to Neva", "Query attached to Neva", "Neva suggests …", "from Neva", "Runs in Nova", "Computed by Nova", "Nova data is read as …" | Astro / LakeSpace |
| Studio | "Nova Studio chat/Dataviz" aria labels, "Message Nova", "Create a skill with Nova", "Work on this dashboard with Neva", "Nova Dataviz assistant", "Nova refused the edited request" | LakeStudio / Astro |
| Agents, ontology, intelligence, access control, monitoring, cluster, connections, stages, explorer | "Open in Nova Studio", "Nova proposes…", "Decided by Nova", "Nova services", "Nova scheduler", "Stored in Nova", "Nova Catalog", "Nova schema", "created outside Nova", "Everything Nova manages" | LakeSpace / LakeStudio / Astro by meaning: the product as subject becomes LakeSpace; something the assistant proposes becomes Astro |
| Docs app | "Nova docs", "Nova documentation", "Back to Nova", nav titles "Nova Studio", summaries | LakeSpace docs, LakeStudio |
| `/docs` content (75 files) | prose "Nova", "Nova Studio", "Neva", screenshots/labels | Updated in the same change as each label (AGENTS.md rule). Every SQL/Python example re-run live before it is called working |
| `connection-info-dialog` | "Your Nova account…", "Nova · Account information", "…your Nova username and password" | LakeSpace |
| Monitoring AI | "Nova Studio / Assistant" source label (`monitoring/ai/api.ts`) | Display label only; the source key stays |

### 3b. Must stay (identifiers and contracts)

- HTTP header `X-Nova-Run-ID` (`agents/api.ts`), API paths, query keys, route
  paths (`/studio` stays `/studio`), storage/cookie keys, `data-*` hooks.
- Output kind keys such as `nova:` in `notebook/outputs.tsx`. Only the label text changes.
- `novaduck`, `nova_runtime`, Python/JS package names, `NOVA_*` env vars,
  `NOVA_SYSTEM`, `nova_control.nova_meta`, `default_catalog`, `__nova_stream_…`,
  and every SQL keyword or function name. In docs these stay inside code.
- File, folder, component and type names (`neva-mark.tsx`,
  `neva-surface-hook.ts`, `NevaFeedback`, `features/studio/`). Renaming code is
  not needed for a UI rebrand and would only churn imports. The exception is a
  component that renders the name: it keeps its file name and changes its text.
- `frontend/package.json` name and the `skills/nova-page-layout` skill name.
- StarRocks, Ranger and ACCOUNTADMIN wording and flows.
- Backend SQL error text such as "SET GLOBAL is not supported through the Nova
  MySQL proxy". This is user-visible, but it belongs to the SQL/proxy contract,
  and tests and docs quote it. Owner decision D3.
- Assistant persona prompts in `backend/app/modules/assistant/service.py`
  and `skills.py` ("You are Neva, the built-in assistant for the Nova data and
  AI platform"). If they stay, Astro introduces itself as Neva. Changing them is
  backend + agent-behaviour work (eval trajectories). Owner decision D3.
- Model-facing prompt text in `studio/runtime/components/*.ts` (descriptions
  the model reads). Same treatment as the persona: decision D3.

No outbound email or system-notification text exists. A search for SMTP and
email sending in `backend/app` found nothing.

---

## 4. Gaps and risks

### 4a. In the design, not in the product (record, do not build)

The UI for these is not built. Where a page frame contains one, the page
matches everything else and the difference is recorded.

| ID | Design | Frames |
| --- | --- | --- |
| G1 | Home metric cards with trend and ⋯ menu (Queries today, Rows scanned, Failed tasks, AI tokens) | 01, 01d. Data may exist in monitoring APIs; if a backend call is needed, it is a gap |
| G2 | Home "Pinned" with add-item picker | 01, 01e |
| G3 | Home "Activity" feed | 01 |
| G4 | Home Customize dialog | 01b |
| G5 | Notifications popover, Customize sidebar | S1, S5 |
| G6 | Explorer Insights tab (classification, top queries/roles/people, popularity meter, storage and writes) and its per-object cards | 04, 04h–04r |
| G7 | Split editor groups, resize, drag a tab to split | 02s–02v |
| G8 | Tab ⋮ rename popover, full tab menu, Query details tab, result-grid distribution strip | 02e, 02f, 02n, 02h. To confirm per item |
| G9 | Agent tabs Data, Tools, Evaluations, Usage as drawn. The product has Overview/Configuration/Access/Observability/Improve. Restyle the product's tabs and record the mismatch; do not restructure features | 11, 11a–11d |
| G10 | Ontology concept diagram with domain regions, focus and relation hover. The product has 8 data tabs. Restyle the tabs; the diagram is a gap unless the product has a graph view | 16, 16e, 16f |
| G11 | AI Monitoring export | 50b. To confirm |
| G12 | Astro approval-mode control | A6c. To confirm |
| G13 | LakeStudio @ mention limited to Semantic views and Files; no Deep research button. Product has a deep-research card and broader mentions. Removing features is a product change: owner decision D4 | L2, §10b |
| G14 | Capabilities › Memory tab (switch, search, scope, Add/Clear all) | C4, C4b. Memory exists as a dialog; moving it to a tab is UI only if the API supports list/edit/delete |
| G15 | LakeStudio Artifacts: sheet, doc, slides, canvas, whiteboard, region edit, AI cursor, version review, artifact share | AR0–AR10d, M17–M21 |
| G16 | My files and the Attach menu "From My files" | F1–F4c, M22, M23 |
| G17 | Dashboards free layout, shapes, connectors, Layers pane, bookmarks and selection pane, tooltip pages, what-if | D3, D12–D13, D17, D18, M12 |
| G18 | Appearance in the account menu instead of a config drawer | 82, L11. UI move only, likely buildable |
| G19 | Dashboard sharing with people and general link access. Owner decision 2026-11-08: dashboards follow roles, no sharing | D11, AR10c. The roles part is built; the people/link part is a recorded gap |

### 4b. Conflicts with gates and tests

- **A1–A3 stay.** A1 (no raw palette classes) and A2 (no hex outside
  `theme.css`) fit LakeSpace as they are. Their messages and DESIGN.md text
  move to LakeSpace names. The baseline (`eslint.design-system-baseline.json`)
  only shrinks. Monaco and other hex consumers keep the `read*Token` exception.
- **Proposed new gate A4, a tightening:** forbid `font-semibold`,
  `font-bold`, `uppercase`, `tracking-wide*` and `text-[9|10px]` in
  `src/**` (§2–3). Today there are 113 `font-semibold`, 15 `font-bold`,
  15 `uppercase`, 11 `tracking-wide*` and 7 sub-11px sizes. A4 lands in stage 2
  with a baseline of the files that still have them, and the baseline shrinks
  per page stage. Owner decision D6.
- `styles/theme-contrast.test.ts` checks main's token pairs and requires 3:1
  for every chart slot against `--card`. LakeSpace `chart/7` `#D4D4D8` is a
  de-emphasis grey and fails 3:1 on white. The test is rewritten for the
  LakeSpace pairs and still asserts AA text and 3:1 for data marks. `chart/7`
  may be used only for "other" and must carry a label. D5 confirms this; the
  assertion is not loosened silently.
- Browser tests assert the glass shell and today's classes:
  `components/layout/navigation-material.test.tsx` (735 lines),
  `studio/navigation-material.integration.test.tsx`,
  `ui/primitives.theme.test.tsx`, `wordmark.test.tsx`, `page-header.test.tsx`.
  They are rewritten to the LakeSpace contract (canvas, one surface, no blur),
  with assertions as strong as now.
- Label assertions: about 75 test files name Nova/Neva/Studio. They are updated
  with the labels, never deleted.
- Backend tests that quote UI labels (`test_neva_grounding`,
  `studio_capability` judges) only change if D3 changes the persona.
- `pnpm test:perf`: the Dataviz 60-item ≤ 8 ms drag gate is noisy on CI
  runners (known). Denser type must not change its result; compare with main
  and rerun, never loosen it.
- No snapshot or `toHaveScreenshot` tests exist, so visual checks are manual
  side-by-side screenshots (see Verification).

### 4c. Layout changes with wide reach

- **Density.** Body text goes from 14 px (`text-sm`, 1,235 uses) and 13 px to
  12 px; captions are 11 px (`text-xs` 993 uses → 11 px is close). Shared type
  utilities change once in stage 2. Pages still need checking for overflow and
  truncation.
- **Sidebar 212** (shadcn default is 256) and **top bar 44** (page `Header` is
  64 today). Every page loses its own header row; the page title moves into the
  content surface. The `nova-page-layout` skill's rules still hold, because the
  top bar stays visible and the content scrolls inside the surface.
- **Background semantics.** `--background` becomes the grey canvas. Any page or
  panel painting `bg-background` as its content colour turns grey, so stage 4
  audits these.
- **Shadows.** 133 `shadow*` uses: cards lose them, and only floating layers
  keep one (§5).
- **Radii** change globally through the Tailwind scale.
- **Status colours** become dot + label everywhere (`status-badge`).
- **Dashboards keep the light theme** in dark mode (§5a). This is a behaviour
  change for Native Dataviz report pages.

### 4d. Other risks

- R1. **Main moves fast**: 1 commit landed during this analysis. Fetch and merge
  `origin/main` before every commit and rerun the affected checks (root AGENTS.md).
- R2. **Concurrent UI work**: other sessions may edit the same pages. Merge
  conflicts are resolved by keeping their behaviour and reapplying the styling.
- R3. **Disk**: 19 GB free. `node_modules` through pnpm is mostly hard links.
  Screenshots go to the session scratchpad and are deleted after each report.
  Only the key side-by-side images are attached.
- R4. **The dev stack** is the existing one (host dev servers + `docker` project
  infra). No containers are started, stopped or recreated. If it is not up, I
  ask instead of starting it.
- R5. **The Native Dataviz merge** (section 0) can force a redo of stage 5i.
- R6. **"Exactly the same" against real data**: frames show sample data. The
  comparison is on layout, sizes, spacing, tokens, type, icons, labels and
  states, not on numbers or names. Data differences are not recorded as gaps.
- R7. **Generated `.figcraft` geometry** needs the FigCraft MCP, which failed to
  connect in this session (`figcraft-live` did connect). Geometry comes first from
  `source/*.mjs`, which is enough.
- R14. **The plan file in a generated folder**: `handoff.py mirror()` deletes
  and recreates only the `screens*/` and `source/` subfolders and overwrites
  the named top-level files, so this plan survives a mirror. The mirror writes
  to the main checkout (`~/Public/Research/nova`), not to this worktree, so a
  regeneration shows up there as unrelated changes.

---

## 5. Work order and size

Changed from the default order in one place: the **text rebrand moves before
the pages** (stage 4b). Frames carry LakeSpace and Astro labels, so a page can
only match its frame once the labels are right, and `/docs` must change in the
same change as each label anyway. Responsive work stays after the pages,
because each Compact layout reuses that page's desktop components.

Sizes: S ≤ ½ day, M ≈ 1–2 days, L ≈ 3–5 days, XL > 1 week of focused work. Each
stage ends with a commit (or several), the frontend gates, screenshots and a
report. I wait for approval between stages.

| Stage | Scope | Size | Done when |
| --- | --- | --- | --- |
| 1 | This plan; design package on the branch | S | Approved |
| 2 Foundation | `theme.css` light + `.dark` from tokens; Geist/Geist Mono self-hosted (400/500); type scale utilities; radii, spacing, shadows, scrim; glass shell tokens removed; DESIGN.md sections 1–6 rewritten as LakeSpace (still in Indonesian, like the rest of DESIGN.md) and the 0.3 notes updated for the approved rebrand; `frontend/AGENTS.md` note updated; A1–A3 text and baseline; A4 if D6 says yes; contrast test rewritten | M | Gates green; Foundations frames (type, colour, spacing) reproduced in a test page or Storybook-free fixture and compared |
| 3 Components | Every component of the Components page with its drawn states (2b), plus List row, Drawer, Dialog sizes, Date range, Filter popover, Bulk bar | L | Each component compared with the Components frame in light and dark; unit/browser tests updated |
| 4a Shell | Sidebar 212 with 7 sections and role-based hiding, collapsed rail + flyout, top bar 44 (breadcrumb, ⌘K, role switcher, Astro, bell placeholder only if G5 is decided), content surface, account menu (82), LakeSpace logo + wordmark, favicon set, title/meta | M | 01 shell region, S2, S3, S4, 80, 82 matched |
| 4b Rebrand text | All of 3a across the UI and `/docs` (live-run examples); test label updates | M | No user-visible Nova/Neva left outside the D3 list; docs browser tests green |
| 5a Home | 01 + states that exist | S–M | |
| 5b Workspaces + Notebook | 02, 02b–02h, 02w–02z, 02i–02r, 03, 03a–03d | XL | Largest stage: IDE panels, result grid, chart view, diff review |
| 5c Database Explorer, Connections, Tasks | 04*, 05*, 06*, 07*, 08*, 09* | L | |
| 5d Intelligence | 10–20, 11a–f, O1–O5, 12–20 states | L | |
| 5e Access | 40–45 with states | M | |
| 5f Monitor | 50–55 with states | M | |
| 5g Admin | 60–62 with states | S–M | |
| 5h Sign in + Docs + overlays | 00, 70, docs home, 80, 81, 83, error pages | M | |
| 5j Astro panel | A1–A8, 82 Astro part, A5b, A6, A6b | M | |
| 5i LakeStudio | L1–L11, C1–C4b, N1–N6b, D1–D18 (built parts), sidebar | XL | Last, because of R5 |
| 6 Responsive | Compact/Medium/Expanded/Wide: P1–P12b, T1–T4, M1–M25 (built parts); bottom tab bars, sheets, 44 px targets | L | Each `Responsive ·` frame compared at 390 (and 820 for tablet) |
| 7 Final pass | Full gate run on the final source, every frame re-screenshotted, the difference log completed, PR opened when the owner says | M | |

Total: roughly 6–8 weeks of focused work. Stage 5 dominates.

### Verification per stage

- Gates: `pnpm lint`, `pnpm build`, `pnpm test:coverage`, `pnpm test:perf`,
  browser tests per `frontend/AGENTS.md`; docs browser tests when `/docs` changes.
- Visual: a Playwright script, kept outside the repo in the session scratchpad,
  opens each route on the running dev stack at 1440×900 in light and dark. It
  writes side-by-side PNGs (built | frame) and a difference log per frame. At
  Compact it uses 390×844 against `Responsive ·`.
- Interaction: keyboard reachability and the lake focus ring, AA contrast
  (automated from the token pairs plus axe on each page), no horizontal scroll,
  and 44 px targets at Compact.
- The difference log lives in this file under a "Frame match log" section,
  added from stage 3 on, one row per frame: matched / differs (reason) / gap ID.

---

## 6. Decisions needed from the owner

| ID | Question | My recommendation |
| --- | --- | --- |
| D1 | The frames label the LakeSpace sidebar item and links **"Studio"** ("Open in Studio") and call the app **LakeStudio** in its own sidebar and titles. The owner decision says Studio → LakeStudio. Which wins in the nav item? | Follow the frames: "Studio" as the short nav label, "LakeStudio" as the product name in titles, the wordmark and docs |
| D2 | Several frames show features that exist only as UI (Home metric cards, Pinned, Activity, Customize; Notifications; Customize sidebar). Should stage 5 build the UI when the data is already available from existing APIs, or record everything without a backend endpoint as a gap? | Build the UI only where an existing endpoint provides the data. Record the rest |
| D3 | The assistant persona prompt ("You are Neva … Nova platform"), model-facing component descriptions and backend SQL/proxy error text say Nova/Neva. Keep them (UI-only scope), or change the persona so Astro introduces itself as Astro? | Change the persona prompts and model-facing descriptions in a small backend change with agent gates and eval trajectories. Keep SQL/proxy error text |
| D4 | The design removes features the product has (Deep research button, broad @ mentions, approval-mode control in LakeStudio, Overview/Access/Improve agent tabs, ontology data tabs). Restyle what exists and record the difference, or remove product features to match? | Keep features and record the differences. Remove nothing without a separate decision |
| D5 | Missing tokens: `chart-8/9` and the tone ramp, `code-function/type/attr`, search highlight. Also `chart/7` fails 3:1 as a data mark. Ask the designer, or map to the nearest token (listed in 2a)? | Map to the nearest token now and list each mapping for the designer. Restrict `chart/7` to "other" with a label |
| D6 | Add lint gate A4 (no 600/700 weights, uppercase, tracking or sub-11px text) with a shrinking baseline? | Yes |
| D7 | Dashboards pinned to the light theme in dark mode (§5a) changes Native Dataviz behaviour. Apply? | Yes, it is in the design rules |

### 6a. Decisions (final, 2026-12-01)

The owner approved the plan and D1–D7 as recommended in the table above. They
are final. The stages run in the order of section 5 without a stop between
them. A status report goes to the owner at the end of each stage.

### 6b. Later decisions

| ID | Decision | Date |
| --- | --- | --- |
| D8 | Three light token values fail the AA gate: `status/danger` `#DC2626` on its soft background (4.38:1), and `chart/2` `#F59E0B` (2.15:1) and `chart/4` `#0EA5B7` (2.96:1) on white. Option A: nudge them to the nearest passing colour of the same hue (`#D12121`, `#D97706`, `#0E9AAB`) and record them in DESIGN.md 2.7 for the designer. The gate stays as it is. Owner's decision (final): option A, recorded in DESIGN.md 2.7 as a design disagreement for the designer. | 2026-12-01 |

---

## Status when paused (2026-12-01, superseded by the section below)

The owner paused the design work after stage 2 to focus on the Rust engine.
Nothing is half-done: stage 3 had not started.

**Done**

- Stage 1: this plan, approved with D1–D7 final.
- `e29f71ae`: the owner's SPEC commit (`71c03f1e`). `SPEC.md` / `spec.json`
  are a source of truth after `tokens.json`.
- Stage 2 Foundation (`4649341b`, merged with `origin/main` in `05668083`):
  - LakeSpace light/dark tokens in `theme.css` under the existing role names.
  - Radius by role from SPEC, and the D8 contrast nudge (owner decision, DESIGN.md 2.7).
  - Geist / Geist Mono 400/500 self-hosted; the old fonts removed.
  - Flat canvas shell: white active pill, Lake focus outline.
  - SPEC nav item and status badge.
  - Lint gate A4 with no baseline.
  - Every frontend gate passed (lint, build, coverage, perf); the one test fixed afterwards was rerun on its own (4/4).

**Next, in plan order**

1. Stage 3: base components to `SPEC.md` (button, input, select, tabs, menus, dialog radius 14, table, list rows, tooltip, toast, callout).
2. Stage 4a: shell (LakeSpace logo and favicon, top bar, nav groups, content surface).
3. Stage 4b: rebrand text, with `/docs`.
4. Stages 5a–5h and 5j: pages.
5. Stage 5i: LakeStudio.
6. Stage 6: Responsive.
7. Stage 7: Final.

**Open items**

- Remaining gradient and blur in `index.css` (`.nova-shimmer`, `.nova-mode-switch`, `faded-bottom`). Stage 3/4a.
- Dashboards pinned to `.light` (D7). Stage 5i.
- Backend Astro persona (D3). Stage 4b, with agent gates.
- `index.html` title/meta and every visible "Nova"/"Neva"/"Studio" label are unchanged until 4b.
- Sign in (00) and Home (01) do not match their frames yet; the stage 2 screenshots in the gitignored `.lakespace-shots/` show the gap.

**Mock vs real stack**

- In the `docker` project only the metadata database and the sandbox server run. StarRocks FE/BE, Redis, Ranger and MinIO are stopped.
- The worker may not start them, so stage 2 screenshots used a Playwright harness with a mocked `/api/v1`.
- Real-data verification of each page needs the owner to start the stack. Until then, each page report must say it was checked against mocks.

## Status after stages 3–5i (2026-12-01, uncommitted checkpoint on `feat/lakespace-redesign`)

This is a checkpoint, not a release. Every page was checked against a mocked
`/api/v1` only: the dev metadata database is at schema 64 and the backend
refuses to start until the owner decides on the 64 → 65 migration. No page is
verified against real data yet.

**Implemented and active (no flags, no parallel UI)**

- Stage 3 base components to SPEC:
  - Button, Input/Select (form fields 28, toolbar 26), Tabs (underline gap 18), menus with the lake check on the right, Context menu with icons and a destructive variant.
  - Dialog 480 with `placement="top"` and full-bleed header/footer that switch off for zero-padding dialogs; AlertDialog as the 400 px destructive confirm; Sheet with `showCloseButton`.
  - Command, Popover r10, Checkbox with an indeterminate dash, Calendar, SearchableSelect.
  - PageHeader with back, tile and badge slots; MetricCard and EmptyState from SPEC; DataTablePagination as the 36 px footer.
  - `cn` knows the `type-*` utilities, so a later type style replaces an earlier size, leading or weight.
- Stage 4a shell:
  - Sidebar with seven sections, the icon rail and section flyouts; top bar with breadcrumb, search, role switcher and Ask Astro; one content surface.
  - Pages can set their own breadcrumb trail (`usePageBreadcrumb`).
  - Logo, wordmark, favicons and touch icon redrawn from the LakeSpace mark; the Nova phoenix assets are removed.
- Stage 4b rebrand: Nova → LakeSpace, Nova Studio → LakeStudio, Neva → Astro in UI text, `index.html` and `/docs`.
  - `/docs` navigation paths follow the new sidebar.
  - Quotes of backend messages that still say "Nova" are kept word for word until the backend strings change.
- Stages 5a–5h, 5j and 5i: every rendered route was restyled by an area agent against its frames, light and dark:
  - Home & Data, Workspaces, Intelligence, Access, Operations, Admin, Astro, Docs, overlays, LakeStudio chat, LakeStudio dashboards.
  - Comparison images were kept in the session scratchpad and are not committed.
- Removed dead styles:
  - mode-switch glass;
  - greeting gradient ink;
  - welcome and rail animations;
  - shimmer gradient;
  - `faded-bottom`;
  - `.shell-pane`.
- `--viz-mark` now uses `chart/1` (RULES §4: lake is the leading chart series).

**Partly matched or not built** (each traced to D2 "no endpoint/data", D4 "keep product feature", or a gap id)

- G1–G4 Home extras (other metrics, Pinned, Activity, Customize).
- G6 Explorer Insights and Lineage tabs.
- G7 split editors.
- G9 agent configuration sub-tabs.
- G10 ontology graph.
- G12 approval mode.
- G14 memory edit and clear.
- G15 artifacts other than dashboards (AR frames).
- G16 My files.
- G17 dashboard favourites, free layout, shapes, bookmarks and tooltip pages; D5 calculated field.
- Tasks wizard and templates (08a/08b); 54a edit alert rule; 62b sessions list; 44d rule preview.
- Columns and stats whose data no API returns.
- The notification bell (G5) is not built.
- The tablet dashboard scales to fit instead of reflowing (M15).

**Deviations to confirm with the owner**

- The dark primary button keeps a white label. The design's `#18181B` on `#2A6CD6` is 3.56:1 and fails WCAG AA; white is 4.98:1.

**Gates on this checkpoint** (from `frontend/`, 2026-12-01, uncommitted source, mocked API only):

- `pnpm exec tsc -b --noEmit`: clean.
- `pnpm lint`: 0 errors, 39 warnings (all pre-existing).
- `pnpm build`: passed.
- `pnpm exec vitest run --maxWorkers=4`: 248 files, 2180 tests passed.
- Earlier attempts, kept as evidence: the first full run exited 1 and its log was lost. The second run, made while other builds held the machine at load 36–60, failed about 150 tests on 15 s timeouts. Two failures were real. The command palette tests still used the old placeholder and empty text, and now use "Search pages and settings" and "No pages or settings match.", with `Theme` matched exactly. The assistant component contract had been renamed to LakeSpace in model-facing text that the backend validates against `ui_components.json`, so that text is back to the backend wording. The 47 timed-out files then passed with two workers: 511 tests.
- Not run here: `pnpm test:coverage` thresholds (CI owns them), and checks against a live backend. The PG metadata database is at schema 64 while this branch needs 65, and the owner has not decided on that migration.
- Open: renaming the product in model-facing assistant prompts needs a backend contract change and agent trajectory evals.
