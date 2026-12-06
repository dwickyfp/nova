<!-- Copied by lakespace-v2/handoff.py from the FigCraft design folder. Edit the source there, not this copy. -->

# LakeSpace design rules

This system (v2) was built from scratch. It does not carry over the earlier design's components, weights or tables.
The FigCraft file follows these rules exactly. Code built from the file must follow them too.

When a hex in this prose and a token disagree, the token wins: `LakeSpace Handoff/tokens/tokens.json` is generated from the build source (`lakespace-v2/lib.mjs`). Agents implementing the design start at `LakeSpace Handoff/AGENTS.md`. Exact per-component measurements are in `LakeSpace Handoff/SPEC.md`.

## 1. Typeface

- **Geist** is used for all interface text. **Geist Mono** is used only for code, SQL and technical identifiers: table names, IDs, hosts and variables.
- Numbers that line up in columns (tables, metrics, inline stats) use tabular figures (`tnum`).
- The scale is dense, close to a macOS app: body text is 12 px. Interface text is never smaller than 11 px.

## 2. Two weights only

| Weight | Used for |
| --- | --- |
| **Regular 400** | Everything by default: body text, descriptions, table cells, table headers, form labels, input values, badges, tags, captions and menu items |
| **Medium 500** | Page titles, section and card titles, the name of the thing a row is about, button labels, the active nav item, the active tab, metric figures and inline stat values |

- **SemiBold (600) and Bold (700) are not used.** Hierarchy comes from size and colour, not thickness.
- A row or line has **at most one** Medium element: its name or its title. Everything else in the row is Regular.
- Do not use Medium inside running text for emphasis. Use primary colour against secondary colour.
- Do not use uppercase or letter-spaced labels. Section labels are sentence case, 12 px Regular, in the muted colour.

## 3. Type scale

| Style | Size / line height | Weight | Tracking | Use |
| --- | --- | --- | --- | --- |
| Title/Document | 20 / 28 | Medium | −0.3 px | Document titles: notebooks and docs articles |
| Title/Page | 16 / 24 | Medium | −0.2 px | One per page, in the page header |
| Title/Section | 13 / 18 | Medium | 0 | Section, card, dialog and panel titles |
| Body | 12 / 18 | Regular | 0 | Default text and table cells |
| Body/Medium | 12 / 18 | Medium | 0 | Row names, buttons, the active nav item and the active tab |
| Body/Prose | 13 / 21 | Regular | 0 | Reading text in notebooks and docs |
| Caption | 11 / 14 | Regular | 0 | Descriptions, metadata, table headers, labels, badges and header controls |
| Caption/Medium | 11 / 14 | Medium | 0 | Small buttons and small inline figures |
| Figure/Large | 20 / 28 | Medium | −0.4 px | Metric values |
| Figure/Small | 12 / 16 | Medium | 0 | Inline stats inside rows |
| Mono | 11 / 16 | Geist Mono Regular | 0 | Code, SQL and identifiers |
| Display/Large | 36 / 40 | Medium | −1 px | News masthead and the one lead figure on a story |
| Display | 28 / 34 | Medium | −0.6 px | The lead story headline |
| Display/Small | 22 / 28 | Medium | −0.4 px | Story headlines and section names in News |
| Reading/Lead | 17 / 26 | Regular | 0 | The standfirst under a headline |
| Reading | 15 / 24 | Regular | 0 | Story text in News and other long reads |
| Reading/Medium | 15 / 22 | Medium | 0 | Short headlines and live numbers inside reading text |

Display and Reading belong only to reading surfaces: News, long artifact documents and mobile page titles. App screens keep the dense scale above. News now uses these styles only; no local sizes are left.

## 4. Colour by role

There are three text colours, and each has one job:

- **Primary `#18181B`** is for content: names, values and cell text.
- **Secondary `#52525B`** is for supporting text: descriptions, inactive nav items and inactive tabs.
- **Muted `#6A6A75`** is for metadata: table headers, captions, timestamps, units and placeholders. It passes AA on white and on the canvas. (`#71717A` is only the code comment colour.)

Other colours:

- **Primary "Lake" `#1A66CC`** (hover `#1553A8`, tint `#EAF1FC`) is the brand and action colour: primary buttons, checked checkboxes and radios, switches that are on, links, focus rings, the selected row, the active nav icon and the leading chart series. White text on it is 5.5:1. In dark mode it is `#2A6CD6` for buttons and `#5B9BFF` for text and icons.
- **Ink `#18181B`** is for the logo mark, tooltips and the active tab underline.
- Use one primary button per view.
- **Status colours** appear only as a dot with a label, on a soft background:
  - success `#15803D`
  - warning `#B45309`
  - danger `#DC2626`
  - neutral `#52525B`

  Colour is never the only signal; a label always goes with it.
