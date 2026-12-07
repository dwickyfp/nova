# LakeSpace precision audit: LakeStudio · Chat and News

Area: `studio-chat-news`. Frames: INDEX.md sections "LakeStudio · Chat" (29) and "LakeStudio · News" (9).
Viewport 1440×900, light and dark, against the Vite dev server with mocked `/api/**` data.

**Summary (38 frames): match 0 · fixed 0 · partial 20 · not built 17 · n/a 1.**

Six fixes were made and re-measured (see the Fix column). No frame matches fully after its fix, because each
one still has content or feature differences, so those frames stay `partial`.

Frames marked "not captured" are built screens that the visual harness could not drive: a live run, a stored
OpenUI answer, a pending question, a research plan or an open artifact panel. Their status comes from comparing
the component code with the generator. They were not measured in the browser.

Coordinates are page px at 1440×900. "Design" values come from `source/studio_chat.mjs`, `source/news.mjs` and
`source/kit.mjs`.

## Frames

| Frame | Section | Route / state | Status | Measured differences (built vs design) | Fix | Images |
| --- | --- | --- | --- | --- | --- | --- |
| L1 Welcome | Chat | `/studio?agent=revenue`, New chat | partial | Composer matches: 720 wide, radius 14, padding 12 10 10 14, Send and Attach 28. Question cards match: 356×64, radius 10, padding 12, gap 10, icon 15. Remaining: no role-switch notice (the 32 px info bar); the composer has no model pill ("Default model") and no memory indicator ("12"); question cards use one `message-square` icon and have no source caption line ("sales_semantic · refunds"); "See all" appears only when there are more than 4 questions; "Continue" lists chats only, with no artifact tiles; the top bar has the Agent/Dataviz switch, which the frame does not draw. | none | `.lakespace-audit/shots/studio-chat-news/L1-light.png`, `L1-dark.png` |
| L2 Mention data with @ | Chat | thread, type `@` | not built | The composer has no `@` mention menu (semantic views, files, grounding note). | none | n/a |
| L2b Use a skill with / | Chat | Weekly sales memo thread, type `/` | partial | The `/` menu lists commands (`/create-skill-with-chat`), not skills. It has no search row, no Mine/Shared/Built-in groups, no preview card and no "Manage skills in Capabilities" footer. Before the fix: menu width 720 (the composer's width), radius 12, padding 6, `text-sm` mono names, 11 px medium group label, `bg-accent` hover. After: 400 × 78 at x 476, radius 10, padding 4, Body/Medium name, Caption group label and description, `bg/muted` active row. Option height is 44 (two lines); the design's skill rows are 28. | Restyled `studio-command-menu.tsx` to the menu spec | `L2b-light.png`, `L2b-dark.png` |
| L3 Drop files to add | Chat | drag over a thread | not built | No drag-and-drop overlay. Files are added only through Attach. | none | n/a |
| L3b Files attached | Chat | composer with attachments (not captured) | partial | Attachment chips are 28 px tall with a 14 px icon and a name. The design uses 220×44 file cards with a 30 px type tile, a meta line, upload progress and an error state. There is no privacy note under the composer. | none | n/a |
| L4 Thinking | Chat | live run (not captured) | partial | A live run shows the ProcessRail step card. It does not show the design's "Thinking" header with streaming reasoning lines, caret and separate tool cards (38 px head, Input SQL, progress bar, Stop). | none | n/a |
| L5 Interactive answer | Chat | stored OpenUI answer (not captured) | partial | Measured on a stored answer (t1): user bubble radius 14, padding 9 14, max 520; agent head tile 24, gap 8, name Body/Medium; prose Body/Prose 13/21; column 720 with 24 px top padding. All match. Remaining: the run summary is the ProcessRail card, not "Thought for N s" plus a tool-group card; there is no Sources/Trusted row, no follow-up chips and no "Memory updated" chip. The message action row shows the model name, not "38 s · 4 steps · tokens". | none | n/a |
| L6 Spec · Interactive answer layout | Chat | spec board | n/a | Reference board with no page. | none | n/a |
| L7 Approve a read-only step | Chat | — | not built | Removed by product decision: Studio agents act without asking (`runtime/hitl/hitl-request.test.tsx` asserts there is no "Allow once"). | none | n/a |
| L7b Approve a step that changes data | Chat | — | not built | Same decision as L7. | none | n/a |
| L8 Agent asks before continuing | Chat | pending question (not captured) | partial | The HITL question card exists (choice chips and free text). Its layout was not measured against the frame. | none | n/a |
| L8b Research plan | Chat | Deep research (not captured) | partial | `DeepResearchCard` shows progress above the composer. There is no editable plan card with steps. | none | n/a |
| L9 Errors and recovery | Chat | failed run (mock `mocks-error.mjs`) | partial | Shows a red ProcessRail summary, "The run did not finish…" and Retry. It does not show the design's red-stroked tool card with the error text, Denied/Cancelled tool rows, the role-access callout (Request access / Switch to FINANCE) or the "Stopped before the answer finished · Continue" bar. The thread top bar has no Share button or ellipsis. | none | `L9-light.png`, `L9-dark.png` |
| L10 Artifact panel open | Chat | (not captured) | partial | `ArtifactSidePanel` exists. It was not opened with mock data, so the panel width and header were not measured. | none | n/a |
| C1 Skills | Chat | `/studio?view=capabilities` | partial | Header: title Title/Page at y 69 (design 68), description Caption. Row: 1150×52, radius 12, padding 0 10 0 12, gap 14, tile 28. Match. Before the fix: the tabs block was 33 px (32 + a separate 1 px rule), so the toolbar sat at y 166 (design 164). After: 32 including the rule, toolbar at 165. The remaining 1 px comes from the shell (see shared findings). Still missing: the "Used · 30 d" stat, the per-skill on/off switch, shared and built-in rows, and the count on the Memory tab. | Tabs wrapper `h-8`, TabsList `h-full` in `studio-capabilities.tsx` | `C1-light.png`, `C1-dark.png` |
| C1b Delete skill | Chat | row menu › Delete | partial | Dialog 460 wide, radius 14, footer 52, buttons 26. Match. The header had no icon tile; it now has the 28 px rose trash tile (radius 8, icon 16) beside the title, gap 10. Remaining: the dialog is centred at y 382; the design top-anchors it at y 250 (shared dialog). The description reads "…removed from your skills" (design: "…from your chats"); kept because it is the accurate wording. | Added the rose icon tile in `studio-capabilities.tsx` | `C1b-light.png`, `C1b-dark.png` |
| C2 Upload a skill | Chat | Upload a skill | partial | Built as a modal dialog with a drop zone and Verify skill. The design is a page with a 400 px "Verify your skill" panel (checks, Try it), file cards, name and description fields, and a SKILL.md editor. | none | `C2-light.png`, `C2-dark.png` |
| C3 MCP Connectors | Chat | MCP Connectors tab | partial | Rows are 56 px and match. The list is read-only and admin-managed: no Add connector button, no expand chevron, no per-tool Allow / Ask every time / Never control, no switch and no row menu. | none | `C3-light.png`, `C3-dark.png` |
| C4 Memory | Chat | Memory tab, row menu | partial | Table header 30 and rows 34 match. The built page has a "What Revenue Analyst remembers" card (no switch) where the design has a "Use memory in chats" switch row. There is no Add memory button, no Showing / Rows per page footer and no "Clear all memory" button. The row menu items are Review knowledge / Propose as business rule / Delete; the design has Edit / Delete. The tab shows no count. | none | `C4-light.png`, `C4menu-light.png`, dark twins |
| C4b Clear all memory | Chat | — | not built | There is no Clear all memory action. | none | n/a |
| L11 Account menu | Chat | sidebar account › Role (hover) | partial | Menu 260 wide, radius 10, padding 4; header 44; Role row 32; items 28; icons 14. Match. Before the fix, the role submenu sat at x 267, overlapping the menu by 5 px (design 276, a 4 px gap). After: x 276, 236 wide, search row 30, items 28. Remaining: Memory has no "12 saved" count; the submenu has no "18 more roles" footer; the menu is 6 px lower because it has no count line. | `sideOffset={9}` on both submenus in `studio-account-menu.tsx` | `L11-light.png`, `L11-dark.png` |
| F1 My files | Chat | — | not built | The generator notes this is beyond today's code. There is no My files page or nav item. | none | n/a |
| F1b My files, empty | Chat | — | not built | As F1. | none | n/a |
| F2 File preview | Chat | — | not built | As F1. | none | n/a |
| F3 File menu | Chat | — | not built | As F1. | none | n/a |
| F3b Delete files | Chat | — | not built | As F1. | none | n/a |
| F4 Attach from My files | Chat | — | not built | Attach opens the system file picker only. | none | n/a |
| F4b Pick from My files | Chat | — | not built | As F4. | none | n/a |
| F4c Attached from My files | Chat | — | not built | As F4. | none | n/a |
| N1 Front page | News | `/studio?view=news` (mock `mocks-news.mjs`) | partial | Before the fixes: content inset 64 (max-w 1126, x 305; design x 272); top padding 20 (design 16); double rule 3 px (design 1 + 2 + 1 = 4); desk pills 26 tall, radius 8 (design 24, radius 12); desk bar 43 (design 38); lead figure 48 px `text-5xl` (not a type token). After: x 273, padding 16, rule 4, pills 24×radius 12, bar 39 (38 + rule), figure Display/Large 36/40. The headline is Display 28/34 and matches. Remaining: the masthead reads "News", not the paper name; the edition and alerts controls sit in the page, which pushes the title down 9 px (built y 99, design 90); there is no business-conditions strip, no "In brief" column, no byline, no chart range chips and no live ticker. | Inset, padding, rule, pills, bar and figure type in `news/newspaper-page.tsx` and `news/story-parts.tsx` | `N1-light.png`, `N1-dark.png` |
| N2 Mid page, desks in columns | News | front page scrolled | partial | Stories are a single column of full-width cards. The design sets desk sections in columns with column rules. | none | `N2-light.png`, `N2-dark.png` |
| N3 Reading a story | News | `?view=news&story=s1` | partial | Opens as a right-side drawer over the front page. The design is a full story page with an "On this story" outline, a verification panel, related signals, "Ask Astro about this story" and Investigate in Studio. | none | `N3-light.png`, `N3-dark.png` |
| N4a Hovering a number | News | — | not built | Numbers are highlighted but have no hover reading or tooltip. | none | n/a |
| N4c Selecting text | News | — | not built | No selection popover. | none | n/a |
| N4b Live update while reading | News | — | not built | No live-update marker or banner. | none | n/a |
| N5 Monitor alerts desk | News | `?view=news&desk=alerts` | partial | The alerts desk (`studio-intelligence.tsx`) is built as a list and detail view. With the harness mocks it shows "This item is unavailable", so it was not measured against the frame. | none | `N5-light.png`, `N5-dark.png` |
| N6a Choosing an edition | News | — | not built | Previous day / Next day / Latest edition buttons; there is no edition picker popover. | none | n/a |
| N6b End of edition and your desks | News | front page, end | partial | Shows only an "End of edition · desks" line. There is no summary figures block, no "In tomorrow's edition", no "Still unread" and no "Your desks" personalisation panel. | none | `N6b-light.png`, `N6b-dark.png` |

## Shared component findings

- `components/layout` (Shell): the content surface's 1 px border sits inside the surface, so page content starts at
  y 53 and x 241. The design's stroke does not offset its children (content at 52 / 240). Every Studio page is 1 px low.
- `components/ui/dialog.tsx`: dialogs are centred vertically (Delete skill at y 382). The design anchors confirm
  dialogs from the top (`K.dialog` y 250 for C1b, 260 for C4b).
- `components/ui/dialog.tsx`: `DialogHeader` has no icon-tile slot. The design's `K.dialog` puts a 28 px tile beside
  the title with a 10 px gap. C1b now builds this locally.
- `components/ui/popover.tsx`: the default `PopoverContent` padding is 6 (`p-1.5`). The design's menus and pickers
  (`K.popMenu`) use 4.
- The Studio top bar (`studio-top-bar.tsx`, shared Studio file, not changed): thread pages show no Share button or
  ellipsis (L2–L10), and the News edition controls and Monitor alerts sit in the page, not in the top bar (N1–N6).

## Commands and results

Run from `frontend/`:

- `pnpm exec eslint` on the five changed files: **passed**. The first attempt passed the file list as one zsh word
  and failed with "No files matching the pattern". Rerun with explicit arguments, it passed.
- `pnpm exec vitest run --maxWorkers=2 src/features/studio/studio-capabilities.test.tsx src/features/studio/studio-account-menu.test.tsx src/features/studio/studio-composer.test.tsx src/features/studio/news/`:
  **5 files, 44 tests passed** (95 s).
- `pnpm exec tsc -b --noEmit`: **passed** (exit 0). The first run was chained after the failed eslint call and printed no result, so it was run again on its own.
- Screenshots: `node .shot-studio-chat-news.mjs …`. Several attempts failed with Playwright `TimeoutError` while
  the load average was 43. The script retries up to three times; every saved image comes from a run that passed.

Harness: `frontend/.shot-studio-chat-news.mjs`, a copy of `harness/shot-studio-chat.mjs` with `MOCKS` and
`MEASURE` hooks. Mocks and measuring scripts are in `.lakespace-audit/shots/studio-chat-news/`.
