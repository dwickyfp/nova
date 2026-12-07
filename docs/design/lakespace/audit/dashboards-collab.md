# LakeSpace audit: Dashboards, collaboration area

Summary (frames D6, D7, D8, D9, D10, D10b, D11): partial 7 · full match 0.
D9, D10b and D11 are close to the frames. D6, D7, D8 and D10 keep gaps that
need recorded decisions or a backend owner. These are listed per row.

Method: a Playwright harness (a copy of the Studio dashboard harness, since
deleted) ran against the existing Vite server at 127.0.0.1:5174. It mocked
every `/api/**` call with contract-valid data. Snapshots were checked with the
generated zod schema in the page, which caught an invalid mock: a calculation id
that was not a UUID, and a radius of 10. No live model was called. The Astro
stream was not mocked into a run, so D7 is compared with the built D8 state.
Measurements come from `getBoundingClientRect` at 1440×900. Images are in
`.lakespace-audit/shots/collab/` (`design/<F>-{light,dark}.png`,
`<F>-built-{light,dark}.png`, `<F>-compare-{light,dark}.png`).

| Frame | Section | Route/state | Status | Measured (built vs design) | Built | Remains | Images |
| --- | --- | --- | --- | --- | --- | --- | --- |
| D6 | Astro prompting | `/studio?tab=dataviz`, Astro pane, empty thread | partial | Pane 388 wide, matching. Greeting `type-title-page`. Suggestion rows 34 high with a bottom divider, 14 px icon and 13 px arrow, matching. Greeting was vertically centred (h1 at y290); it is now top-aligned (about y144 in the pane, design y≈127 under a 53 header) | `studio/dataviz/dataviz-greeting.tsx`: "Good <daypart>, <first name>", "How can I help with <dashboard>?", "Ask Astro" with 4 starters, "Recent chats" (latest 3 Astro threads, relative time). The workspace reads the open dashboard title from the query cache and lists Astro threads through `agentsApi.listThreads` | Context chips above the composer. "Default model" selector. "Need approval" selector, which conflicts with the recorded decision that agents do not ask before acting. Composer footnote. The built shot predates the padding fix; the D8 shot shows the new top alignment | `D6-compare-light.png`, `D6-compare-dark.png` |
| D7 | Thinking and drafting | Astro run in progress | partial | No built state of its own: the transcript and tool cards are Studio chat components | Neva pointer and "Changed by Astro" marks unchanged | "Working" trace card and the approval card. The approval card conflicts with the same decision. Transcript components belong to Studio chat, outside this area | `D7-compare-light.png`, `D7-compare-dark.png` (against built D8) |
| D8 | Applied for review | Dashboard after an Astro change | partial | Highlight ring and "Changed by Astro" pointer present; pointer chip style differs from the frame | No change; Astro saves each change as a revision, which Undo reverses | Per-widget "Proposed by Astro" Accept/Undo tags and the "Changes on this page" card need a proposed-change state. Today Astro saves directly, so this needs a product decision and a backend owner | `D8-compare-light.png`, `D8-compare-dark.png` |
| D9 | Visual `…` menu | Chart card hover, view and edit | partial | Menu 240 wide, items 28 high, matching. One trigger in the 26 px hover bar | One `…` menu in both modes. Items: Ask Astro about this, Explain the change, Drill down, Drill through submenu ("Drill through to"), Show as table / Show as chart (same governed query as a table), Export data submenu (PNG, CSV, Excel). Edit mode adds Edit chart, Duplicate, Bring to front, Link to a dashboard…, Remove. The separate download button is gone. The trigger keeps the chart's name for screen readers when a KPI hides its title row | Drill down and Drill through appear only once the chart has a selected value. The tooltip page is D18 (build area). "Edit interactions" is folded into "Link to a dashboard…" | `D9-compare-light.png`, `D9-compare-dark.png` |
| D10 | Publish changes dialog | Editor → Publish | partial | Dialog 560 wide at top 90 (design 560), height 386 | `dashboard/publish-dialog.tsx` + `publish-changes.ts`: change list computed from the published and draft definitions (pages, elements, canvas, filters, actions, calculations, parameters, bookmarks, datasets; up to 8 rows, then "and N more"). This list is saved as the release notes. Sharing card shows the avatar stack, "Shared with N roles", who can edit the draft and "Manage sharing". "Publish version N" | "Notify people" switch needs a notification owner and backend. "Preview as role" needs a governed preview path; Nova does not impersonate. A chart name falls back to a generic label when the chart is not in the cache | `D10-compare-light.png`, `D10-compare-dark.png` |
| D10b | Version history drawer | Editor → Version history | partial | Drawer 420 wide, footer 52, matching | `dashboard/version-history.tsx`: All / Published filter, selectable rows with "Published. <notes>" or "Not published yet", author · relative time, "Restore this version" for a published, non-current version | "By Astro" filter needs an author-kind marker (migration below). Restoring an unpublished revision needs a restore-by-revision command; only published versions restore | `D10b-compare-light.png`, `D10b-compare-dark.png` |
| D11 | Share | Editor → Share | partial | Dialog 580 wide at top 72; add row 34; general access 52; footer 52, matching | `dashboard/share-dialog.tsx` restyled to the frame with role rows. Changes: role chips in the add field, access menu (Can view, Can edit, Can edit and publish, Can manage, Can export data, Remove access), "Who has access" avatar stack, "(you)" row, "Adding" badge, "Restricted" general access, "Copy link" (opens `/studio?tab=dataviz&dashboard=<id>&space=<ws>`; the route now reads these parameters) | **Conflict recorded:** the frame shares with people. The owner decision (DASHBOARD_RBAC, "Nova role <ROLE>") is roles only, so person rows are not built; grants made to a person before that decision are labelled as such. Role member counts and row-filter/mask notes need Ranger role data. The owner row reads "Manages access" because the editor does not know the owner | `D11-compare-light.png`, `D11-compare-dark.png` |