- **Icon tiles** use 6 soft tints: lake, green, amber, rose, teal and slate. They tell categories apart, not states.

## 5. Surfaces and depth

The shell is calm and flat: one tinted canvas, no gradients and no glass.

- **Canvas `#EFEFF1`**: the app background, behind the sidebar and the top bar. It is a quiet neutral grey with no tint and no gradient, one step darker than `bg/muted`, so the white content surface reads clearly against it. The shell border is `#E2E2E6`. Muted text `#6A6A75` keeps 4.65:1 on it. In dark mode the canvas is `#0E0E10`.
- **Sidebar and top bar** sit directly on the canvas with no panel, border or blur.
  - The active nav item is a solid white pill with a 1 px soft shadow.
  - Top-bar controls (search, role) are white with a `#E2E2E6` border (`border/shell`).
- **Content surface**: solid white, radius 12, 1 px `#E2E2E6` border (`border/shell`) and one soft shadow `0 1 3 / 7%`. There is one per screen.
- **Card or list row** inside the surface: white, radius 12, 1 px border `#E8E8EB`, no shadow.
- **Floating layers**: popovers use `0 8 24 / 10%`, and dialogs use `0 16 48 / 16%` over a `#0F172A` scrim at 28%.
- **Borders**:
  - `#F0F0F2` between rows
  - `#E8E8EB` around cards
  - `#DCDCE0` around inputs
  - `#E2E2E6` for shell edges

## 5a. Dark mode

Dark mode is the Dark mode of the "LakeSpace color" variables, so every screen switches by itself when its tokens are bound. Nothing is redrawn and no colour is picked by hand. Every screen page has a dark twin named "Dark · <page>" (19 pages, every screen, state and phone/tablet layout) that runs the same drawing with the Dark mode on.

- **Surfaces:** canvas `#0E0E10`, content surface `#141417`, subtle `#18181C`, muted `#1E1E23`, emphasis `#26262C`. Depth comes from these steps and from 1 px borders (`#1F1F24` rows, `#27272D` cards, `#35353C` inputs), not from shadows.
- **Text:** primary `#F4F4F5`, secondary `#C4C4CA`, muted `#9A9AA3` (6.6:1 on the surface), disabled `#62626B`.
- **Lake:** the accent lightens to `#5B9BFF` for icons, links and focus; primary buttons use `#2A6CD6` (hover `#2B6FDB`) so white labels stay above 4.5:1. Selected rows use `#13233D`.
- **Status and chart colours** use the lighter set (`#4ADE80`, `#FBBF24`, `#F87171`) with deep tinted backgrounds.
- **Content keeps its own colours:** a dashboard report keeps the theme its author set (the report page is pinned to Light), and uploaded images, artifact cell fills and brand colours never change with the app.
- **Diff highlights:** the strong highlight on changed words has its own tokens, `diff/added-strong` (`#C6DAF5`, dark `#1F3F6E`) and `diff/removed-strong` (`#F7C6C6`, dark `#5C2222`).
- **Overlays follow the theme:** the dim outside a marked area is the surface colour at 55%, so it is light in light mode and dark in dark mode.
- **No raw greys:** a colour written as a hex that equals a token (or sits next to one, like `#EDEDF0` for the canvas) is bound to that token by the build, so it switches too. White on brand art, selection handles and logos stays white in both modes.
- **Never in dark:** pure black surfaces, glows, gradients or coloured shadows.

## 5b. Responsive layout

Breakpoints sit where the content stops working, not at device names. Each state is its own layout, not the desktop squeezed. The "Responsive · LakeSpace" and "Responsive · LakeStudio" pages show phone and tablet screens, and board R0 has the rules.

| State | Width | Navigation | Inspectors and menus | Tables and grids |
| --- | --- | --- | --- | --- |
| Compact | < 640 | Bottom tab bar: LakeSpace Home, Data, Monitor, Astro, Menu; LakeStudio Chat, News, Dashboards, Files, More | Pushed page or bottom sheet | One column; tables become cards or a contained scroller with a sticky first column and a "Swipe for more" hint |
| Medium | 640–1023 | 76 px navigation rail with labels | Sheet or drawer; Astro is a 360 px side panel over content | Two columns |
| Expanded | 1024–1279 | Sidebar collapsed to the rail (S2) | Drawer over content | Three columns |
| Wide | ≥ 1280 | Full sidebar | Side panel | The desktop screens as drawn |

