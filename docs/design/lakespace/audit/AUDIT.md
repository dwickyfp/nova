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