## Contract and backend changes

- `backend/app/modules/viz/contracts/http.py`: `RevisionSummary` gains
  `publication_id`, `published_at` and `release_notes` (all optional, with
  defaults, so existing callers still work). Generated `schema.ts`, `schema.json`
  and `types.ts` were regenerated with `backend/scripts/generate_viz_contracts.py`;
  the drift check passes.
- `backend/app/modules/viz/documents.py`: `history()` joins the newest
  `viz_publications` row per revision (LEFT JOIN LATERAL). Editors can already
  read publications under the existing RLS rule. No schema change.
- `backend/tests/integration/test_metadata_viz.py`: asserts the history
  publication fields after publish. This test needs real PG17 and **was not run**.

## Migrations needed (not written)

1. "By Astro" in version history: an author kind or agent id on `viz_revisions`
   (or `viz_operations`), written by the assistant tool path.
2. "Notify people" on publish: a notification owner and its outbox table. No
   owner exists today.
3. A proposed-change state for D8 Accept/Undo, if the product decides Astro
   should propose instead of save.

## Shared components

None edited. `components/ui`, `components/layout`, `styles` and `lib` are
unchanged. Shared files edited locally: `dashboard/editor.tsx` (publish,
history, menu wiring), `dashboard/canvas.tsx` (visual menu),
`studio/studio-chat.tsx` (greeting props and top alignment), `routes/studio.tsx`
(`dashboard` and `space` search params), `native-dataviz.tsx` (reads them).

## Docs

`dataviz/08-native-dashboards.md` covers publish, roles-only Share, access
options, Copy link, version history and the chart menu.
`dataviz/05-dataviz-assistant.md` covers the greeting, Ask Astro and Recent
chats.

## Checks

- `pnpm exec tsc -b --noEmit`: no errors in this area's files. Remaining errors
  are in other areas' in-progress files (chart-inspector/pivot `between`, Studio
  artifacts sheet, notebook-editor imports).
- eslint on changed files: 0 errors. Two fast-refresh warnings were fixed by
  un-exporting helpers.
- vitest `--maxWorkers=2`: `publish-changes` 4/4, `qa-share-dialog` pass,
  `studio/dataviz` 17/17. The panel test first failed with "No QueryClient"; it
  is now wrapped in a provider. `editor` / `qa-editor` / `qa-editor-a11y`: the
  first run had 14 failures. The download and "Widget actions" failures came
  from the new menu combined with another area's KPI title change; both were
  fixed by giving the menu the chart's name and opening Export data from the
  menu. Final run: 45 passed, 9 failed. The workbook-export test passes on
  its own (1/1) and fails only under load. The other 8 failures are in other
  areas' in-progress work, not this area's code: the Filters dialog is now a
  dock; KPI values are compacted ("15.3K"); unselected marks use 0.25 opacity
  where the test expects 0.3; inspector focus at 768 px (A11Y-007); 135 of 150
  items drawn (GRID-019); a memory ceiling (PERF-003).
