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
| M1 Phone · Welcome | 390, New chat | partial | Not re-shot this round (the harness cannot reach New chat inside the phone drawer). The composer changes below apply. | — |
| M2 Phone · Answer | 390, thread | partial | Transcript differences as L5. | — |
| M3 Phone · Attach sheet | 390, Attach | partial | Attach opens the desktop menu, not a bottom sheet. | — |
| M4 Phone · @ mention sheet | 390, type `@` | partial | The `@` menu works on a phone but is a popover, not a sheet. | — |
| M5 Phone · Chats | 390, drawer | partial | Unchanged this round. | — |
| M6 Tablet · Chat beside an artifact | 820 | partial | Unchanged this round. | — |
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
- **"From a stage" left out of Attach:** chat attachments are read per message; stage files reach an
  agent through `@stage` in its queries. Needs an owner call if the frame's item must exist.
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