- **Touch:** every control has a 44 × 44 px target with at least 8 px between targets. Long-press does what right-click does ("Ask Astro" on a SQL selection, region edit on an artifact). Nothing is hover-only: hover previews open on tap.
- **Safe areas:** 44 px status bar, 34 px home indicator. Tab bars, composers and pinned buttons reserve their height so the last item is always reachable.
- **Compact type:** page titles 20/26 Medium, section, app bar and sheet titles 16/22 Medium, body 14/20, captions 12/16, figures 22/28, mono 12/18 (the `MT` helper in `mkit.mjs`). The desktop scale stays dense (body 12).
- **Page never scrolls sideways.** Only a data grid, a code block or a ticker scrolls inside its own box.
- **Dialogs** become full-width sheets on Compact, with full-width 44 px buttons, primary first.
- **Dashboards** have an author-made phone layout: visuals stacked in a chosen order, free shapes repositioned or hidden for phones, filters in a "Filters (n)" sheet, drill in a sheet.

## 6. Spacing and size

Every component, the shell and the patterns are measured in `SPEC.md` (generated from the design file): padding, gap, alignment, radius, border sides, shadow, icon size and text style for each variant. When this section and `SPEC.md` differ, `SPEC.md` wins, because it is measured from the drawing.

- **Layout spacing** sits on 4 px steps: content padding 20 px horizontal, sections 16 px apart, card padding 12–16 px.
- **Inside controls** the scale is finer, close to a macOS app:
  - gaps of 2, 4, 5, 6 and 8 (icon to label is 5 or 6);
  - horizontal padding of 6–10 (buttons 10 right and 8 left with an icon, nav items 8).
  Use the measured value for that component. Do not round it to the 4 px grid.
- **Control heights:**
  - 26 (default)
  - 22 (small, inside rows and toolbars)
  - 28 (fields, selects and the sign-in button)
- **Rows:**
  - list row 52
  - table row 34 (compact 28, header 30)
  - nav item 26
  - menu item 28 (40 with a description)
- **Shell:** sidebar 212 (LakeStudio 224), top bar 44, collapsed rail 44.
- **Radius by role:**
  - 3–4 for checkboxes, progress and small bars
  - 5–6 for keys, chips, segments and menu rows
  - 7 for nav pills, top-bar controls and the search field
  - 8 for buttons, inputs, selects and tabs
  - 10 for menus, popovers and callouts
  - 12 for cards, list rows and the content surface
  - 14 for dialogs and drawers
  - full for pills, switches and avatars (half the height)
- **Borders** are 1 px. Rows use only a bottom border; cards and inputs have all four sides.
- **Icons:**
  - 14 px in navigation, buttons and rows;
  - 12–13 px inside small controls and table cells;
  - 16 px in tiles, on a 28 px tile.
  The stroke is 1.33.

## 7. Tables

- The header is **Caption (11) Regular, muted, sentence case**, in a 30 px row. It has no fill, no bold and no uppercase, with only a bottom border.
- Cells are **Body (12) Regular** in 34 px rows. Only the entity column (the name of the row) is **Medium**.
- Numbers are right aligned with tabular figures and stay Regular. Identifiers use Mono (11) in the secondary colour.
- There are no vertical lines and no zebra stripes. Rows are divided with `#F0F0F2`. Hover is `#FAFAFA` (`bg/subtle`), and the selected row is `#EAF1FC` (`bg/selected`).
- The table sits inside a card. Pagination goes in a footer that uses Caption text.
- **A table is for comparing values across many rows** and for any collection that can grow past a page. Tasks, queries, users and audit events use a table with pagination: a footer with the range, rows per page, "Page 1 of 21" and previous/next.
- For small, curated collections with a status and actions (agents, connections, models, providers), use **list rows**.

## 8. List rows

These are built after the reference "Your automations" rows:

- On the left is a 32 px icon tile with the name (Body/Medium) and a one-line description (Caption, muted).
- In the middle is an optional context chip, such as "Trigger · Joins your list" or "Source · sales_db".
- Next come 2 to 3 inline stats. Each has a Caption label above a Figure/Small value.
- On the right are a status pill, an optional switch and an overflow menu.