- Backend: changed-file ruff clean; contract drift check reports "Native Viz
  contracts match"; pytest `test_native_viz_contracts`, router and service: 157
  passed. mypy: 12 errors, all in other areas' files (`viz/favorites.py`,
  `agents/capability_center.py`), none in this area's files. Real PG17
  integration was not run.
- Failed attempts kept: the first canvas edit did not apply because another
  area had changed `ChartBody` (re-read and re-applied). The app crashed several
  times during other areas' edits (retried). The harness dashboard showed as
  unavailable until the mock was fixed to match the contract.

## Round 14 · Owner decisions (2026-12-06)

| Frame | Decision | Result |
| --- | --- | --- |
| D6, D7 | The no-approval decision stands. Astro applies dashboard changes without an approval card. | Accepted deviation |
| D8 | No proposed-change state. | Accepted deviation. Follow-up: a reviewable Astro change (a draft Astro proposes that the person accepts or rejects) |
| D10 | "Notify people with access" and "Preview as role" are drawn disabled with a reason. LakeStudio has no email channel, and previewing as a role waits for W5 policy impersonation. | Fixed · 29.97 / 40.47. The difference is the dashboard behind the dialog (D7). `shots/17-studio-dashboards/r12/D10-{light,dark}-comp.png` |
| D10b | Migration `viz_revision_author_kind` (local number 0104, renumbered at rebase) adds `viz_revisions.author_kind` (`person` or `astro`, default `person`). Only the server marks a revision `astro`, when Astro's dashboard tool applies it; the HTTP apply route refuses any other origin (422). History returns `author_kind`, and the drawer has a "By Astro" filter whose rows read "Drafted by Astro, saved by …". | Fixed · 71.87 / 42.36. The drawer matches; the editor behind it differs. `shots/17-studio-dashboards/r12/D10b-{light,dark}-comp.png` |
| D11 | The roles-only sharing decision stands. | Accepted deviation |

Checks: `tests/integration/test_metadata_viz.py` on disposable PG17 (90 passed, including the new author-kind test with the app-login UPDATE refusal), `test_metadata_migrator.py` on PG17 (17 passed), unit author-kind and assistant-tool tests (100 passed), `publish-history.test.tsx` (2 passed), docs tests (15 passed).

## Round 12 recheck (2026-12-06): D10 and D10b

The earlier "fixed" numbers measured the whole 1440 × 900 screen, so the editor
behind each overlay dominated them. Both frames are now **partial**; see the
diff explanation in [AUDIT](AUDIT.md).

| Frame | Before | Now (whole / overlay box) | Changed | Left |
| --- | --- | --- | --- | --- |
| D10 | 29.97 / 40.47 | 26.17 / 17.58; dialog 14.04 / 20.36 | Change card border and radius 12 (`publish-dialog.tsx`) | 3 mock changes against 4; "Shared with 2 roles" (D11); Notify caption and disabled Preview as role (decision 7); the D3 editor behind it |
| D10b | 71.87 / 42.36 | 12.12 / 16.54; drawer 4.68 / 4.85 | No scrim (`overlayClassName`), radius 14, Published pill (PUB mock), draft row lists its first unpublished changes, the restore reason is screen-reader text | Rows titled as change events ("Proposed by Astro · accepted") need a per-revision change summary the store does not keep (tied to D8) |

Shots: `.lakespace-audit/shots/17-studio-dashboards/r12/D10-*-comp.png`, `.lakespace-audit/shots/17-studio-dashboards/r12/D10b-*-comp.png`.

## Round 13 (2026-12-06): D10 and D10b measured on the overlay

- **D10** dialog: 5.69 / 5.82 (whole screen 24.39 / 14.58). The geometry matches, with four changes listed under "Changes since version 14". What differs is decided: "Shared with 2 roles" (D11) and Notify / Preview as role (decision 7).
- **D10b** drawer: 5.17 / 6.78 (whole screen 11.98 / 19.23). `version-history.tsx` now titles every saved version by what it changed against the version before it. It reads both definitions once, since saved versions never change, and uses the same change list as Publish, with the canvas names of the items. Each row describes its other changes as "And N more". What differs is decided: Astro rows read "Drafted by Astro, saved by" (D6–D8 removed proposals), and sharing is roles only (D11).
