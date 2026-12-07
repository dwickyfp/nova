# Implementation 14–15: LakeStudio chat, Capabilities and News

Round of 2026-12-04, taking over the earlier 14-studio-chat agent's uncommitted work on
`feat/lakespace-redesign`. Images are under `.lakespace-audit/shots/14-15-studio-chat-news/`
as `<frame>-{design,built,comp}-{light,dark}.png` (comp = design | built).

**Summary (49 frames):** match 5 · fixed 5 · partial 28 · not built 1 · owner decision 2 · n/a 3 · other group 5 = 49 (counted from the tables below).

The group is not finished. The composer, the typed menus, Capabilities and the News page shell
now follow the frames; the transcript cards (L4, L5, L9), the thread top bar actions, the
welcome page data and several News states still differ. Each row says what is left.

## Group 14 · LakeStudio chat and Capabilities

| Frame | Route / state | Status | Measured (built vs design) and what was built | Images |
| --- | --- | --- | --- | --- |
| Row · Chat | board caption | n/a | — | — |
| M1 Phone · Welcome | 390, New chat | match | Superseded by round 8 below. | — |
| M2 Phone · Answer | 390, thread | partial | Transcript differences as L5. | — |
| M3 Phone · Attach sheet | 390, Attach | partial | Attach opens the desktop menu, not a bottom sheet. | — |
| M4 Phone · @ mention sheet | 390, type `@` | partial | The `@` menu works on a phone but is a popover, not a sheet. | — |
| M5 Phone · Chats | 390, drawer | partial | Unchanged this round. | — |
| M6 Tablet · Chat beside an artifact | 820 | match | Superseded by round 8 below. | — |
| L1 Welcome | New chat | partial | Composer now matches the toolbar: Attach 28, agent pill and **Default model** pill 26 (radius 7, padding 0 6 0 7, gap 5), memory indicator "12" with the tooltip "Astro remembers 12 things about you", Send 28. Deep research button removed (RULES §10b). Remaining: question cards use one icon and have no source line ("sales_semantic · refunds"; agents carry plain question strings); "Continue" lists chats only, no artifact tiles; the top bar draws the Agent/Dataviz switch, which no LakeStudio frame draws (see decisions). | `L1-comp-light.png`, `L1-comp-dark.png` |
| L2 Mention data with @ | thread, type `@` | partial | Built: menu 380 wide, radius 10, padding 4, Caption groups "Semantic views" and "Files", 28 px rows, the no-tables note and the "↑↓ move · ↵ attach · Only what ANALYST can read" footer. Choosing a view writes `@name`; choosing a file attaches it. Remaining: the frame also lists metrics ("finance_semantic.margin_by_category · Metric"); the menu lists views only. Background transcript and top bar as L5 and L9. | `L2-comp-light.png`, `L2-comp-dark.png` |
| L2b Use a skill with / | thread, type `/` | fixed | Menu 400 wide with "Search skills" row 30, groups Your skills / Shared by your team / Built-in, 28 px rows, preview card 260 wide 8 px to the right, "Manage skills in Capabilities" footer. Skills turned off in Capabilities are not listed. Background transcript as L5. | `L2b-comp-light.png`, `L2b-comp-dark.png` |
| L3 Drop files to add | drag over a thread | not built | No drop overlay over the transcript; files drop only through Attach. | — |
| L3b Files attached | composer with files | partial | Attachments are now the kit `fileChip` (220×44, radius 9, 30 px type tile, Body/Medium name, Caption "CSV · 4.8 MB"). Not shot; no upload progress line because files are read in the browser. | — |
| L4 Thinking | live run | partial | Transcript still uses the ProcessRail step card, not "Thinking" with streaming lines and separate tool cards. | — |
| L5 Interactive answer | thread t1 | partial | Same: ProcessRail summary ("Planned the run, Queried the semantic model · 3 steps") instead of "Answered in 21 s", "Thought for 5 s" and the "Ran 2 queries · 3.4 s" tool group card. | `L5-built-light.png` |
| L6 Spec · answer layout | board | n/a | — | — |
| L7 Approve a read-only step | — | owner decision | Studio agents act without asking; no approval-mode control. | — |
| L7b Approve a step that changes data | — | owner decision | Same decision. | — |
| L8 Agent asks before continuing | pending question | partial | Unchanged this round. | — |
| L8b Research plan | `/deep-research` | partial | Deep research now starts from the `/deep-research <question>` command (RULES §10b forbids the button). The editable plan card is not built. | — |
| L9 Errors and recovery | failed run | partial | Unchanged this round; thread top bar still has no Share or ⋯. | — |
| L10 Artifact panel open | — | partial | Unchanged this round. | — |
| C1 Skills | `?view=capabilities` | match | Rows 52, radius 12, padding 0 10 0 12, gap 14; source chip, "Used · 30 d", switch, ⋯. Only mock names and the top-bar switch differ. | `C1-comp-light.png`, `C1-comp-dark.png` |
| C1b Delete skill | row ⋯ › Delete | match | Dialog 460 at y 250, rose tile, Cancel / Delete skill. | `C1b-comp-light.png`, `C1b-comp-dark.png` |
| C2 Upload a skill | Upload a skill + SKILL.md | partial | Page + 400 px "Verify your skill" panel, drop zone 84, file card 220×44, Name/Description fields, code editor, checks. Fixed this round: below 1024 px the panel stacked under the page instead of disappearing, so Save skill is reachable on a phone (`C2m-built-dark.png`). Remaining: "Try it" (ask a question with the unsaved skill) and reference files beside SKILL.md are not built; the drop zone says "up to 25 MB" (product limit) where the frame says 5 MB. | `C2-comp-light.png`, `C2-comp-dark.png`, `C2m-built-dark.png` |
| C3 MCP Connectors | MCP Connectors tab | fixed | Connector tiles now carry the service mark and tone the frame draws (drive lake, chat rose, issues lake, wiki slate; slate when turned off; a plug otherwise). Rows 56, tool rows 34, permission segmented control. The note keeps "Connectors act as you, with your role's access…" because agents do not ask first (owner decision). | `C3-comp-light.png`, `C3-comp-dark.png` |
| C4 Memory | Memory tab, row ⋯ | match | Switch card, toolbar, table columns 290/120, menu Edit/Delete. One source cell truncates one word earlier ("Compare Jakarta vs Bandung · Nov …") from font rendering. | `C4-comp-light.png`, `C4-comp-dark.png` |
| C4b Clear all memory | Clear all memory | match | Dialog 480 at y 260. | `C4b-comp-light.png`, `C4b-comp-dark.png` |
| L11 Account menu | account › Role | fixed | Role submenu was pushed to the viewport edge (y 656, bottom 900). Now `collisionPadding` 20: x 276, y 636, 236×244, first role at 672, as the frame. | `L11-comp-light.png`, `L11-comp-dark.png` |
| F1 My files | — | other group | My files page belongs to group 16 (artifacts track). | — |
| F1b My files, empty | — | other group | Group 16. | — |
| F2 File preview | — | other group | Group 16. | — |
| F3 File menu | — | other group | Group 16. | — |
| F3b Delete files | — | other group | Group 16. | — |
| F4 Attach from My files | Attach menu | fixed | Menu 236 wide, 8 px above the composer: Upload from computer, From My files with the count. "From a stage" is left out (see decisions). | `F4-comp-light.png` |
| F4b Pick from My files | From My files | fixed | New `composer-file-picker.tsx`: kit dialog 600 wide at y 150, slate folder tile, search 28 + Recent/All segmented, 44 px rows (padding 0 10, radius 8, lake-subtle when picked, 28 tile), "2 selected", Cancel, "Attach 2 files". Limit follows the composer (3 files), so the description says "Pick up to 3 files". | `F4b-comp-light.png`, `F4b-comp-dark.png` |
| F4c Attached from My files | after Attach | partial | Picked files download through the workspace owner's route as the signed-in person and attach as file cards; the card meta reads "CSV · 4.8 MB", not "From My files · 18,240 rows". Not shot. | — |

## Group 15 · News