## 9. Components and states

- **Buttons**
  - Primary is Lake, Secondary is white with a border, Ghost has no border, and Danger is red.
  - The label is Medium.
  - An icon is optional and sits on the left.
- **Status pill**: a 6 px dot and a Caption Regular label on a soft background.
- **Segmented filter**: shows counts, for example "All 6 · Active 4 · Paused 1". The active segment is white with Medium text.
- **Tabs**: inactive tabs are secondary Regular. The active tab is primary Medium with a 2 px ink underline.
- **Navigation**: the active item is a white pill with a lake icon and primary Medium text. Inactive items are secondary Regular with muted icons.
- **App shell**:
  - The sidebar (212 px) and the top bar (44 px) sit directly on the grey canvas.
  - The sidebar shows Home and Studio, then one group per area (Data, Intelligence, Access, Operations, Admin). Only the current area is open. Docs, Profile and the account card are at the bottom.
  - The top bar has the breadcrumb, search (⌘K), the role switcher, Astro and notifications. Every top-bar control is quiet: Caption Regular in the secondary colour, 26 px tall. The role switcher is a white pill with a green dot, the role name and a chevron. Astro is a ghost button with an icon and a Caption label.
  - All page content sits on one white surface. An inspector, when there is one, is a right column inside that surface.
- **Avatar initials** are Caption/Medium. This is the only place Medium appears inside an identity chip.
- **Focus**: a 2 px lake ring with a 2 px offset on every interactive element.
- **Empty, loading and error states** each have a defined pattern:
  - empty: icon tile, Title/Section, Caption and one action
  - loading: skeleton rows of the same height
  - error: a danger callout that says what happened and what to do next
- **Collapsed sidebar**: a 44 px icon rail. Hovering an icon shows a tooltip in `ink`. Hovering a group opens a flyout menu with its pages and a check on the current page.
- **Notifications**: a 360 px popover under the bell.
  - It has All, Unread and Mentions filters, with Today and Earlier groups.
  - Unread items have a lake dot. A failed run carries View run and Retry inline.

## 9a. Overlays: menus, popovers, dialogs and drawers

Every open state is drawn on the real page. The control that opened it keeps the lake focus ring.

- **Menus and popovers**
  - They open 4–8 px below their trigger. A row ⋯ menu lines up with the trigger's right edge. Near the bottom of the screen the menu opens upward.
  - Item rows are 28 px with a 14 px muted icon.
  - Section labels are Caption muted.
  - Shortcuts sit on the right in Caption muted. The current choice has a lake check.
  - Destructive items come last, after a separator, in red.
  - Pickers that need a description use a two-line row: a Body title and a Caption description.
  - Long pickers have a search row at the top.
- **Filter popovers**: search, checkbox rows with counts, and a footer with Clear and Apply. Applied filters become chips in the toolbar.
- **Date ranges**: presets on the left (Last hour to Last month, Custom range) and a month calendar on the right. Start and end fields sit at the bottom with the time zone.
- **Dialogs**
  - Max widths are 440 (decision), 480 (form) and 520–600 (multi-step or table pickers). Corners are 14 px (drawers too), with the dialog shadow and a scrim that also covers the inspector.
  - The header has an optional icon tile, a Title/Section title, a Caption description and ×.
  - Multi-step dialogs show numbered steps under the header. Done steps get a check.
  - The footer is 52 px with a top border. Left: status or secondary actions (Back, Test connection, "Saved as a draft"). Right: Cancel (Ghost), then the primary action, named for what it does ("Create role", "Grant 2 roles", "Stop query").
- **Destructive confirms**
  - They use a rose icon tile and a Danger button.
  - They name what is lost and who is affected ("These read from the table and will stop working").
  - Dropping data asks you to type the object's name.
  - Every governed refusal or removal says it is recorded in Audit.
- **Access changes**: a dialog that changes who can see data shows the statement it will run in Mono. It also says that Data Access rules still apply.
- **Drawers**
  - A right sheet 8 px from the edges, 420–480 px wide, with a panel header, optional tabs and a sticky footer.
  - Create forms (Create user) dim the page.
  - Detail drawers (query, load, node, audit event) do not dim, so the list behind stays readable.
- **Consent cards** (Studio) sit inline in the thread.
  - They name the tool, the role it runs as and exactly what will change.
  - The choices are Allow once (Primary), Always allow for this agent (Secondary) and Deny (Ghost). The composer waits until you answer.
