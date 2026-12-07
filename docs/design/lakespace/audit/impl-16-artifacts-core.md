# impl-16 · LakeStudio Artifacts and My files (core)

Group 16, core share: the Artifacts page, the artifact shell (panel beside the
chat and full page), version history, review, sharing, and My files. The
editor bodies (Sheet, Doc, Slides, Canvas, Whiteboard, Chart under
`artifacts/editors/`) belong to `16-studio-artifact-editors`; this report
judges only the shell around them.

Images: `.lakespace-audit/shots/16-studio-artifacts-core/r2/<frame>-compare-<light|dark>.png`
(design | built, 1440×900 or 390×844). Built-only shots sit next to them as
`<frame>-<light|dark>.png`. Harness: `frontend/.shot-16-artifacts.mjs`, deleted at the end of this round.

**Summary (26 frames in PAGES.md group 16 + F1–F4c and L10, 37 rows; AR3–AR7
count as 6):** match 5 · fixed 7 · partial 18 · not built 2 · n/a 2 · other group 3.

The main open item is the chat side of the artifact panel. It is **not built**
and every AR2–AR9e / AR10b frame stays `partial` until it is (see "Open item:
chat wiring"). Branch delivery depends on it (coordinator decision, below).

## Frames

| Frame | Route / state | Status | Measured (built vs design) and what was done | Images |
| --- | --- | --- | --- | --- |
| Row · Artifacts and files | board caption | n/a | — | — |
| AR0 spec | — | n/a | spec board | — |
| AR1 Artifacts gallery | `?view=artifacts` | match | Cards 266×226, gap 14, thumb 132, tabs and toolbar at design positions; only counts and titles differ (mock). | `r2/AR1-compare-light.png`, `r2/AR1-compare-dark.png` |
| AR2 Sheet, Astro filling a column | panel, pending changes | partial | Panel 880 wide, header 48, version chip and presence match. **Built:** the 44 px pending-changes bar (`reviewBar`: Astro avatar 18, "N pending changes by Astro", note, ‹ 1 of N ›, Reject all, Accept all). Missing: Astro editing bar and cursors (no live run feeds `activity`), chat column card and composer chip (open item). Grid body: editors group. | `r2/AR2-compare-light.png`, `-dark` |
| AR3–AR7 editor frames | panel | partial (shell) | Shell chrome is the AR2 shell; same chat-side gap. Bodies: editors group. | — |
| AR8 Review Astro's changes | More › Review changes | fixed (shell) / partial (chat) | Drawer 340, head 40, tabs 32, cards p12 r10, footer 48 match. **Fixed:** "Changes N" counts every change of the run (was pending only: 1 vs 3); version chip "vN · 3 changes by Astro" counts the run, not the pending rest. | `r2/AR8-compare-light.png`, `-dark` |
| AR8b Version history | version chip › a version | fixed | Warning bar, Back to latest, Restore vN, filter, rows match. **Fixed:** names in history are "Sara M." (first name + initial), were full names. Times differ only by mock date. | `r2/AR8b-compare-light.png`, `-dark` |
| AR9 / AR9b / AR9c region | marked area, popover, right-click | partial | Popover and context menu are built in `region.tsx` (shell). Marking is driven by each editor; not re-measured this round because the sheet editor's marquee is in progress in the editors group. | design only |
| AR9d / AR9e | slides mention, whiteboard area | partial | Need the editors' anchors and the live run (open item). | — |
| AR10 Artifact page, full width | `?view=artifacts&artifact=…` | match | Header 58, tile 32, title Title/Section, meta "Sheet · Rp million · Owner Dwicky F. · Astro edited …" (**fixed**: owner short name), Edit with AI, Share, More. | `r2/AR10-compare-light.png`, `-dark` |
| AR10b Edit with AI | `?view=chat&artifact=…&mention=true` | fixed (route) / partial | **Fixed a real bug:** the chat's "restore newest thread" effect replaced the URL and dropped the artifact, so Edit with AI opened an old chat with no panel. It now opens a new chat with the 820 px panel; a thread created by the first message keeps the artifact open. Missing: the "What should change in this sheet?" start and the @ mention chip in the composer (open item). | `r2/AR10b-compare-light.png`, `-dark` |
| AR10c Share | Share | partial | Dialog 540, rows, General access, Copy link, Done match. Person grants show the principal ("rani") because the sharing contract stores only principals; the design shows a display name and role. Needs the grant index (migration 1). | `r2/AR10c-compare-light.png`, `-dark` |
| AR10d View only | viewer | fixed | Info bar 42, "View only · Ask Rani for edit access", Request edit access, disabled Edit with AI. **Fixed:** a viewer of an artifact with a finished Astro run saw the green "Astro finished" bar instead of the view-only bar; the view-only bar now wins on the page. | `r2/AR10d-compare-light.png`, `-dark` |
| L10 Artifact panel open (chat group frame) | panel | partial | Design L10 is 660 wide; the artifact frames AR2–AR9 use 880 and RULES picks 880 — kept 880. Chat card missing (open item). | — |
| F1 My files | `?view=files` | fixed | Table edges 261/1410, row 40, columns 150/84/330/110/44 match. **Fixed:** row menu was 6 px left of the design (centre 1388 vs 1394.5): cell now `justify-end pe-1`. No quota bar: no per-person quota exists (migration 5). | `r2/F1-compare-light.png`, `-dark` |
| F1b My files, empty | no files | match | Dashed panel, Upload / Start a chat. | `r2/F1b-compare-light.png`, `-dark` |
| F2 File preview | click a file | match | Drawer 560, header 56, preview grid, Details, Used in, footer 52. Stage row absent (no `@chat_uploads` stage, migration 5). | `r2/F2-compare-light.png`, `-dark` |
| F3 File menu | row ⋯ | partial | Menu 210 at the design position. "Copy stage path" absent: no personal stage exists (migration 5). | `r2/F3-compare-light.png`, `-dark` |
| F3b Delete files | 2 selected › Delete | match | Dialog 480×188 at y 250 (measured), selection bar, rows selected. | `r2/F3b-compare-light.png`, `-dark` |
| F4 / F4b / F4c Attach from My files | composer | other group | Built in `composer-menus.tsx` / `composer-parts.tsx` by the chat group; not measured here. | — |
| M17 Phone · Gallery | 390, `?view=artifacts` | fixed | **Built:** phone app bar (title 16/22, "N artifacts", search 44), 40 px segmented All/Sheets/Slides/Docs, cards r14 with 84 px line preview and a 28 tile row, menu on a 44 tap. Sheet accent is lake (desktop AR1 tone) where M17 draws green. | `r2/M17-compare-light.png`, `-dark` |
| M18 Phone · Sheet viewer | 390, artifact page | fixed (shell) | **Built:** phone app bar (back, title, "role · Astro edited …", Share, More on 44 taps), Edit with AI pinned at the bottom (44), pending bar trimmed to fit 390. The editor gets `layout="phone"`; the sticky-column viewer is the editors group's. | `r2/M18-compare-light.png`, `-dark` |
| M19 Phone · Mark an area | touch and hold | not built | Needs the sheet editor's touch handles. | — |
| M20 Phone · Ask Astro sheet | — | not built | Needs M19 and the chat wiring. | — |
| M21 Phone · Share sheet | 390, Share | partial | Dialog is now a bottom sheet (r20 top, full width). Rows, field and buttons keep desktop sizes (32 rows, 26 field, stacked footer) where the design uses 44 touch rows and a two-button footer. | `r2/M21-compare-light.png`, `-dark` |
| M22 Phone · My files | 390, `?view=files` | fixed | **Built:** app bar (My files, "24.2 MB used", search, upload on 44 taps), 36 px ink/muted chips scrolling sideways, 60 px rows (32 tile, 14/20 name, 12/16 "CSV · 4.8 MB · 3 chats", 44 menu). Content top 12, gap 8. | `r2/M22-compare-light.png`, `-dark` |
| M23 Phone · File page | 390, tap a file | fixed | **Built:** full-screen page, app bar (back, 16/22 title, type · size, download, menu), 40 px preview rows without row numbers, 40 px detail rows, 56 px "Used in" touch rows, Attach / Ask 44 buttons. Stage row absent (migration 5). | `r2/M23-compare-light.png`, `-dark` |

Phone frames still show the Studio top bar and no bottom tab bar: those are
the Studio shell's (`features/studio/index.tsx`, `components/layout/bottom-tab-bar.tsx`),
not this group's. Recorded under shared findings.

## Open item: chat wiring (coordinator decision 2026-12-04, queued as its own task)

Astro cannot read or change Studio artifacts today. `StudioArtifactService.record_run`
and `POST /studio/artifacts/{id}/runs` exist, but nothing in
`backend/app/modules/assistant/` calls them, the transcript never renders
`ArtifactChatCard`, and the composer has no artifact context. The coordinator
decided: do not build it in this round (the Studio chat worker owns those
files), keep the design copy "Mentioned in this chat. Astro can read and
suggest edits here.", and ship the branch only after this lands.

Design for the follow-up task:

1. **Assistant tools** (`backend/app/modules/assistant/tools/studio_artifact.py`,
   registered through `registry.py` and gated by `tool_gate.py`; all run as the
   caller, never a service identity):
   - `studio_artifact_read(artifact_id, revision?)` → `{artifact_id, kind, title, revision, access, content, pending_changes}`;
     governed rows behind `DataBinding`s are read with the caller's active role.
   - `studio_artifact_create(kind, title, subtitle?, content, thread_id)` → `ArtifactDetail`
     via `StudioArtifactService.create` (idempotency key = run id + step).
   - `studio_artifact_propose(artifact_id, base_revision, summary, changes[], region?)`
     → `record_run` with `ProposedChange` items (`location`, `runs`, `reason`,
     `operations`, `anchor`). A `region` refuses operations outside the anchor.
     Conflict returns `REVISION_CONFLICT` for the loop to re-read, never a replay.
2. **Events** (`events_v2.py`): `artifact` `{artifact_id, kind, title, revision,
   pending_changes, action: "created" | "proposed", run_id}` and
   `artifact_activity` `{artifact_id, state, detail, step, steps, region}`
   (the shell's `AstroActivity`). Persist the `artifact` event with the turn so
   history redraws the card.
3. **Transcript card**: `studio-chat` renders `artifact` events with
   `ArtifactChatCard` (`artifacts/artifact-card.tsx`, already built: 48 px,
   28 tile, lake border when open, Open → panel).
4. **Panel activity**: `ArtifactSplit` passes the live `artifact_activity` and
   Stop (cancel the run) to `ArtifactShell` (`activity`, `onStopAstro`).
5. **Composer chip**: `ArtifactSplit` already receives the editor selection
   (`onSelection`); publish `{artifact_id, revision, region}` to the composer
   (`studio-composer.tsx`): placeholder "Reply to Astro, or select something in
   the artifact", the `text-cursor` chip (AR2: "G2:G13", AR8: "Refunds memo"),
   and send it as message context to the tool. AR10b adds the @ mention chip
   and the "What should change in this …?" start.
6. **Checks**: assistant unit tests, tool-gate tests, a live-AI trajectory in
   `tests/eval/` (create, propose, review), and the AR2/AR8/AR10b frames re-shot.

Files it touches: `modules/assistant/{tools/studio_artifact.py,registry.py,tool_gate.py,events_v2.py}`,
`modules/viz/studio_documents.py` (read projection for tools), `features/studio/{studio-chat.tsx,studio-composer.tsx}`,
`features/studio/artifacts/{artifact-views.tsx,artifact-shell.tsx}`, docs `05-artifacts.md`.

## Backend and contract changes

None this round. `editor-contract.ts` and `editor-registry.ts` are unchanged.

## Migrations needed (recorded, not written)

As in `docs/architecture/production-refactor/STUDIO_ARTIFACTS.md`:

1. `nova_meta.studio_artifact_grants` (grant index with RLS) — artifacts shared
   with you listed under Everyone; display names and roles for grantees (AR10c).
2. `nova_meta.studio_artifact_access_requests` — owner notification.
3. Optional envelope cutover from workspace files to a PG row.
4. Live presence: extend the Redis presence owner (`viz/presence.py`) to artifact ids
   (header avatars, AR2 "SM" etc.).
5. My files quota and a personal `@chat_uploads` stage — quota bar (F1), Stage
   row (F2, M23) and "Copy stage path" (F3).

## Decisions relied on

- Coordinator 2026-12-04: chat wiring is a separate follow-up task; keep the
  design copy in the "Mentioned in this chat" bar; branch ships after it.
- Dashboards/artifacts follow roles; sharing never widens data access (RULES §10b).
- RULES picks the 880 px panel (AR frames) over L10's 660.

## Shared component findings

- No phone type utilities in `styles/theme.css`: phone text uses Tailwind
  `text-sm`/`text-xs`/`text-base` (14/20, 12/16, 16/22 from `mkit.mjs` MTY).
- Studio phone shell: the desktop top bar shows on phone and there is no bottom
  tab bar in Studio (M17–M23 draw status bar, app bar and tabs only).
- `components/ui/button.tsx` `icon-sm` draws a 13 px icon; the row menu in
  F1/AR1 measures 14 px dots spacing in the design.

## Files changed this round

- `frontend/src/features/studio/artifacts/artifact-shell.tsx` — pending bar, phone app bar and footer, owner short name, run change count, view-only bar precedence.
- `frontend/src/features/studio/artifacts/review-drawer.tsx` — Changes count, short names.
- `frontend/src/features/studio/artifacts/kit.tsx` — `shortName`.
- `frontend/src/features/studio/artifacts/artifacts-home.tsx` (+ test) — phone gallery, shared row menu.
- `frontend/src/features/studio/artifacts/artifact-views.tsx`, `artifact-card.tsx` — back to gallery, typed `/studio` navigation (tsc).
- `frontend/src/features/studio/artifacts/share-dialog.tsx` — bottom sheet on phone.
- `frontend/src/features/studio/files/my-files.tsx` (+ test) — tsc fixes (`/studio` navigate typing, `AlertDialogCancel` size), row menu offset, phone list, phone file page.
- `frontend/src/features/studio/index.tsx` (shared, two local edits) — keep `artifact` in the URL when a thread is created; skip "restore newest thread" for Edit with AI.
- Docs: `studio/05-artifacts.md` (pending bar, phone Edit with AI), `studio/10-my-files.md` (phone list).

## Checks

- `pnpm exec eslint` on the changed files: 0 errors, 13 react-refresh warnings (pre-existing pattern).
- `pnpm exec vitest run --maxWorkers=2 artifacts-home.test.tsx my-files.test.tsx docs/content.test.ts`:
  first run 2 failures in `artifacts-home.test.tsx` (the browser test viewport is
  phone width, so the new phone layout rendered); fixed by pinning 1440×900 in
  `beforeEach` and adding phone tests for both pages. A phone test also failed
  twice on its own locator (fixed). Final: artifacts-home 3/3, my-files 6/6, docs content passed.
- `pnpm exec tsc -b --noEmit`: the two My files errors from the brief and two
  new ones of the same kind in `artifact-card.tsx` are fixed. Remaining errors in
  this folder are in `artifacts/editors/doc/doc-editor.tsx`, `editors/doc/model.ts`
  and `editors/slides/slides-editor.tsx` (editors group), plus other groups' files.
- Visual judge (LLM, light, dark, phone): see the composites listed above.

## Chat wiring done by group 14/15 (2026-12-04)

The open item above is built; details in `impl-14-15-studio-chat.md` › "Artifact chat wiring".

| Frame | Now | Notes |
| --- | --- | --- |
| L10 | fixed (chat column) | Transcript card from the `studio_artifact` event; panel width kept 880. Shots `14-15-studio-chat-news/r2/L10-*`. |
| AR2 | fixed (chat side) | "Astro is editing · Writing changes to the sheet" with Stop while artifact tools run (`r2/AR-editing-built-light.png`); cursors still not fed. |
| AR10b | fixed | Artifact chip, area chip with X, "What should change in this range?" (`r2/AR10b-built-light.png`). |
| AR9d / AR9e | partial | Anchors come from the editors; chat side sends them unchanged. |

Open for this group: `StudioArtifactService.create` is not idempotent by key.


## Round 12 · Group 16 (2026-12-06)

Shots: `.lakespace-audit/shots/16-studio-artifacts-core/r12/<frame>-<light|dark>-comp.png`
(frame | built), `-heat.png` and `<frame>-built-<theme>.png`. Harness
`frontend/.shot-14-chat.mjs` with `G16=1` (eight artifacts, a sheet detail
with sharing) or `G16=view` (the same sheet shared to view); copies under
`.lakespace-audit/shots/14-15-studio-chat-news/r12/harness/`. Diff % is
pixels differing by more than the threshold, light / dark.

| Frame | Status | Light / dark | What was done, what is left |
| --- | --- | --- | --- |
| M17 | fixed | 3.75 / 4.08 | **Fixed:** the bar is a pushed-page bar with a back arrow that reopens **More** (`openPhoneMore`). Sheet bar and tile green, doc lake, as the frame. Left: fixture data. |
| M18 | fixed | 6.53 / 6.59 | **Built:** the phone uses the table view, not the desktop grid (was 18.4 %): "Sheet · v13 · tab" row, bordered card, sticky first column, swipe hint naming the hidden columns. The tab bar hides on an open artifact. Left: presence avatars on the meta row, the role in the subtitle is the fixture's. |
| M19 | partial | 10.22 / 10.10 | **Built:** touch and hold (450 ms) marks a row, dragging extends it, the grid stops scrolling while marking; dashed outline, 16 px handles, "A4:E7 · 4 stores" chip (noun from the first header), dark toolbar with **Ask Astro** and **Copy** (copies the rows as tab-separated text). Left: no **Comment** (the sheet has no new-comment flow); the area spans every column (the frame marks the visible A–C). |
| M20 | fixed | 8.27 / 8.56 | **Built:** `PhoneRegionSheet`: area chip with X, four 36 px quick actions, 16 px prompt box with @ and a 40 px round Send, the review promise. Sending goes through the shell's existing ask path. |
| M21 | partial | 10.80 / 11.48 | **Fixed** (was 20 %): grabber, 18 px title without tile or description, 48 px field and Invite, 58 px rows with hairlines, 36 px pill pickers, two-button 44 px footer, sheet 626 tall; the grid no longer widens past the screen. Left: people show the principal (`sara`) and "Opens with their own role" where the frame shows the name and role (grant records carry no display name or role). |
| M22 | fixed | 5.17 / 5.66 | **Fixed:** row text was 12/11 px (`text-sm`/`text-xs` map to 12/11 in this theme); now 14/20 and 12/16. "Other 0" chip kept: it is a filter. |
| AR1 | partial | 1.97 / 2.30 | "Astro is editing" badge missing: the list response has no run state. |
| AR10 | match | 3.94 / 4.05 | Re-shot after the phone changes: desktop unchanged. |
| AR10c | partial | 6.74 / 4.59 | Desktop unchanged; same grantee-name gap as M21; fixture has no access request. |
| AR10d | fixed | 3.99 / 4.10 | Re-shot with `G16=view`. |

Other rows keep their earlier measurements (sections above and
`impl-16-artifact-editors.md`); PAGES.md now carries them instead of "not built".

Checks (2026-12-06, no coverage, one suite at a time): `vitest run
src/features/studio src/components/layout` 65 files, 519 tests passed before the
new tests; then `src/features/studio/artifacts`, `studio-phone-shell.test.tsx`
and `src/features/docs` 9 files, 34 tests passed (new: `sheet-table-view.test.tsx`
3, `region.test.tsx` 1, `studio-phone-shell.test.tsx` +1). The first M19 test
failed once (the lift read a stale range; fixed with a ref). `tsc` clean, eslint 0 errors.
Docs: `studio/05-artifacts.md` › "On a tablet or phone".

## Round 13 · Group 16 partials (2026-12-06)

Same harness and shot folder as round 12; AR9c's selection eval is in
`.lakespace-audit/shots/16-studio-artifacts-core/r12/ar9c.txt`, M19's in `hold.txt`.

| Frame | Status | Light / dark | What was done, what is left |
| --- | --- | --- | --- |
| M19 | fixed | 9.15 / 9.03 | The marked range covers the visible columns only (A4:C7 at 390), the outline and handles end at the card edge, the cells take the lake tint. **Comment** added to the toolbar: it opens "Comment on A4:C7" and saves a note on the range as a change. Left: fixture rows. |
| AR9c | fixed | 7.19 / 9.06 | Was a bug: the sheet registered no `contextMenu`, so the menu held only "Ask Astro about this…". Now `editors/sheet/context-menu.ts` gives the frame's items (Cut, Copy, Paste · Insert N rows above, Insert N columns left, Clear contents, Delete rows a–b · Add comment, Format cells…, Chart this range) with its icons and shortcuts. The open editor binds the actions: clipboard as tab-separated text, `shiftTab` moves cells, formulas (`#REF!` for deleted cells), bands, rules and comments; inserting or deleting inside a governed block is refused (item disabled); view access leaves Copy and Chart. Add comment opens a composer at the range. Left: the chat column and fixture data; the first-item ring shows only because the harness's synthetic events count as keyboard input. |
| AR9d | partial | not measured | The page harness serves only the sheet artifact; the slides fixture and the open mention menu are not drawn (see `impl-16-artifact-editors.md`). |
| M21, AR10c | partial, blocked | as round 12 | Grant records store principals only and there is no people directory (`backend/app/modules/viz/studio_documents.py`), so names and roles cannot be shown. |
| AR1 | partial, blocked | as round 12 | "Astro is editing" needs a run state on the artifact list; the server has none. |
| AR3, AR4, AR5 | partial, blocked | as before | The chart contract lacks the design's options (axis off, per-measure legend label, lake highlight): Dataviz engine owner. |

Checks: `vitest run src/features/studio/artifacts` 7 files, 25 tests passed
(new `context-menu.test.ts` 6: shifts, `#REF!`, governed refusal, clipboard
text, the AR9c item list and the reader's items; `sheet-table-view.test.tsx`
+1 for the M19 comment). One new test failed first on a wrong expectation of
mine (C6/D6), fixed in the test. `tsc` clean, eslint 0 errors.
Docs: `studio/05-artifacts.md` (right-click cell commands, phone **Comment**).

## Round 14 · Owner decisions (2026-12-06)

- **M21, AR10c: accepted deviation.** Showing grantee names would need a directory of other users' names for ordinary users. None exists: the share dialog's Add people field is free text, the user list and role members need an administrator, and workspace member names cover only one workspace's members. So grants show the principal and the role column shows the grant's access level. Grantee names are a W5 follow-up through the Nova user store. Nothing was built.
- **AR1: accepted deviation.** An artifact's run record is written only when a run finishes (`run_id`, revision, summary, finished time). The list has no live "Astro is editing" state to return, so the card shows none.