| Frame | Route / state | Status | Measured and what was built | Images |
| --- | --- | --- | --- | --- |
| Row · News | board caption | n/a | — | — |
| M7 Phone · Front page | 390 | partial | Not re-shot this round. | — |
| M8 Phone · Reading a story | 390 | partial | Story page lays out at 390 without overflow (vitest). Not compared to the frame. | — |
| M9 Tablet · Front page | 820 | partial | Not re-shot this round. | — |
| N1 Front page | `?view=news` | partial | Masthead, conditions strip, desk bar 38, lead story, chart with range chips, In brief column, ticker all present and aligned. Differences: paper name "News" (no paper name setting), the top-bar Agent/Dataviz switch, mock series. | `N1-comp-light.png`, `N1-comp-dark.png` |
| N2 Mid page, desks in columns | scrolled | partial | Desks render as rows of three short stories; the frame's first desk is a three-column spread with a per-desk chart, a map and a "By the numbers" panel. | `N2-comp-light.png` |
| N3 Reading a story | `?story=st-refunds` | match | Rail 192, article 690 (padding 24 10), headline 670 wide at x 443, Display 28/34 −0.6; verification and related panels, Ask Astro, Investigate in Studio. The headline wraps one word earlier from font rendering; deck and figures are mock content. | `N3-comp-light.png`, `N3-comp-dark.png` |
| N4a Hovering a number | story | partial | Built by the earlier agent (number reading popover); not compared this round. | — |
| N4c Selecting text | story | partial | Built (selection toolbar); not compared this round. | `N4c-built-light.png` |
| N4b Live update while reading | refresh | partial | Built (live-update notice); not compared this round. | — |
| N5 Monitor alerts desk | `?desk=alerts` | partial | Layout matches; the lifecycle stepper shows the three states the API reports (Open, Investigating, Resolved) where the frame draws six, and the measures table has one row. | `N5-comp-light.png`, `N5-comp-dark.png` |
| N6a Choosing an edition | edition picker | partial | Picker in the top bar; not compared this round. | `N6a-comp-light.png` |
| N6b End of edition and your desks | end, Your desks | partial | Not compared this round. | `N6b-comp-light.png` |

## Bugs found and fixed

- **News kept the previous principal's edition on screen.** The page held its own copy of the
  paper (for the live-update notice); after a sign-in or role change it went on showing the old
  stories while the new edition loaded, and could offer them as "Updated". `NewspaperPage` now
  remounts its reader per security epoch. Covered by "drops the cached edition when the
  signed-in principal changes".
- **Skill upload could not be saved on a phone or tablet.** The "Verify your skill" panel was
  `hidden` below 1024 px, so Save skill disappeared. It now stacks under the page.
- **Typed menu groups had no accessible name.** `aria-labelledby` used ids with spaces
  ("…-Your skills"), which browsers read as two ids. Ids are now index-based.

## Files changed this round

- `frontend/src/features/studio/studio-composer.tsx` — toolbar (Attach menu, agent, model, memory, Send), file cards, `/` and `@` menus through `ComposerMenu`, Deep research button removed.
- `composer-file-picker.tsx` (new) — F4b picker.
- `composer-parts.tsx` — Attach menu without "From a stage"; My files optional.
- `composer-menus.tsx` — group ids.
- `studio-commands.ts` — `/deep-research` command and `researchQuestion`; unused `commandQuery`/`commandOptionId` removed.
- `studio-command-menu.tsx` — deleted (replaced by `ComposerMenu`).
- `studio-chat.tsx` — model choice sent with each message (`model`, `provider_id` the stream API already takes), My files attach, `/deep-research` submit, memory and skills shortcuts.
- `index.tsx` — `openCapabilities`, passes Memory and Skills shortcuts to the chat.
- `studio-capabilities.tsx`, `skill-upload.tsx` — upload layout below 1024 px; BOM regex lint error.
- `capability-memory.tsx` — mutation return type (tsc).
- `capability-connectors.tsx` — service marks.
- `studio-account-menu.tsx` — role submenu collision padding.
- `news/newspaper-page.tsx` — reader per security epoch.
- Tests rewritten for the current UI without weakening: `studio-capabilities.test.tsx` (upload page flow, 25 MB limit, stale-check, phone Save), `studio-composer.test.tsx` (skills menu, mention menu, file attach, memory, picker), `news/newspaper-page.test.tsx` (front page, desks, story page, top-bar alerts and editions, principal change).
- Docs: `frontend/src/features/docs/content/studio/02-ask-questions.md` — model picker, skills and `/deep-research`, `@` mention, Attach from My files, memory indicator.

No shared files (`components/ui`, `components/layout`, `styles`, `lib`) were changed. The
model-facing text in `studio/runtime/components/schemas.ts` and `layout.ts` is untouched.

## Decisions relied on

- **`onAlerts` on the News page:** N1 and N5 draw Monitor alerts in LakeStudio's top bar, so the
  page takes no alerts prop. The test now checks the top-bar control (`NewsTopControls`: count of
  open alerts, pressed state, edition stepping) instead of passing a prop the page lacks.
- **`SkillUpload`:** C2 is a page beside a panel, not a modal; the export no longer exists and the
  tests drive the page through `StudioCapabilities`.
- **No Deep research button** (RULES §10b). Deep research stays reachable as `/deep-research`.
- **No approval-mode control, no tables in `@`** (owner decisions).
- **"From a stage" in Attach (owner decision 2026-12-07: build it):** F4 and M3 now offer it. The
  picker lists only the stages and files the active role can read, and each file is read as the
  caller under that role: on StarRocks through the stage Ranger lets the caller read, on LakeSpace
  with `GET @stage/path` in the caller's gateway session. The composer's type and size limits apply,
  capped by the gateway's `stage_get_max_bytes`. Where the gateway does not serve `GET` (its
  `Capabilities` action), the row is turned off and says why.
- **Agent/Dataviz switch in the top bar:** no LakeStudio frame draws it, but it is the only way into
  the Dataviz workspace (Dashboards in the sidebar opens the dashboards list). Removing it belongs to
  the dashboards groups and needs an owner decision.

## Backend and migrations

No backend change this round. The earlier agent's backend work (`agents/capability_center.py`,
`studio_router.py` capability, memory and verify routes, `test_studio_capability_center.py`)
is kept unchanged. No PG metadata migration is needed for anything built here. Still to build,
none needing a migration: a skill "Try it" dry run in the assistant module (C2), metric entries in
the `@` menu (L2), thread Share in the top bar over the existing `/studio/shares` routes (L2, L9).

## Checks