- **Stored secrets** are never shown again.
  - A stored key is a masked field with "Stored" and only Replace key.
  - Entry happens only in the add or replace flow.
- **Bulk selection**: a floating bar at the bottom centre. It shows the selected count, "Select all N", the actions, then ×.

## 10. Workspaces: SQL editor, notebooks and Astro edits

The Workspace is laid out like a desktop IDE. Every part is a panel that can be collapsed.

- **Workspaces.** Everyone has **My workspace** (private, the default). Workspaces can also be shared with roles and with named people.
  - The workspace name at the top of the panel is a switcher. It opens a menu with search, "Yours" (My workspace) and "Shared with you". Each shared workspace shows how it is shared and your access as a small pill ("Can view" or "Can edit"). The menu ends with Create workspace and Manage workspaces.
  - **Create workspace** is a dialog with these fields:
    - Name
    - "Who can open it": Only me or Shared, as two radio cards
    - When shared: a Roles / People switch, a picker with a default access, and a member list. Each member row has its own access (Can view or Can edit) and a remove button. The owner is listed first.
    - The dialog always says that sharing gives access to files, not data: a query runs as the role of whoever runs it.
  - A shared workspace shows its members (avatars and roles) under its name, plus a History button.
  - **History** records every change with who made it, when, and the role they were using: edits (with +/− counts), renames (old → new), creations, Astro edits that were accepted, and sharing or access changes. Selecting an edit opens a read-only diff in the editor with "Back to latest" and "Restore". History is kept for 90 days, and only editors can restore.
- **Workspace panel (left, 244 px, subtle fill)** has two stacked sections, each with a header, a menu and a collapse control:
  - **Workspace files**: the switcher, search, an "Add new" button and the file tree. The open file has the lake tint.
  - **Database explorer**: search and the catalog tree (catalog → database → Tables/Views with counts → objects). It fills the remaining height.
- **Open files are tabs.** The SQL editor and notebooks share one strip of editor tabs, so several files stay open at once.
  - The active tab is raised: white, with a 1 px border and Body/Medium. Other tabs use secondary Regular.
  - An unsaved file shows a dot instead of the close icon. Long names truncate.
  - The active tab (and a tab on hover) shows a vertical ⋮ before the close icon. It opens a small **rename popover**: a focused field, a note that the extension and links are kept, and Cancel / Rename.
  - Right-clicking a tab opens the **tab menu**:
    - Rename (F2), Duplicate, Copy link, Move to workspace
    - Close (⌘W), Close other tabs, Close tabs to the right, Close saved tabs, Close all tabs (⇧⌘W)
    - Reveal in workspace, Pin tab
- **Editor toolbar (38 px)**:
  - Left: the split Run button (run statement and run options), Ask Astro, Format, and the save state.
  - Right: the role, then the catalog.database picker, then a menu.
  - The role and database are always visible because they decide what the query can see.
- **Editor**: Mono 11/18 with line numbers. The current line has a lake tint.
- **Results panel**:
  - Tabs for Results and Query details. A Table/Chart switch, search, columns, the row count, the time with a compile/execute bar, and download.
  - The **result grid** is not a table. It has a row index, a type glyph per column (`Aa`, `#`, calendar), light column dividers, and an optional distribution strip with the value range under each header.
  - Numbers are right aligned with tabular figures.
  - **Chart view** (02h) uses the same results, not a new query:
    - The toolbar keeps the Table/Chart switch, then the applied filter chips (column · value, with ×) and a dashed "Add filter" chip. On the right: the row count and time, export as image, download and expand.
    - A 248 px settings column sits on the left. From top to bottom: chart type (column, bar, line, area, scatter, pie) as an icon switch with the active type in lake, then X axis, Y axis with its aggregate and "Add series", Group by with how many values are shown, Sort, and the Stack bars and Value labels switches.
    - Column pickers show the same type glyph as the grid and the column name in Mono.
    - The chart has a Body/Medium title, a Caption subtitle that says what is plotted, and a legend at the top right headed by the group-by column.
    - Series colours come from `chart/1`, `chart/2` and onward in order. Gridlines use `border/subtle`, the zero line `border/strong`, and tick and axis labels are Caption muted. X labels skip values when they would crowd.
    - On hover, a `bg/muted` band marks the group and a floating tooltip lists each series with its value in tabular figures. The tooltip flips to the left near the right edge. Other bars are not dimmed.
