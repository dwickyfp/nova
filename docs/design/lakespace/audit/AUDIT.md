# LakeSpace precision audit: every frame against the built UI

This audit covers all 398 frames in [screens/INDEX.md](../screens/INDEX.md). It
ran on `feat/lakespace-redesign` (base `9dc2c487`) on 2026-12-01, with the
frontend served by Vite and a mocked `/api/v1`. The backend cannot start until
the owner decides the PG metadata migration from 64 to 66, so no frame was
checked against real data.

Each frame was screenshotted at its own size, in light and dark, and placed
next to the design image. Its geometry was measured from the DOM against the
generator source and SPEC.md, and any difference over 1 px counts. The per-area
reports list every frame with its numbers. The comparison images are in the
untracked `.lakespace-audit/shots/` folder of the worktree. They are working
evidence and are not committed.

## Status definitions

| Status | Meaning |
| --- | --- |
| `match` | The geometry, type and colour match. The only differences are mock content. |
| `fixed` | A difference was found, fixed in this audit and re-measured. |
| `partial` | Built, but differences remain. Each one is listed with its numbers. Many partial frames also received fixes. |
| `not built` | The screen or state does not exist. |
| `n/a` | A reference sheet or caption row with no page. |

## Totals after the audit round

| Area report | Frames | match | fixed | partial | not built | n/a |
| --- | --- | --- | --- | --- | --- | --- |
| [components](components.md) | 49 | 18 | 13 | 2 | 0 | 16 |
| [home-data-screens](home-data-screens.md) | 27 | 0 | 1 | 24 | 2 | 0 |
| [home-data-states](home-data-states.md) | 43 | 0 | 10 | 25 | 8 | 0 |
| [intelligence-screens](intelligence-screens.md) | 17 | 0 | 0 | 14 | 3 | 0 |
| [intelligence-states](intelligence-states.md) | 36 | 0 | 0 | 22 | 14 | 0 |
| [access-ops-admin](access-ops-admin.md) | 32 | 2 | 1 | 28 | 1 | 0 |
| [ops-admin-shell-states](ops-admin-shell-states.md) | 31 | 1 | 5 | 17 | 7 | 1 |
| [workspace-astro](workspace-astro.md) | 22 | 2 | 3 | 10 | 6 | 1 |
| [studio-chat-news](studio-chat-news.md) | 38 | 0 | 0 | 20 | 17 | 1 |
| [studio-artifacts-dash](studio-artifacts-dash.md) | 45 | 0 | 0 | 20 | 24 | 1 |
| [responsive-lakespace](responsive-lakespace.md) | 28 | 0 | 0 | 19 | 2 | 7 |
| [responsive-lakestudio](responsive-lakestudio.md) | 30 | 0 | 0 | 13 | 12 | 5 |
| **All** | **398** | **23** | **33** | **214** | **96** | **32** |

## What the numbers mean

- **Mostly matching.** The shell and the shared components match SPEC
  closely:
  - sidebar, top bar, breadcrumb and content surface;
  - buttons, fields, tabs, menus, table rows and list rows.
  On most pages the frame geometry matches as well: header, toolbar, row
  heights and column positions.
- **Partial frames.** Most partial frames are partial because of content or
  features, not spacing:
  - data that no API returns, such as display names, grant dates, usage
    statistics and Home pinned and activity;
  - controls drawn in the frame that the page does not have;
  - older designs of individual panels.
- **Not built.** These frames are whole features:
  - LakeStudio Artifacts (AR1–AR10d) and My files;
  - the ontology graph;
  - split editors;
  - notification bell;
  - Customize and Pin on Home;
  - Tasks wizard;
  - the phone-specific pages;
  - several dashboard capabilities.
  The per-area reports name each one.

## Fixed during the audit (shared)

- **Dialogs.** Dialogs are now anchored 120 px from the top from the `sm`
  breakpoint up, as the design's `dialog()` helper places them. A tall dialog
  scrolls inside the viewport. Self-positioned dialogs (command menu, docs
  search, full-screen version history) keep `placement="center"`.
- **Component kit.** Brought to SPEC:
  - toast, callout, tooltip, skeleton, tag and segment track;
  - the secondary button icon colour;
  - data-table header, filter chips, toolbar and pagination.
- **Responsive layout.** Four layout states: Compact under 640 with a bottom
  tab bar, Medium 640–1023 with a 76 px labelled rail, Expanded 1024–1279 with
  the 44 px rail, and Wide. On Medium, a dashboard reflows into four columns
  instead of scaling down.

## Open shared findings

- **Alert dialog.** It is still centred vertically. The design has no single
  anchor for confirmations.
- **Select.** `size="sm"` forces 22 px over the caller's height, and
  `ItemText` does not stretch.
- **Button.** `sm` padding and icon rules override what a feature passes in.
- **Feature kits.** These are duplicated across features: icon tile, chip,
  inline stat and trend. The monitoring and intelligence kits differ from
  SPEC in radius and icon size.
- **Metric card.** It is 113 px high against the frame's 108. The frame's own
  children add up to 111 plus a 1 px border, so this needs a design decision.
- **Header gap.** The gap from page header to body is 16 against 18.
- **Duration format.** `formatDuration` prints "48.00s" where the frames use
  "48s" and "1.4 s".