- `vitest --maxWorkers=2` on 9 studio files (capabilities, composer, news/*, account menu, app,
  chat integration, deep-research card, intelligence): first run 104/108. Fixed two stale tests
  without weakening them: `studio-account-menu.test.tsx` now renders inside a QueryClientProvider
  (the menu reads the memory summary), and the chat integration test types `/create` because
  commands appear only once a word follows `/` (L2b lists skills on a bare `/`). Rerun of the
  three failing files: 58/59. The remaining failure, `studio-app.test.tsx` "returns to chat and
  starts fresh from the sidebar action", waits for the mocked `StudioArtifacts`, but Open artifacts
  already renders `ArtifactsView` at HEAD (group 16 routing); left for that group.
- `eslint` on the changed files: 0 errors (one `no-irregular-whitespace` in `skill-upload.tsx`
  fixed); 10 existing `react-refresh/only-export-components` warnings.
- `tsc -b --noEmit` (once, at the end): no errors in group 14/15 files. Errors remain in
  database-explorer, native-dataviz, studio/artifacts/editors/doc and workspaces/notebook
  (other groups).
- LLM judge (light, dark, phone composites above): C1, C1b, C3, C4, C4b, L11, F4b, L2b and N3
  read as the frames; L1, L5, N2 and N5 do not yet.

## Second pass (2026-12-04)

Shots: `.lakespace-audit/shots/14-15-studio-chat-news/r2/` (`<id>-built-{light,dark}.png`,
`<id>-comp-{light,dark}.png` = design | built, `L5-built-phone.png`).

| Frame | Before | Now | Notes |
| --- | --- | --- | --- |
| L4 Thinking | partial | fixed | `run-trace.tsx`: "Thinking" block (lake rule, fading first line, caret), one card per tool with icon tile, target "source · as ROLE", progress, Stop the run. Head "Working · N s". |
| L5 Interactive answer | partial | fixed (light, dark, phone) | Settled run folds to "Thought for N s" and one group card ("Ran 2 queries"); a row opens its SQL and output. Sources row (`answer-sources.tsx`), bordered follow-up chips, footer "38 s · 3 steps · 12.4K tokens". OpenUI answer body not re-measured. |
| L9 Errors and recovery | partial | partial | Failed card opens with reason, denied badge, Stopped bar with **Continue**, error bar with **Retry**. Missing: the access-denied card naming a role that can read the table (no such data). |
| L4–L9 top bar | not built | fixed | `thread-actions.tsx`: Share (people or roles over `/agents/studio/shares`), ⋯ Rename / Delete chat. Icon-only Share on phone. |
| L3 Drop files | not built | fixed | Overlay over the transcript; copy states the real limits (3 files, text/CSV/PDF/images), not the frame's 20 MB/5 files. Browsers hide file names while dragging, so the pill shows the count only. |
| L10 / AR2 chat column | partial | fixed | See "Artifact chat wiring". |
| AR10b mention chip | not built | fixed | Composer chip names the artifact; a marked or selected area replaces it with an area chip (X clears it) and the prompt "What should change in this range?". |
| L8, L8b, F4c, C2 Try it, L2 metric in @, N1, N2, N4a–N6b, M1–M9 | partial | partial | Not reached this pass. |

### Artifact chat wiring (built for real)

- Backend: `agents/tools/studio_artifacts.py` — `studio_artifact_read` (bounded outline, no data
  rows), `studio_artifact_propose` (sheet cells, doc paragraphs, deck text → one revision whose
  changes are pending, through `StudioArtifactService.record_run` as the caller; marked area
  enforced; stale version refused, never replayed), `studio_artifact_create` (doc or sheet, linked
  to the thread). Registered for every Studio agent except the Dataviz assistant and the skill
  author; the brief names the open artifact and marked area. `AgentMessageRequest.artifact`
  (`StudioArtifactTurnInput`), `LoopContext.studio_artifact`, event `studio_artifact` (v2
  passthrough), plain names in `plain_language.py`. `viz/studio_documents_store.py` now owns the
  `studio_artifact_service` instance; the router uses it.
- Frontend: event parsed in `assistant/events.ts`, AUX in `runtime/protocol.ts`, reducer part
  `studio_artifact` → transcript segment → `ArtifactChatCard` ("Sheet · v2 · 2 to review"),
  replayed from the journal. `artifact-chat-link.ts` + `ArtifactSplit`: the chat sends the open
  artifact and area; artifact tool calls drive the panel's "Astro is editing" bar, whose Stop stops
  the run; region popover Send puts the prompt in the composer with the area chip.
- Tests: `backend/tests/unit/test_studio_artifact_tools.py` (17), `artifact-chat-link.test.ts`.
- **Live AI: not verified.** The StarRocks/Ranger/Redis containers have been stopped for 22 h and no
  backend runs; starting the shared stack under the current load was not done. The L10/AR10b/editing
  shots use an artifact produced by the real service and tools (in-memory repository), served by
  the harness mock. Unverified: a real model choosing these tools and writing good changes.
- Not idempotent: `StudioArtifactService.create` has no receipt across artifacts, so a replayed
  create would make a second artifact (the loop does not replay tool calls). Recorded for group 16.

### Shared and cross-group files touched

`agents/api.ts` (optional `artifact` field), `assistant/events.ts`, `assistant/types.ts`,
`artifacts/artifact-views.tsx` (ArtifactSplit wiring), `artifacts/artifact-card.tsx`
(`artifactCardMeta`), `dataviz/dataviz.test.tsx` (renders the composer inside a QueryClient).
No `components/ui`, `theme.css` or `editors/` change. No PG migration needed.

### Checks (second pass)

- Backend: `test_studio_artifact_tools.py` 17/17; related unit files 440/441 — the failure
  (`test_neva_plain_prompts` navigation guide) reads a sidebar file another group renamed. Ruff on
  changed files clean; full mypy: 2 errors, both in unchanged files (`agents/memory.py`,
  `agents/capability_center.py`).
- Frontend: first full studio/assistant run 682/694. Fixed: composer crash on a My files response
  without `files`; tests updated to the new design without weakening (footer "1.2K tokens", stopped
  turn "Continue", the folded group and Thinking rows, cached composer queries in
  `mission-routing`, `ArtifactsView` mock in `studio-app`). Final run (studio, assistant, docs):
  83 files, 715/715. `use-assistant-transcript.test.ts` 17/17 after adding the new event to its
  switch.
- `tsc -b --noEmit`: the first run found one error of mine (`use-assistant-transcript.ts` switch);
  after the fix a second run shows errors only in database-explorer, native-dataviz and
  workspaces/notebook (other groups). `eslint` on studio, assistant events/types and agents/api:
  0 errors, 8 existing warnings.
- Harness `frontend/.shot-14-15-chat.mjs` deleted.

## Third pass (2026-12-05, PRECISION.md)

Shots: `.lakespace-audit/shots/14-15-studio-chat-news/r3/`. For every frame: `<id>-{light,dark}.png`
(frame), `<id>-built-{light,dark}.png`, `<id>-{light,dark}-comp.png` (frame | built) and
`<id>-{light,dark}-heat.png` (red where a channel differs by more than 24/255). Rendered at the frame's
viewport and theme with the frame's data: News uses a mock built from `source/news.mjs`
(edition 214, 30 Nov 2026, 06:00 Asia/Jakarta, the clock fixed at 08:00).

Every built page draws the Agent/Dataviz switch in the top bar, which no LakeStudio frame draws
(owner decision, recorded in the first pass). It costs about 0.3–0.6% on each wide frame and moves
top-bar controls about 100 px left. Text drifts 1–2 px against the frame renderer (the same Geist
lines set 1–2% wider in Chrome), so long lines wrap one word earlier: N3, N4a and N4c lose 24 px
under the headline from that wrap (N3 is 8.08% with the wrap removed in a diagnostic render).

| Frame | Diff % light (dark) before → after | Deviations found → left | Status | Comp, heat |
| --- | --- | --- | --- | --- |
| L8 Agent asks | 3.51 → 2.24 (2.30) | 9 → 0 | match | `L8-light-comp.png`, `L8-light-heat.png` |
| L8b Research plan | — | — | blocked: an editable plan with Approve needs a new research-run status (PG trigger in `0021_agents.sql`, migration 0072), a planner that returns steps with sources, and an owner change to "Studio agents act without asking"; RULES §342 forbids a Deep research button | — |
| F4c From My files | not shot (xlsx refused) → 2.30 (2.36) | 3 → 0 | match | `F4c-light-comp.png` |
| C2 Upload a skill | — | 3 → 3 | blocked: "Try it" needs a dry-run route that runs the agent loop with an unsaved skill and live-AI evidence (no backend or StarRocks running); reference files beside SKILL.md need skill-file storage; 5 MB vs the product limit `MAX_SKILL_BYTES` 25 MB is an owner decision | — |
| L2 metric in @ | 3.05 | 1 → 0 | match for the menu; the frame lists `sales_semantic.gross_margin` and a PDF that do not match "fin" (frame data) | `L2-light-comp.png` |
| N1 Front page | 5.72 (5.84) → 5.68 (5.80) | 9 → 5 | blocked: paper name "Toko Nusantara Daily" (no paper-name setting; the page says "News"); courier-switch annotation (stories carry no business events); comparison "Other cities" and "318 refunds of 2,565 orders" (the API gives the whole-view series and a day count); brief and ticker copy follow `moveText`/`subject` | `N1-light-comp.png`, `N1-light-heat.png` |
| N2 Desks in columns | 8.92 → 8.44 (8.66) | 5 → 3 | blocked: the Java city map needs coordinates the stories do not carry; the frame's spread mixes stories from other desks under Sales | `N2-light-comp.png` |
| N3 Reading a story | 11.74 → 11.65 (11.73) | 5 → 1 | blocked on font rendering (headline wrap); rest is frame data | `N3-light-comp.png`, `N3diag-heat.png` |
| N4a Hovering a number | 10.83 → 10.63 (10.82) | 2 → 1 | blocked as N3 (headline wrap) | `N4a-light-comp.png` |
| N4c Selecting text | 12.05 (12.43) | 1 → 1 | blocked as N3 | `N4c-light-comp.png` |
| N4b Live update | 5.88 (6.06) | 3 → 1 | blocked as N1; toast now "Updated 2 min ago", "6.0%" beside "6.1%"; "for all cities" is frame copy | `N4b-light-comp.png` |
| N5 Monitor alerts | 4.90 (4.95) | 7 → 4 | blocked: the monitor News record has no unit (so "+111%" not "+6.2 pts"), one measure (the frame lists four), no owner or story link | `N5-light-comp.png` |
| N6a Choosing an edition | 6.23 (6.39) | 1 → 0 beyond N1 | blocked as N1; the picker sits 100 px left with the top-bar switch | `N6a-light-comp.png` |
| N6b End of edition | 6.34 (6.73) | 3 → 2 | blocked: "Edition time" and "Email me critical stories" are not reader preferences (edition time belongs to the view's News settings; there is no notification channel) | `N6b-light-comp.png` |
| M7 Phone front page | 16.03 → 15.57 (16.02) | 6 → 3 | blocked: the phone shell (status header with edition and bell, bottom tabs Chat/News/Dashboards/Files/More) is shared with M1–M5 and M10–M25 of other groups | `M7-dark-comp.png` |
| M8 Phone story | 17.92 (17.90) | — | blocked as M7 (phone shell) | `M8-light-comp.png` |
| M9 Tablet front page | 9.78 → 9.77 (10.51) | 4 → 2 | blocked: the tablet header (edition and paper name, bell, search) replaces the top bar and masthead, shell-level as M7 | `M9-light-comp.png` |
| C1 Skills (re-measured) | 2.31 (2.39) | 0 | match | `C1-light-heat.png` |
| L11 Account menu (re-measured) | 4.09 (6.02) | 0 in the menu | match; the welcome page behind it is L1 | `L11-dark-comp.png` |

Not re-measured this pass (the earlier harness and its capability, memory and connector mocks were
deleted with it): C1b, C3, C4, C4b, F4, F4b, L2b, L3, L4, L5, L9, L10, AR10b. Their second-pass
statuses stand until measured.

### Changes

- **L8 card** (`runtime/hitl/*`): the agent's question above the card; a select with
  `value_descriptions` draws described radio rows; dates use the calendar picker; every card ends
  with "Your answer is saved with this chat.", **Skip** and the answer button. The run folds its
  tools and stops the false "Writing" while a card waits; Attach and the model picker stay usable
  for the next message. Backend: `human_input.py` accepts `x-value-descriptions` (one per value).
- **F4c**: Excel workbooks attach (`attachments.py` reads each sheet as CSV with stdlib zip/XML,
  refuses DOCTYPE/ENTITY, bounded to 16 MiB unpacked, 20 sheets); the card says
  "From My files · 18,240 rows".
- **L2**: the @ menu lists metrics (`semantic_views.py` returns up to 50 `metric_names`).
- **N5**: an alert held by an incident shows the incident's six steps and its state badge
  (`GET /intelligence/incidents`, already served; monitor alerts are recorded as incident signals).
  Triaged reads neutral and Decision pending warning, as the frame.
- **N3/N4**: the edition picker and Monitor alerts stay in the top bar on a story; the prose column
  is 530 wide; the "On this story" rail no longer marks the side panels as read while they sit
  beside the article.
- **N2**: jumping to a desk from the condensed masthead no longer hides the desk heading under it
  (`scroll-mt-[66px]`); a driver within ±1% reads flat (neutral text, grey bar).
- **N4b**: "Updated 2 min ago" from the new pressing; both percentages at one precision; the unit is
  written once (it was "112 SKUs SKUs").
- **N6b**: repeated "what to check" sentences are listed once (they were duplicate React keys).
- **M7/M9**: business conditions are four cards on a tablet, hidden on a phone; In brief sits beside
  the lead from 768 px; the lead headline and paper name use Display/Small on a phone.
- Sidebar rows use the full width at rest; the ⋯ button overlays the row on hover (L1 row width).

No PG migration written: 0072 is needed only for L8b and waits on the owner.

### Docs

`studio/02-ask-questions.md` (Metric in @, Excel and "From My files" cards, the agent's card with
Skip and the saved note) and `studio/08-news-and-alerts.md` (incident states, "Updated 2 min ago").

### Shared and cross-group files touched

`intelligence/semantic-views-api.ts`, `intelligence/semantic_views.py`, `assistant/attachments.py`,
`assistant/human_input.py`. No `components/ui`, `theme.css` or `lib/format.ts` change.

### Live AI (artifact chat wiring)

Still blocked: `docker ps` shows only the PG metadata databases, OpenSandbox and the model router;
StarRocks, Ranger, Redis and the backend are not running, and starting them needs new containers,
which this task did not authorize.

### Checks (third pass)

- Frontend: `vitest --maxWorkers=2` on studio and docs: 57 files, 476/477; the failure was my new
  N4b test matching the strip and the tablet card both, fixed; news and intelligence re-run 30/30;
  sidebar 10/10 (the truncated-title test now hovers first, because the actions show on hover).
  `eslint` on the changed files: 0 errors (one new fast-refresh warning removed by moving the
  incident labels to `news/format.ts`). `tsc -b --noEmit` once: no errors in studio, intelligence or
  docs.
- Backend: `test_human_input`, `test_studio_file_attachments`, `test_semantic_view_metric_names`
  51/51; `test_assistant_*`, `test_semantic_view*`, `test_studio*` 1109/1109. Ruff on changed files
  clean. Full mypy: 1 error in `task_orchestration/router.py:795` (not touched by this group).
- Judged light, dark and phone composites: L8, F4c, C1, L11 read as the frames; N5, N6a, N4b and
  M9 now read as the frames apart from the blocked items; M7/M8 do not (phone shell).
- Harness `frontend/.shot-14-15-r3.mjs`, `.shot-14-15-news.mjs`, `.shot-14-15-diff.py` copied to the
  session scratchpad and deleted from the worktree.

## Fourth pass (2026-12-05, frame wins, migration allowed)

Shots: `.lakespace-audit/shots/14-15-studio-chat-news/r4/`, same naming and diff as the third pass.
The harness data now follows `source/news.mjs`: paper "Toko Nusantara Daily", Surabaya against the
other cities, the courier event on 18 Nov, seven city dots (Jakarta to Denpasar), alert measures,
owner FINANCE_OPS and the story link, Edition time 06:00 Asia/Jakarta and the email preference on.
The C2 shot uploads a real SKILL.md and `refund_reasons.csv` and runs Try it through the page; the
harness logs the request body (question, unsaved skill, file names).

| Frame | Diff % light (dark), r3 → r4 | Status | Comp, heat |
| --- | --- | --- | --- |
| N1 Front page | 5.68 → 3.81 (3.95) | match: masthead from the view's Paper name, "Other cities" line, courier-switch mark | `N1-light-comp.png`, `N1-light-heat.png` |
| N2 Desks in columns | 8.44 → 7.02 (7.27) | match: city map from the city reference, dots sized by the day's value, Malang above baseline; the frame's Operations story under Sales is shown as a Sales story (frame mixes desks) | `N2-light-comp.png`, `N2-phone-dark.png` |
| N3 Reading a story | 11.65 → 6.61 (6.70) | match: headline on one line at 665.6 px (frame renderer 665.6 px); the prose wraps one word later because the frame sets each word as its own node with 4 px gaps | `N3-light-comp.png` |
| N4a Hovering a number | 10.63 → 6.94 (7.09) | match; the popover follows the figure, which sits one line end over (prose wrap as N3) | `N4a-light-comp.png` |
| N4c Selecting text | 12.05 → 6.95 (7.16) | match | `N4c-light-comp.png` |
| N4b Live update | 5.88 → 4.02 (4.22) | match | `N4b-light-comp.png` |
| N5 Monitor alerts | 4.90 → 4.45 (4.51) | match: units (pts for rates, amounts for money), four measures, owner, story link, six statuses | `N5-light-comp.png` |
| N6a Choosing an edition | 6.23 → 4.89 (5.06) | match | `N6a-light-comp.png` |
| N6b End of edition | 6.34 → 5.44 (5.83) | match: Edition time from the view's News settings (read-only for a reader), "Email me critical stories" saved as a reader preference | `N6b-light-comp.png` |
| C2 Upload a skill | — → 1.82 (1.88) | match: reference files beside SKILL.md, 5 MB in total, Try it on the unsaved skill | `C2-light-comp.png`, `C2-phone-light.png` |
| M7, M8, M9 | not re-shot | blocked: phone and tablet shell is built in the M15 shell wave | r3 |
| L8b Research plan | — | keputusan owner: tetap otonom (Studio researches without a plan to approve); not built, no migration | — |

### Backend

- News (`newsroom.py`, `newsroom_contracts.py`): `NewsConfig.paper_name` and `event_dimension`
  (stored with the view's News config, no migration); event proof groups follow the leading value
  of the event dimension per slice value and mark the days it changes; a slice story carries its
  peers, the average of the other values as a comparison series and the city coordinates from the
  existing city reference (`city_centre`). Peers, comparison and events need their own proof query
  and are removed for a reader who cannot reproduce it (a row-filtered reader keeps the story).
  `NewsPreferences.email_critical` is stored; **sending the email is separate work** (no email
  channel exists).
- Monitor News (`contracts.py`, `engine.py`, `engine_router.py`): unit, up to four measures (the
  monitor plus related monitors on the same view, week against week before), owner (the monitor's
  role), `story_id` set by `link_story` only for a story the caller can read, and the statuses
  triaged, investigating, decision_pending, acting, observing. The record is JSON in the revision
  store, so no enum migration.
- C2: migration `0072_skill_files.sql` (table `config_skill_files`, RLS by the parent skill, web
  writes only, row guard on name, type and owner, epoch guard, rollback file); `trial_skill` on the
  governed message route joins an unsaved, checked skill to one turn; `MAX_SKILL_BYTES` 5 MB for
  SKILL.md and its files together. 0072 was not applied to the shared dev DB.
- The News settings page gains **Paper name** and **Mark business events from**.

### Docs

`studio/08-news-and-alerts.md` (setting up News for a view, comparison line, event marks, city map,
Edition time, email preference, alert measures, owner, six steps), `studio/09-capabilities.md`
(upload with files, Try it), `ai-ml/06-skills-and-tools.md` (pointer).

### Shared and cross-group files touched

`frontend/public/fonts/Geist-{Regular,Medium}.woff2` replaced by Geist 1.800 (the frame renderer's
version; 1.400 set the headline 674.5 px wide in a 670 px column) and `GeistMono-*` by 1.701,
subset to the previous code points (18 rare CJK brackets dropped). `agents/api.ts` (`trial_skill`,
files on upload), `intelligence/semantic-views-api.ts`, `news/format.ts` (`isCurrency`). No
`components/ui`, `theme.css` or `lib/format.ts` change.

### Live AI (artifact chat wiring)

Not recorded. The shared stack started by another worker had the gateway, disposable PG and Redis,
but the backend refuses to start without StarRocks and the coordinator decided not to start
StarRocks; that stack was stopped. Live evidence waits on the engine lane (`NOVA_ENGINE=nova`
starting without StarRocks). I started no containers.

### Checks (fourth pass)

- Backend: newsroom, intelligence engine and personal-skill unit files 105/105, then all
  `test_newsroom*` 201/201 after the mypy fix. PG17 (`-m metadata_pg`, disposable fixture):
  first run 2 failures with `MetadataSchemaMismatch`, rerun 83/83 (skill files, agents,
  classified_at). Ruff on changed files clean; full mypy first 9 errors in `newsroom.py` (variable
  reuse), fixed, then clean.
- Frontend: full `vitest --maxWorkers=2`: 2345/2351; the 6 failures re-run alone: 5 pass (load
  timing in native-dataviz, sql completion, artifact views), 1 was mine (skill upload body gained an
  empty `files`), fixed by sending files only when present, then 46/46. Docs 15/15. `eslint` on the
  changed files 0 errors; `tsc -b` clean.
- Judged light, dark and phone: N1–N6b and C2 read as the frames; the N2 map is legible in dark
  and on a phone; C2 fits at 390 px.
- Harness files copied to the session scratchpad and deleted from the worktree.

## Putaran 5: shell ponsel/tablet M15 (2026-12-05)

| Frame | Diff terang / gelap | Penyimpangan | Status |
| --- | --- | --- | --- |
| M7 News depan, ponsel | 5,41 / 5,49 % | antialias teks; baris In brief 2 px lebih lebar | match |
| M8 Cerita, ponsel | 6,71 / 6,75 % | antialias teks; tombol footer 2 px lebih lebar | match |
| M9 News depan, tablet | 3,69 / 3,76 % | sakelar Agent/Dataviz dihapus (keputusan owner); lonceng dan cari di posisi frame; sisa beda hanya data harness | match |
| M1 Chat ponsel, sambutan | 3,72 / 3,66 % | Sapaan rata kiri, tiga baris saran 60 px dengan keterangan `view · metric`, composer di bawah. Sisa: ukuran teks pil agen dan nada ikon model berbeda sedikit | match |
| M6 Chat di samping artefak, tablet | 4,09 / 6,19 % | Penyimpangan yang dicatat: tombol ⋯ dipertahankan (Rename/Delete tidak punya jalur lain di tablet); meta "Answered in 12 s" mengikuti M2; baris sumber "From a query on your data" dan footer umpan balik tetap; chip konteks artefak di composer dan catatan "Edits you ask for here appear in the open artifact." adalah perilaku tautan artefak; baris pertama tersorot di frame adalah status pilihan; border fokus composer | match |
| M15 Dashboards, tablet | 8,91 / 9,01 % | shell sama; isi dasbor milik grup 17 | menunggu grup 17 |
| S1 Notifikasi | 3,01 / 3,14 % (popover 6,22 / 6,47 %) | hanya teks | match |
| P1 Home ponsel | 6,55 / 6,74 % (header 2,54 / 2,43 %) | isi Home milik grup Home | match |

Data harness sama dengan data frame. Lebar 2 px muncul karena outline 1 px frame ikut tata letak;
build dirender 390/818 px dan ditempel di (1, atas+1).

**Dibangun.** Ukuran compact/medium/wide, tab bawah LakeStudio, News ponsel/tablet
(`news-small.tsx`), cerita ponsel, dan lonceng (popover desktop, sheet ponsel). Feed dibaca saat permintaan sebagai pemanggil: run task graph gagal 7
hari dengan peran pemanggil, dan event workspace `shared`/`access` 30 hari. Status baca disimpan di
preferensi pribadi `notifications.read`; migrasi **0075** memperluas `preference_is_personal`
(rollback mengembalikan daftar 0070).

**File bersama.** `search-provider.tsx` (prop `shortcut`), `top-bar.tsx` (lonceng; padding
AskAstro `ps-[5px] pe-[7px]`), `phone-header.tsx` (lonceng), `backend/app/main.py` (router
`/notifications`), `dashboard/index.tsx` (span placeholder dan komentarnya dihapus atas instruksi
koordinator).

**Temuan T2.** Header shell tepat 52 px; selisih 1 px berasal dari outline frame, jadi perbaikannya
di komposit harness (tempel di x 1, y 29). `top-bar.tsx` tidak diubah untuk ini.

**Terbuka.** Belum ada sumber per pengguna untuk jenis health, access (grant peran) dan Astro;
filter Mentions kosong; tanpa badge belum dibaca (frame tidak menggambarnya); kueri task gagal
hanya diuji PG17 pada tabel kosong.

Docs: `studio/08-news-and-alerts.md` (ponsel/tablet) dan `getting-started/03-navigating.md`
(Notifications).

### Pemeriksaan (putaran 5)

- Backend: unit notifikasi 9/9; PG17 `-m metadata_pg` (fixture disposable) 4/4, bersama 0070 9/9.
  Unit penuh: 14906 lulus, 8 gagal: 6 ML (scipy Darwin 27, sama dengan 3 error koleksi),
  `test_no_unreviewed_server_side_casts` (repo streams/agents, perubahan worker lain) dan
  `test_the_navigation_guide_names_every_menu_and_tab` (input tidak berubah dari HEAD). Ruff file
  berubah bersih; mypy penuh bersih.
- Frontend: `vitest --maxWorkers=2` penuh (bersamaan dengan pytest) dihentikan setelah 60 menit;
  32 file timeout. Ulang tersendiri: studio-chat
  33/33, navigation-material 6/6, 30 file lain 370/371. Satu sisa:
  `configuration-tab.test.tsx` "binds only published Semantic Views" gagal tetap pada file
  agents yang ditulis ulang worker lain. News 15/15, lonceng 3/3, docs 15/15. `eslint` 0 error; `tsc` bersih.
- Harness disalin ke scratchpad lalu dihapus.

## Ronde 8 · M1 dan M6

- **M1**: sumber saran baru `GET /search/suggested-questions?agent_id=` (`app/modules/search/suggestions.py`). Isinya pertanyaan terverifikasi dari Semantic View yang lolos `semantic_view_service.list_active_for_agent` sebagai pemanggil (cek akses sumber dan entitas per peran), bergiliran antar-view, tanpa duplikat, maksimal 8. Tes negatif `test_suggested_questions.py`: ANALYST tidak mendapat saran dari `payroll_semantic`, FINANCE mendapatnya (3/3). Frontend: `studio-suggestions.tsx` (baris ponsel 60 px, tile 32, keterangan view · metric), cadangan ke pertanyaan contoh agen.
- **M6**: fixture harness sama dengan frame (thread t1, sheet "Refunds by courier" v3, 7 baris kurir). Panel artefak tablet: header 52 px dengan Full screen dan Close, sheet dibaca sebagai tabel (`sheet-table-view.tsx`), kolom chat 340 px. Di ponsel dan tablet tile sheet hijau seperti frame mob_studio; desktop tetap lake.
- Shot: `.lakespace-audit/shots/01-shell/M1-*`, `M6-*`.

## Round 12 · 6 December 2026: Group 14 reshoot on current source

Harness: `frontend/.shot-14-chat.mjs` (Playwright, `/api/**` mocked, vite on 127.0.0.1:5174),
`r12/shoot.sh` and `r12/reshoot-all.sh` (one line per frame; `zsh reshoot-all.sh [frame…]`),
diff threshold 24/255. Phone frames are compared on the 388×764 app area against the design
crop at x 1, y 46 (status bar and home indicator excluded). Shots:
`.lakespace-audit/shots/14-15-studio-chat-news/r12/<frame>-built-{light,dark}.png`,
`<frame>-{light,dark}-comp.png` (design | built) and `-heat.png`. Log: `r12/reshoot-r12-final.log`.

| Frame | Light / dark % | Status | Built this round, and what remains |
| --- | --- | --- | --- |
| L1 Welcome | 1.58 / 1.69 | match | New: role-switch notice (32 px, radius 9, info tint, 14 px info icon, Caption text, **Dismiss**); greeting uses the first word of the preferred name; question cards show the view's icon (chart, dollar, people, map pin) and the "view · metric" source, rows 10 apart; **Continue where you left off** mixes the newest chats and artifacts (kind tile, "Slides · edited 1 h ago"), newest first, an artifact opens on its page. Recorded: the desktop sheet tile stays lake (M6 decision), the third card is the harness's own chat. |
| L2 Mention data with @ | 2.25 / 2.30 | match | Views and metrics are listed (`view.metric · Metric`); only harness data differs. |
| L2b Use a skill with / | 2.31 / 2.36 | match | Thread fixture added. Recorded: the frame's group card reads "Used weekly-sales-memo" while L7 and L8 read "Loaded …"; LakeStudio keeps "Loaded". The answer keeps its sources row and feedback footer (round 8 decision). |
| L3 Drop files to add | 2.97 / 2.95 | match | Copy states the real limits (3 files; text, CSV, PDF or image). |
| L3b Files attached | 2.67 / 3.42 | partial | File cards match. Not built: per-file upload progress and the "Over 20 MB · not added" card, because files are read in the browser and an oversize file is refused before it becomes a card. |
| L4 Thinking, L5 Interactive answer, L9 Errors, L10 Artifact panel | not re-measured | partial | Built in pass 2. The harness has no live-run, OpenUI, failed-run or slide-deck fixtures this round; L9 still lacks the access-denied card naming a role that can read the table. |
| L8 Agent asks before continuing | 1.37 / 1.42 | match | Streamed scenario `SCEN=L8`. |
| L11 Account menu | 2.05 / 2.26 | match | Role submenu with "Default", search and "18 more roles · scroll or search" (24-role fixture). The dark frame's "Appearance · Light" is the generator's text; the built menu names the theme in use. |
| C1 / C1b / C2 / C3 / C4 / C4b | 1.09/1.18, 0.87/1.01, 2.11/2.18, 2.09/2.28, 1.98/2.04, 1.82/1.90 | match | Memory list fixture added for C4 and C4b. |
| F4 / F4b | 1.61/1.66, 2.79/2.93 | match | Six-file fixture for F4b. Recorded: "Pick up to 3 files" follows the composer limit, the frame says 5. |
| M1 Phone · Welcome | 4.25 / 4.30 | match | Only the third suggestion's text differs (harness data). |
| M2 Phone · Answer | — | partial | Inside a thread the tab bar now hides and content starts 12 px under the app bar, as the frame. The answer body is L5's interactive answer, not re-measured. |
| M3 Phone · Attach sheet | 18.13 / 7.43 | partial | New `PhoneSheet` (radius 20, grabber 20, header 44, body 4 12) with **Add to this chat**: Upload from device, Take a photo (camera), From My files, 60 px rows with slate tiles, and "Files stay in this chat. They are not added to your data." Recorded deviation: no **From a stage** row (F4 decision), so the sheet is one row shorter, which is most of the difference; the note drops "and in My files" because chat files are not stored. |
| M4 Phone · @ mention sheet | 6.09 / 6.76 | match | New **Mention** sheet (526 px plus the home inset): search field in step with the text after "@", Semantic views and Files with 56 px rows, lake view tiles and file-type tiles, "Semantic view · N metrics" and "My files · date" captions, the no-tables note. Remaining difference is harness data. |
| M5 Phone · Chats | 6.90 / 6.79 | match | New Chats page in the Chat tab (replaces the drawer there): Search chats, Today / This week / Earlier, 56 px rows "agent · time". The harness's thread dates put every row in This week or Earlier. |
| M6 Tablet · Chat beside an artifact | 4.09 / 6.19 (round 8) | match | Unchanged code; this harness has no tablet artifact fixture. |
| F4c Attached from My files | — | partial | Card meta reads "From My files · 18,240 rows"; not shot. |
| L7, L7b, L8b | — | owner decision | Agents act without asking; research runs without a plan to approve. |
| F1–F3b | — | other group | Group 16. |

### Changes

- `studio-chat.tsx`: `RoleSwitchNotice` (last acknowledged role kept per browser under
  `lakespace.studio.last-role`, written on **Dismiss** or when a question is sent), `greetingName`,
  `SuggestedQuestions` takes the verified question objects, `ContinueWhereYouLeftOff` merges
  `studioArtifactsApi.list` with chats; phone thread padding 12.
- `studio-suggestions.tsx`: map-pin icon for store, city and region views.
- New `phone-sheet.tsx` (`PhoneSheet`, `PhoneTouchRow`), `studio-phone-chats.tsx` (M5).
- `composer-parts.tsx`: phone `AttachMenu` opens the M3 sheet; `studio-composer.tsx`: camera input,
  phone mention sheet; `composer-menus.tsx`: `PhoneMentionSheet` and `phoneMeta`.
- `index.tsx`: Chat history opens the Chats page on a phone; the tab bar hides inside a thread.
- Docs: `studio/01-what-is-studio.md`, `02-ask-questions.md`, `04-conversations-and-history.md`.

### Checks (round 12)

- `tsc -b` clean; eslint on changed files 0 errors.
- `vitest run src/features/studio src/features/assistant`: 85 files, 746 tests passed (includes
  the new L1 welcome test, the M3 and M4 sheet tests and the M5 Chats test that replaces the
  drawer test). Docs content and markdown tests 15/15.

## Round 12 · Group 15 News re-check

`r12/news-all.sh` re-shot N1–N6b and M7–M9 on the current source (`r12/news-r12.log`). The News
code (`news/**`, `studio-intelligence.tsx`) has not changed since the round 4 and round 5 shots,
and the desktop renders confirm it: built N1, N3 and N5 (light) differ from the round 4 built
images by 0.17 % (the sidebar's Recent list only); N2 and N6b differ by about 5 % from the scripted
scroll position, not from the page. Measured against the design this round: N1 3.70 / 3.82,
N3 6.50 / 6.57, N4a 6.83 / 6.96, N4b 3.82 / 4.00, N4c 6.99 / 7.38, N5 4.36 / 6.52, N6a 4.52 /
4.66, N6b 5.70 / 6.08, N2 8.02 / 8.29 (scroll as above). The phone and tablet frames measure
higher with this round's app-area crop and the restored harness's fixture (M7 10.36, M8 12.86,
M9 7.90 light): the ticker items and lead paragraph come from different mock data than round 5's
harness, which measured 5.41, 6.71 and 3.69 on the full frame. No News code changed, so the round
4 and round 5 statuses in PAGES.md stand (13 frames: 12 match, 1 board).

The harness files are kept in `r12/harness/`; copy both into `frontend/` before running `reshoot-all.sh` or `news-all.sh`, and delete them afterwards.

## Round 12 · Group 14 partials: fixtures, L9 access card, L3b, M2, F4c

Shots are in `.lakespace-audit/shots/14-15-studio-chat-news/r12/` (`<id>-built-<theme>.png`,
`<id>-<theme>-comp.png`, `<id>-<theme>-heat.png`); `reshoot-all.sh` now covers L4, L5, L9, L10
and F4c with harness fixtures (`SCEN=L4`, `L5=1`, `L9=1`, `L10=1`).

| Frame | Light % | Dark % | Status | Notes |
| --- | --- | --- | --- | --- |
| L3b Files attached | 2.91 | 3.29 | match | Reading card with progress, "Over 2 MB · not added" card. The frame says 20 MB; the limit is 2 MB (32 KB for text). |
| L4 Thinking | 2.61 | 2.66 | match | Live stream held mid-run. Timers read 2 s instead of 14 s and 6 s (real elapsed time). |
| L5 Interactive answer | 4.38 | 5.14 | partial | KPI tiles, what-if and result table. The chart and map need governed preview and map fixtures; no status badges, follow-ups, Trusted sources or memory bar in the fixture. Currency shows "1.2B" without "Rp", and deltas read as percent, not points. |
| L9 Errors and recovery | 3.88 | 4.84 | match | Access-denied card built (below). Not built: Request access (no access-request workflow exists), the "Changed the plan" retry line and a cancelled chart card (stored steps carry no cancelled status). |
| L10 Artifact panel open | 4.56 | 5.70 | partial | The panel is the Group 16 slides editor (880 px, AR frames) instead of L10's 660 px viewer; L10 predates the AR frames. Recorded as a design disagreement. The chat column's pickers truncate at 300 px. |
| F4c Attached from My files | 1.65 | 1.75 | match | "From My files · 18,240 rows". |
| M2 Phone answer | 11.64 | 11.67 | partial | Jump to latest, two large KPI tiles per row, no note under the composer. Left: the Interactive answer frame, the phone thought row and the header ⋯, and the chart. |

### Changes

- L9 access card, end to end:
  - `backend/app/modules/assistant/access_denied.py` reads the refused table from the engine
    message ("privilege(s) on TABLE x for this operation"). The database comes from the query or
    the session.
  - It then asks Ranger (`effective_access`) which of the caller's own other assigned roles can
    SELECT it. At most 8 roles, a 2 s limit, and an empty list on failure. Other users' roles are
    never listed.
  - `query_execute` returns `ACCESS_DENIED` with that record. The loop stores it on the tool step
    (`access_denied`) and sends it on `tool_status`, and `events_v2` passes it through on
    `tool.status`.
  - The frontend maps it in the stored-step and journal replay paths to a **Denied** card plus
    `AccessDeniedCard` (`studio/access-denied-card.tsx`). **Switch to ROLE** switches the role the
    same way the Studio role menu does, then reloads.
- L3b:
  - `readAttachment` reports read progress.
  - A refused file stays as a red card (`AttachmentRefused`, with its reason announced in a status
    region). A file that could not be read offers retry.
  - Each file is attached as soon as it is read, so a slow file no longer holds the others back.
- M2:
  - "Jump to latest" shows when the reader is away from the end.
  - The composer note is hidden on phones.
  - KPI tiles keep the large figure on phones; the compact figure stays for narrow desktop panes
    (O2).
- Docs: `studio/02-ask-questions.md` covers the reading and not-added cards, the access card and
  Jump to latest.

### Checks

- Backend:
  - `test_assistant_access_denied.py` (7) and the `test_studio_events_v2.py` refusal case pass,
    together with `test_assistant_stage_c.py`.
  - Ruff and mypy pass on the changed modules.
- Frontend:
  - `tsc -b` and eslint on the changed files pass.
  - New tests: `run-trace` (access card), `replay-thread` (stored and journal refusal) and
    `studio-composer` (L3b cards).
  - `vitest run src/features/studio src/features/assistant`: 85 files, 751 tests passed. Coverage
    was not run; it is left to CI.
- Not verified: a live engine refusal through Ranger. No StarRocks testing was done; the
  engine-message format is taken from recorded refusals in the tests.

## Round 13 · Group 15 verification (2026-12-06)

The dispatch counted News as 4 not built and 8 partial; that is the committed
PAGES.md (before round 4). Re-shot all twelve frames on the current source with
`.lakespace-audit/shots/14-15-studio-chat-news/r12/news-all.sh` (light / dark %):

| Frame | Light / dark | Status |
| --- | --- | --- |
| N1 | 3.70 / 3.82 | match |
| N2 | 8.02 / 8.29 | match; above round 4 (7.02) because the mock's Operations desk sits under Sales where the frame shows a Sales story (content, not layout) |
| N3 | 6.50 / 6.57 | match |
| N4a | 6.83 / 6.96 | match |
| N4b | 3.82 / 4.00 | match |
| N4c | 6.99 / 7.38 | match |
| N5 | 4.34 / 4.38 | match; the script opened `item=n1`, an id the mock does not have, so no row was selected (6.52 dark); fixed to `item=al-sby` |
| N6a | 4.52 / 4.66 | match |
| N6b | 5.70 / 6.08 | match |
| M7 | 10.36 / 10.35 | match: shell, masthead, ticker, lead, chart and In brief as the frame; the lead copy is one line longer and the ticker items differ (mock) |
| M8 | 12.86 / 12.81 | match: bar, badge row, headline, sections, chart card and Ask bar as the frame; the mock story prose is longer, which moves the chart down |
| M9 | 7.90 / 8.52 | match |

Left on N5 by design of the investigation result (round 4): "Investigate again"
once an investigation exists, the window line, "Continue in Studio" and the
evidence fold. No product change this round.

## Round 12 recheck (2026-12-06): Group 14 partials

| Frame | Now | Changed | Left |
| --- | --- | --- | --- |
| M2 | 11.67 / 11.69 | On a phone the folded "Thought for" row is a 44 px full-width row with a brain icon, Body/Medium text and the chevron at its end (`run-trace.tsx`). Jump to latest and two KPI tiles per row were already built; the frame has no composer note either. | The shared Interactive answer frame with Saved, the header ⋯ (thread actions), the agent row 7 px lower, fixture KPIs (3 against 4), no chart (L5 fixtures) |
| M3 | 18.13 / 7.43 | None | Blocked by decision F4: no From a stage row |
| L5 | 4.38 / 5.14 | None | Blocked by fixtures: chart and map need governed preview and map fixtures |
| L10 | 4.56 / 5.70 | None | Blocked by decision: the AR slides editor (880 px) replaces L10's 660 px viewer |

## Round 13 (2026-12-06): L5 fixture and the L10 decision

**L5** has a full fixture (`L5=1` in `.shot-14-chat.mjs`):
- a line chart "Refund rate by week" through a mocked governed draft query
- the city table with a Status column
- a GeoMap of the four cities
- refunds in IDR

Measured at 10.05 / 10.37 (it was 4.38 / 5.14 without the chart and map). Left:
- The what-if shows as a stacked panel; the frame puts it in one row with "Projected refund rate".
- ResultTable adds its Filter rows toolbar and row count.
- Status is text, not badges.
- GeoMap draws a 220 px basemap with "View locations"; the frame has a compact 98 px outline map.
- The chart is one series; the frame has Surabaya and other cities.
- Follow-up questions and the memory note come only from live events and are not kept with a stored answer, so a reopened thread cannot show them. Showing them needs the server to store them.

**L10 is blocked by a design conflict.** L10 draws a 660 px read-only artifact viewer beside the chat. The newer Group 16 AR frames draw the 880 px slides editor in the same place, and the product follows AR. Options:
1. Follow AR: regenerate L10 from the AR editor, or record it as an accepted deviation. No code change.
2. Build L10: opening an artifact from chat shows a 660 px read-only viewer with **Open in editor**, and the 880 px editor opens only from Artifacts or that button.
3. Width by context: keep the editor, but at 660 px when it is opened from a chat.

## Round 14 (2026-12-06): L5 built, L10 decided

**L10**: owner decision, option 1. The newer AR frames win: an artifact opened from chat uses
the same 880 px editor. L10 is recorded as superseded (n/a).

**L5** is now 6.43 / 6.88 (it was 10.05 / 10.37):
- What-if: on a wide answer the controls sit on one line under **What if** (container query on
  the Controls section, `layout-view.tsx`). The slider shows 120 px with its value after it, and
  the segmented control drops its visible label (still read by screen readers).
- Table: a table of ten rows or fewer has no Filter rows box. A column named Status shows each
  value as a status badge (`result-table.tsx`, `badges`; Above/Over limit red, Watch/At risk
  amber, Normal/On track green, other words use the shared lifecycle tones).
- Map: inside a Row the GeoMap is a 142 px frame without its own title row, and its count line is
  read only by screen readers unless something was left out (`geo-map.tsx`, `map-surface.tsx`).
  **View locations** stays.
- Follow-ups are already kept. The `suggestions` event is sent before the answer is saved, the
  event journal stores it (`events_v2.PASSTHROUGH`), and replay restores it. New test:
  `replay-thread.test.ts` "keeps a saved answer's follow-up questions from its journal (L5)". No
  server change. The L5 fixture has no journal, so the shot does not show them.
- Memory is an accepted deviation with a follow-up (L5-MEM). Memories are written by the
  asynchronous learning job (`task_orchestration/internal_handlers.py` → `remember_user_message`)
  after the answer is saved, and the job marks only the question's `learning_state`. Showing
  "Memory updated" on a saved answer needs a learning result on the message row, a learning-actor
  grant, and an API field. That is a PG schema and grant change, not existing storage. Memories
  stay visible and editable in **Memory**.
- Docs: `studio/03-charts-in-answers.md` (Status badges, the compact map, the what-if line) and
  `studio/02-ask-questions.md` (follow-ups kept on reopen).

Decisions asked (L5 and M2):
1. The "Interactive answer" heading with Saved, and the bordered 240 px DatavizChart and titled
   ResultTable cards, against the frame's inline 110 px chart and untitled table.
2. Metric deltas in points ("+3.1 pts") and red for a rise where lower is better. This needs a
   new Metric argument in the layout language (frontend, server validation, prompt contract and
   docs).

Fixture only: one chart series, no "Projected refund rate" row, the source line.

**M2** re-measured with the chart drawn: 12.88 / 12.74, scrolled to the start. Left: the two L5
decisions, header ⋯, the phone status bar, 3 KPI tiles against 4.

### Checks
- vitest (`--maxWorkers=2`): `studio/runtime`, `studio/intelligent-ui`, `replay-thread`,
  `turn-content`: 14 files, 145 passed; `features/docs`: 15 passed.
- eslint on the changed files: clean. tsc: no errors in the changed files.
- Shots: `.lakespace-audit/shots/14-15-studio-chat-news/r12/{L5,M2}-{light,dark}-comp.png`.

## Round 15 (2026-12-06): owner decisions A and B

Decisions: (A) option 2, (B) option 1.

**(A) Inside a chat answer the page follows the frame.**
- `DatavizChart` takes `inline`: no card of its own and a 128 px chart (`registry.tsx`). It
  stays a 240 px card everywhere else.
- `ResultTable` takes `titleBar={false}`: no title, CSV or filter bar. The title still names
  the table for screen readers, and a table of more than ten rows keeps Filter rows
  (`result-table.tsx`, `layout-view.tsx`).

**(B) Metric deltas in points and a better direction.** The layout language's `Metric` takes two
optional arguments after `decimals`:
- `delta_unit`: "relative" (the default) or "points". With "points", a 0.031 difference of two
  rates reads as "+3.1 pts".
- `better`: "up" (the default) or "down". With "down", a rise reads red and a fall green.

Where it changed:
- schema: `layout.ts`, regenerated into `ui_components.json` with `pnpm components:bundle`;
  `components:check` passes
- prompt rule with an example
- server check: points need the percent format (`ui_layout.py`)
- rendering: `figure-tile.tsx`
- tests: `test_ui_layout.py` (a points/down Metric is accepted; a points Metric that is not a
  percent and an unknown direction are refused), `layout-view.test.tsx` ("+3.1 pts" red,
  "+25%" green)
- docs: `studio/03-charts-in-answers.md`

The L5 fixture now uses the new arguments.

Shots:

| Frame | Light % | Dark % | Status |
| --- | --- | --- | --- |
| L5 | 6.74 | 7.35 | fixed |
| M2 | 13.04 | 12.91 | fixed |

The numbers are slightly above round 14 (6.43 / 6.88). The "Interactive answer" heading and
32 px badge rows shift the page against the frame's scroll position. Left, fixture only:
- one chart series without legend or annotation
- no projected-rate row
- the source line

The M2 header ⋯ follows the recorded M6 deviation.

## Round 4 · From a stage (2026-12-07)

Owner decision: build "From a stage" on desktop (F4) and phone (M3) and match the frames.

| Frame | Measured (built vs frame) | Status |
| --- | --- | --- |
| F4 Attach menu | 236×96, radius 10, padding 4, rows 28 on a 29 px pitch, 14 px icons, x 5 px left of Attach, light and dark: equal to the frame (frame top 648, bottom 743). The frame's grey row is the hover on From My files. | fixed |
| M3 Attach sheet | Four 60 px rows on a 64 px pitch; header and every row within 1 px of the sheet's top edge (rows end 128, 192, 256 px below it vs 127, 191, 255). From a stage reads "@sales_stage, @finance_stage". The sheet is 54 px shorter: the one-line note (16 px, recorded decision), the 34 px home indicator a browser does not draw, and 4 px of the frame's fixed 410 px height. | fixed |

Measured in the browser at 1440×900 and 390×844 with a throwaway test (deleted), composites
`F4-comp-{light,dark}.png` and `M3-comp-{light,dark}.png`.

The picker ("Attach from a stage") has no frame; it is the F4b dialog with a Stage select, folders
and the same 44 px checkbox rows. A file of another type or over the limit is listed with the reason
and cannot be ticked.