- **Query history panel**: a status dot, when, how long, the query in Mono (truncated) and the query ID. "This file" and "All files" switch the scope.
- **Status bar (28 px)**: panel toggles on the left. On the right, the cursor position, language and kernel or resource figures.
- **Astro edits are reviewed as a diff, GitHub style.** Astro never applies an edit silently.
  - A lake review bar sits above the editor: "Astro suggested N changes", +added and −removed counts, previous/next change, and Reject all / Accept all.
  - Diff lines carry a 3 px side bar, old and new line numbers, and a − or + sign.
    - Removed lines: `#FDEDED` with a red bar.
    - Added lines: `#EAF1FC` (`bg/selected`) with a lake bar. Additions are lake, never green, so they never read as a success state.
    - The exact changed words get a stronger tint: `diff/removed-strong` `#F7C6C6` and `diff/added-strong` `#C6DAF5`.
  - Each hunk has small Reject and Accept buttons on its first line.
  - The Astro panel explains the change in plain words, shows a change card (file, +/−, the dry-run result as the current role) and repeats Reject and Accept.
  - Results stay from the last run, with a note to run again after accepting.
- **Notebook**: a document column (740 px) with an outline rail on the right (168 px). The rail lists headings and cell names, and the active cell has a lake bar.
  - Each cell has a quiet header: language picker (Caption), "as", and the cell name in lake Mono. Run time sits on the right.
  - Every cell has a 1 px grey border (`#E8E8EB`), radius 10, so cells stay clearly separated. The active cell's border is lake with a soft lake ring, and it shows run, ask Astro and more.
  - Code sits on a soft tint with line numbers. A 2 px vertical line between the numbers and the code shows the cell's run state:
    - green: ran successfully
    - lake: running
    - red: failed
    - grey: not run since the last edit
  - Outputs follow directly. SQL output uses the result grid.
  - Text cells are Title/Section and Body/Prose. Between cells, an insert line offers Python, SQL and Markdown.
  - The toolbar holds the kernel status, Packages, save state, role, database, Share and Run all.

## 10a. Database Explorer

The Database Explorer is the one place to browse and inspect everything stored in the engine. Data objects have no separate pages in the sidebar. The Data group holds only Workspaces, Database Explorer, Tasks and Connections.

- **Tree:** catalog → database → object groups → objects. In this engine a database is the schema, so there is no extra schema level inside a Nova catalog.
  - A LakeSpace database lists 12 groups, always in this order, each with a count: Tables, Views, Materialized views, Streams, Pipes, Routine loads, Stages, Tasks, Functions, Semantic views, Entities and Feature views. Empty groups stay visible with 0.
  - An external catalog (Snowflake, PostgreSQL) lists its own schemas. Each schema shows only Tables, Views and Materialized views. A note on the catalog page says so.
  - The tree only shows what the active role can see. The footer says which role that is.
  - Built-in AI SQL functions such as ai_classify are not schema objects. They are listed in AI Providers.
- **Object header:** icon tile, path, name, status badge, ⋯, then at most two actions. Under it is one row of facts (kind, owner, size, freshness) and a popularity meter where usage applies. Under those are the tabs.
- **Insights first:** every object page opens on its Insights tab with the period on the left and the data delay on the right. Cards are 2 per row with a "View …" link to the tab that holds the detail. What a card shows depends on the kind of object:

| Object | Insight cards |
| --- | --- |
| Database | object counts by kind, largest tables, most queried, health, recent changes |
| Table | classification, top queries, top roles, top people and agents, lineage, storage and writes, changes |
| View | definition, reads from, used by, top roles, query time |
| Materialized view | refreshes, queries it answers, freshness, last failure |
| Stream | changes waiting, consumer task, changes per hour, bookmark |
| Pipe | files loaded and failed, last error with Retry, rows loaded, settings |
| Routine load | throughput, lag by partition |
| Task | runs, reads and writes. Scheduling stays in Tasks, which the page links to. |
| Function | definition, calls, where it is used |
| Semantic view | most used metrics, where it is asked |
| External catalog | schemas table, most queried tables, sync |

- **Group pages** list the group's objects in a table with usage columns. Functions use tabs by language: All, SQL, Python and AI.
- **Authoring stays on its page:** semantic views, entities and feature views open in Intelligence for editing. Task schedules open in Tasks. The explorer links to them with "Open in …".

## 10b. LakeStudio