- **Phones.** On phones, menus and dialogs are not bottom sheets, and some
  controls are below 44 px.
- **Design source.** `s3.mjs` draws radius 16 for the surface and the command
  menu, while RULES §6 says 12 and 14. The build follows RULES, and the design
  file should be regenerated.

## Dashboards

The owner asked on 2026-12-01 for every LakeStudio dashboard frame (D1–D18) to
be built exactly, including the capabilities not yet built. That work has its
own reports, `dashboards-*.md` in this folder. They supersede the D rows of
[studio-artifacts-dash](studio-artifacts-dash.md).

## High diff numbers on match and fixed frames (2026-12-06)

**What the number measures.** `diff.py` counts the share of pixels that differ
by more than 24/255 across the whole screenshot (1440 × 900 for desktop
frames). It does not look at the element the frame is about. Behind a dialog or
drawer, the editor and the mock dashboard fill most of the screen, so they
drive the number. To separate the two, `region.py` (round 12 scratch tool)
measures inside and outside a box. A frame stays **partial** while any real
layout, size or content difference remains, whatever its number.

**D10 and D10b were not fixed** at 29.97 / 40.47 and 71.87 / 42.36. Both are
now partial, with the exact remaining differences in PAGES.md.

- D10b had a real scrim the frame does not draw, which caused most of the
  71.87. The drawer now has no scrim, radius 14, the **Published** pill and a
  note on the draft row.
- D10's change card border was wrong and is fixed.

Frames marked match or fixed with more than 10 % in light or dark:

| Frame | Number (light / dark) | Cause | Action |
| --- | --- | --- | --- |
| D10 Publish changes | 29.97 / 40.47 → 26.17 / 17.58; dialog box 14.04 / 20.36 | The scrim and dialog geometry match. Inside the dialog: 3 mock changes against the frame's 4, "Shared with 2 roles" (D11 roles only), and the Notify caption and disabled **Preview as role** (decision 7). Behind it: the frame's D3 editor with the D3 Format pane, against our D14 pane and mock canvas. | Card border fixed. Now **partial**; on 2026-12-06 every remaining difference is a recorded decision, so **n/a** (accepted deviations). |
| D10b Version history | 71.87 / 42.36 → 12.12 / 16.54; drawer box 4.68 / 4.85; editor behind it 15.11 / 21.23 | A real scrim (fixed), plus the editor behind the drawer. Remaining in the drawer: the frame titles rows as change events ("Proposed by Astro · accepted"). A revision stores no per-change summary, so this needs new revision data (tied to the D8 deviation). | Fixed the scrim, radius, Published pill and draft note. Now **partial**; on 2026-12-06 every remaining difference is a recorded decision, so **n/a** (accepted deviations). |
| M10 Phone · list with Favorites | 10.04 / 13.36 → 7.21 / 10.69 | Real: an extra 40 px Astro row pushed the list down 41 px. Dark: the thumbnails stay light (D7). The rest is mock names and colours. | The row is hidden on phones; Astro is the Chat tab there. **Fixed.** |
| M11 Phone · phone layout | 21.99 / 76.96 → 20.73 / 75.14 | Real: the desktop 22 px filter bar instead of the 36 px "Filters (N)" chip row. Dark is D7 (the dashboard stays light). Left: mock content (no banner, draft subtitle, values). | Built `PhoneFilterChips`. **Fixed**; dark is D7. |
| M15 Tablet · two-column reflow | 12.95 / 49.77 → 12.97 / 49.77 | Not a layout difference: the frame's 24 px iPad status bar, the report banner and mock content. The page tabs appear because the mock has 3 pages; **…** holds Ask Astro and the other actions. The funnel shows once the dashboard has filters (FILT=1). Dark is D7. | Recorded. Stays **fixed**. |
| P1b (Group 02) | 9.70 / 10.06 | Real: the tabs sit 7 px higher, the row pitch is 65 against 64, and the strip is missing its fifth tab. Mock items are 5 against 4. | **Fixed** 2026-12-06: tabs at the frame's height, 64 px pitch, Agents as the fifth tab, lake underline; 8.62 / 8.74 % (tab strip crop 6.84 / 6.83 %). See impl-02-03. |
| 06a (Group 04) | 22.07 / 2.70 | The light diff is mostly the frame's second scrim over the inspector (a generator `dim` artifact). Real: the stopped upload row has no red progress bar, and row heights differ. | **Fixed** 2026-12-06: red bar kept at the stopped share, 14 px row gap, list at the frame's height; 21.10 / 2.52 % (dialog crop 3.63 / 3.64 %). See impl-02-03. |

### Round 13 (2026-12-06): overlay crops

Overlay frames are now measured twice: on the whole screen and on the overlay
itself (`crop.py` writes the frame and build crops side by side).

| Frame | Whole screen (light / dark) | Overlay | Left |
| --- | --- | --- | --- |
| D10 | 24.39 / 14.58 | dialog 5.69 / 5.82 | Decisions only: roles-only sharing (D11), Notify and Preview as role (decision 7) |
| D10b | 11.98 / 19.23 | drawer 5.17 / 6.78 | Decisions only: Astro rows are not "Proposed · accepted" (D6–D8), roles-only sharing (D11) |
| M11 | 20.70 / 75.12 | chip row 9.66 / 14.23 | A 3 px vertical offset; the rest is mock content, and dark is D7 |