LakeStudio is its own app, opened from Studio in the LakeSpace sidebar. Its sidebar holds New chat, News, Dashboards, Artifacts, My files and Capabilities, then Recent chats, Back to LakeSpace and the account menu.

- **Capabilities** has three tabs. Skills and MCP Connectors are what Astro can do. Memory is what Astro knows about you. All three shape every chat.
  - Skills: the skill list, "Create with chat", "Upload a skill" (SKILL.md, "Verify your skill", "Save skill").
  - MCP Connectors: each connector is "Listed" or "Disabled".
  - Memory: a "Use memory in chats" switch and a searchable list of memories. Each memory shows where it came from and its scope ("All chats" or "This agent"), with Edit and Delete. "Add memory" adds one by hand, and "Clear all memory" asks for confirmation. Memory never stores passwords or query results.
- **Memory in chat:** when Astro saves a memory, a small chip appears under the answer: "Memory updated · View · Undo". The composer has a quiet memory indicator, and hovering it shows how many things Astro remembers.
- **Account menu** shows only the active role, as one row ("Role · ANALYST ›"). Hovering it opens a submenu to the right with "Search roles...", the roles (about six visible, then scroll) and a check on the active one. The menu also keeps Appearance, "Memory" (a shortcut to Capabilities › Memory) and Sign out.
- **Chat composer:** a multi-row text area, then Attach, the agent picker, the model picker and Send. There is no Deep research button and no approval-mode control; a step that changes data still asks first. Agents use the brain icon (`brain-circuit`), never a bot. The thinking, tool-call and approval cards are the Astro ones (§10d).
- **@ mention** lists only Semantic views and Files. Agents answer from semantic views and the business ontology, so tables are not offered.
- **Artifacts in chat** are compact cards (icon, title, type · version, Open), never large previews. Clicking one opens the artifact full page: title, type, version, who is here, "Edit with AI" (primary), Share and ⋯. "Edit with AI" opens a chat with the artifact as a mention chip.
- **Editing one area:** drag a box (or right-click a selection, "Ask Astro about this…") to mark an area. A popover opens there with the area as a chip ("B7:G13", "Slide 3 · chart and title"), a prompt, @ mention, quick actions (Rewrite, Restyle, Explain, Fix numbers) and Send. Astro then works only inside the marked outline, and everything outside it is faded.
- **Sharing** an artifact or a dashboard: add people or roles with Can view or Can edit, set general access (Restricted, or anyone in the organization with the link) and Copy link. Someone with view access sees "View only" with "Request edit access". Sharing never widens data access: viewers see only the rows and columns their role allows.
- **Dashboards:** a star (the only use of yellow, #EAB308) marks a favorite, and favorites get their own section above "All dashboards". The canvas takes shapes, icons, images and connector arrows that snap to card anchors and stay attached when cards move. Also drawn: style and conditional formatting, dependent filters with page sync and per-visual interactions, drill to detail in a modal, bookmarks and the selection pane, tooltip pages and what-if parameters. Publish only moves a draft to the published version; who sees it is set in Share. When a pane is open on the right, the header and insert bar narrow before anything is cut: Ask Astro, Share and the less used insert items show only their icon (with a tooltip), and Publish and Layers always stay visible.
- **My files** holds every file attached in a chat: search, type tabs, List/Grid, a preview drawer (first rows, details, the stage name, the chats that used it) and "Attach to chat" / "Ask in new chat". The composer's Attach menu offers Upload from computer, From My files and From a stage. Deleting a file never changes answers already given.
- **Shapes on dashboards** come in two kinds. Connectors snap to card anchors and follow the cards. Shapes (block arrows, basic shapes, flowchart, callouts, stars and banners, large icons) are free, any size, with PowerPoint-style handles: 8 resize, rotate, and yellow diamonds that change the head or shaft. A shape can hold text and can be pinned to a card. Shapes live on their own layer above every visual and are not tied to the 12-column grid: they can cover part of a card. Dragging one shows only smart guides to card edges with the distance (Alt turns them off). Order is set with Bring to front / forward, Send backward / to back and "Send behind visuals" (a background shape), in the right-click menu or the Layers pane (Shapes in front, Visuals, Behind visuals, Background; each row can be hidden or locked). In view mode shapes still overlap; a covered part of a visual takes no clicks, and tooltips and cross-filters work on the visible parts.
- **Avatar stacks** overlap by about 35%, show at most three badges, and the front (rightmost) badge counts the rest: "3+".

## 10c. Sidebar sections

- The sidebar has seven sections, in this order: Develop (Workspaces, Database Explorer, Tasks, Connections), AI (Agents, Skills, Tools, AI Search), Semantics (Semantic Views, Business Ontology), Machine learning (Entities, Feature Store, ML Models), Governance (Users, Roles, Data Access, Audit), Monitor (Queries, Data Loads, AI Monitoring, Cluster Monitor, Production Health) and Admin (AI Providers, Admin Settings, Migration).
- A section label is Caption in muted grey with a chevron. Develop, AI and the section of the current page are open; the others show only their label.
- A role sees only the sections it can use. A hidden section is not drawn at all, never greyed out. People can hide more for themselves in Customize sidebar.
- Collapsed, the sidebar is a 44 px rail with one icon per section. Hovering shows a tooltip, and clicking opens the section as a flyout.

## 10d. Astro

Astro is the assistant in LakeSpace and LakeStudio (formerly Neva). In LakeSpace it opens as a right panel, 352 px by default, 320 to 720 px when resized. The components are drawn together on board A8.

- **Header:** the Astro mark, the chat title ("New chat" until the first answer) and a line showing the page Astro is looking at, with the data-protection shield. On the right are History (opens the chat history popover), New chat and Close. History and New chat are always in the header.
- **Welcome:** the greeting, one sentence on what Astro can do here and under which role, a card naming the page it is looking at, up to three "Try asking" rows from the page, then Recent chats at the bottom.
- **Thinking, live:** "Thinking" with a spinner and the elapsed time. The model's reasoning streams in below a 2 px lake rule. The newest line ends in a block caret, and the oldest visible line fades.
- **Thought, done:** it folds to "Thought for 12 s" when the answer starts. Opening it shows the full reasoning under a grey rule. Tool output is never shown as thought.
- **Tool calls:** one card per call: a tool icon, the friendly title, the target ("sales_db.orders · as ANALYST"), then the status and time.
  - States: Queued, Running (spinner, time and a Stop button, with progress where known), Done, Failed (red border with the reason and what Astro did next), Awaiting approval (amber border with Deny and Allow), Denied, Cancelled.
  - Opening a card shows Input (the SQL) and Output (rows or text).
  - Calls that ran together fold into one group, such as "Ran 2 queries".
- **Answer streaming:** the text ends in a lake block caret until it is complete.
- **Composer:** the text area is at least three rows high and grows to eight before it scrolls. Attachments sit above the text as chips (query, file, uploading, error). The toolbar has Add file, Add context (@), the model picker, the approval mode and Send, which becomes Stop while Astro works. Enter sends and Shift+Enter adds a line.
- **Note under the composer:** "Astro can make mistakes. Double-check what matters."
- **SQL** appears in a code card with Copy and Run. A failed card adds "Fix with Astro". Statements that change data ask first in "Confirm SQL execution". Rewrites proposed for the editor show inline: removed lines in red, new lines in lake blue, with Approve and Deny.
- **AI cursor:** Astro edits in artifacts and dashboards with its own cursor in lake blue, with a name tag such as "Astro · writing G9". People get avatar tones. Every Astro change is pending until it is accepted, and every change can be undone.

## 10e. Business Ontology and agent debugging

- **Ontology diagram:** few, large concept cards (about 312 × 174) in tinted domain regions (Customers, Sales, Supply, Finance). A card carries the kind and domain, a one-line definition, one key metric with its trend, a trust badge (Certified, Draft, Drift), the semantic view and table counts and the owner. Relations are labelled with a verb and cardinality ("places 1—n"); metric links are dashed. Selecting a concept dims everything but its neighbours and opens its panel; hovering a relation shows its type, join and checks.
- **Agent debugging** is the Observability tab of an agent: Conversations grouped by person, with role, turns, tool calls, tokens, duration and status. Opening one shows the trace in three panes: Conversation (drawn exactly as LakeStudio chat, with attachments, thinking, tool cards and the answer; the element of the selected step is outlined and tagged "Step N"), Thread details (the steps of each turn, with time bars) and Trace detail (Input, System instructions with secrets redacted, Model call, Output, Usage, Raw events). Failed steps show Error and Recovery; a guard refusal shows Guard decision and "Not run". "Full view" shows the conversation alone, read only, and the auditor's view is recorded in Audit.

## 11. Writing

- Use sentence case everywhere, plain language and exact labels.
- Buttons are verbs, for example "New agent" or "Pause automation".
- Do not use exclamation marks, decorative emoji or sparkles.
