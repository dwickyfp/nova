# LakeSpace audit: dashboard canvas (shapes, connectors, layers)

Area: `canvas`. Frames D3, D12, D12b, D12c, D12d, D12e and D13 from the LakeStudio Dashboards section, checked against RULES §10b "Shapes on dashboards".

Setup:
- Built page: the Vite dev server at `http://127.0.0.1:5174`, route `/studio?tab=dataviz`, viewport 1440×900, light and dark, plus 390×844 phone.
- API: mocked by `frontend/.shot-canvas.mjs` (presence `{others: [], more: 0}`), with a behind-visuals band, a block arrow pinned to a chart, a callout and a labelled curved connector. The harness was deleted at the end.
- Images are in `.lakespace-audit/shots/canvas/`:
  - `design-<frame>-<theme>.png` is the design.
  - `built-<frame>-<theme>.png` is the built page.
  - `<frame>-compare-<theme>.png` shows design | built.
  - `phone-light-dark.png` shows the phone view.

This round took over from an earlier agent. Its work was already in the WIP commit `05efffeb`. The `ShapeContextMenu` import in `editor.tsx` was checked: it resolves, Vite serves the module (HTTP 200) and tsc reports nothing in the file.

**Summary: 7 frames. match 0 · fixed 5 · partial 2 · not built 0 · n/a 0.**

Every frame shows the page chrome above the canvas the way the view-chrome group builds it: the Studio "Dataviz" header and the agents bar, where the design draws a breadcrumb. That difference is not counted against these frames.

## Frames

| Frame | Status | Measured (built) | Built or fixed this round | Remaining |
| --- | --- | --- | --- | --- |
| D3 Edit, free layout | partial | Insert bar 40 high, items 28. Layers pane 264 × 706 on the left. | `editor.tsx`: the **Calculated field** item no longer fails tsc when a definition has no datasets. | **Theme** has no feature and is not shown rather than faked. **Parameters** and **Button** belong to the build group. D3 draws a flat 230 px layer list; D12e (grouped, 264 px) was chosen, as the task asks. |
| D12 Insert picker | partial | Popover 412 × 634, search 30, band rows 28, tiles 34, footer 28. | Unchanged. It matches section for section. | **From a stage** (`@stage` image source) and the 293-icon count are not built. Upload only: PNG, JPEG or WebP up to 2 MB, the real limits. |
| D12b Block arrow selected | fixed | 8 resize handles, rotate 16 × 16, 2 adjust diamonds (11 handles in all). Shape pane 299 + 1 border. | The diamonds use `bg-star`, as designed. **Change shape** is present. | Colour fields are token selects ("Chart 1"), not hex inputs. RULES bans raw hex, so RULES wins. |
| D12c Dragging a shape | fixed | Position pill 18 high, lake; hint 46 high, 9/6 padding; note 22 high, r 11, top right. | `canvas.tsx`: the pill was black because `var(--lake)` does not exist; it is now lake. Gap labels read "12 px" in a free move. The hint names cards by their chart title ("127 px to Weekly net revenue"), not "Chart". It sits beside the shape, centred, and drops below it at the page edge instead of running off the page. The note "Shapes move freely · not snapped to the grid" has its layers icon and stays at the page's top right instead of covering the guides. | none |
| D12d Right-click menu | fixed | Menu 248 × 475, item pitch 29, bottom 892 (was clipped at 900). | `shape-menu.tsx`: the menu opens beside the pointer and moves up to fit the window. **Bug fixed:** a quick right-click used to release on **Cut**, because the 8 px slide-in passed under the pointer, and that deleted the shape. The offset is now 10 px. Checked: no save after a right-click (it was 3 of 3 before). | The clipboard holds copies for this page session only. |
| D12e Layers pane | fixed | Pane 264 × 706, head 40, order toolbar 263 × 40, rows 28 with a 1 px gap. A selected row is `bg-selected` with a lake border. | `layers-pane.tsx`: after Alt+↑/↓ moves a row into another group, focus stays on the row (it used to drop to the page). `editor.tsx`: a key a control handles itself is no longer also a page shortcut. Before, Alt+↓ on a row both moved the layer and nudged the shape 8 px, which made two saves. | The Shape pane opens beside it when a shape is selected (D12b behaviour). The Background group shows **Page background** only when the page has one. |
| D13 Connector selected | fixed | Connector pane 287 + 1. Anchors: 4 per attached card, r 3.5, plus 2 end handles. | `canvas.tsx`: the anchors, end handles, target outline and draw preview had no stroke (`var(--lake)`) and were nearly invisible. They now use `--accent-lake`. The drag chip reads "Refund reasons · top" with the chart's own title. | none |

## Contract and backend changes

None this round. The earlier contract work (`ShapeKind` with 32 kinds, `Layer`, `rotation`, `adjust`, `text_style`, `pinned_to`, connector `tail`, `label_at`, `label_fill`) is additive and excluded at its defaults. Stored v3 revisions dump byte-identically. No migration is needed.

## Shared component findings

- `features/workspaces/run-all.tsx` also uses the undefined `var(--lake)`. That file belongs to another group and was left unchanged.
- The dashboard page frame keeps the class `light` in dark mode (dashboard theme owner).
- New test hook: `data-testid='canvas-frame'` on the page frame, used by the right-click test.

## Owner decisions relied on

- RULES §4 and §6: tokens, never hex (D12b colour fields).
- D12e's 264 px over D3's drawing (task instruction).
- No Theme or "From a stage" placeholders, per the no-fake-features rule.

## Docs

`dataviz/08-native-dashboards.md`:
- The drag hint names the cards.
- A Layers row keeps focus after Alt+arrow.

## Checks

- **Frontend:**
  - `eslint` on 5 changed files: 0 errors and 2 existing react-refresh warnings.
  - `tsc -b --noEmit`: no errors in canvas files. 19 errors remain in other groups' files (bookmarks-pane, calculated-field-dialog, parameters-pane, explorer, notebook, assistant).
  - `vitest editor.test.tsx`: 19/19. Three test fixes:
    - an exact name for the Layers pane;
    - a right-click inside the 1280×720 window;
    - picking the rectangle by its row.
    The test now also asserts that the row keeps focus and that Undo waits for the save. No assertion was weakened.
  - `vitest native-dataviz + studio/dataviz` (`--maxWorkers=2`): 472 passed, 15 failed. All 15 are outside this area:
    - 7 qa-editor tests fail identically with my four files reverted to HEAD;
    - 5 `upcast` failures come from `Page.kind`;
    - `documents.test`;
    - A11Y-007 is the chart inspector;
    - A11Y-009 is view chrome.
  - Perf gate `drag-budget.perf.test.tsx`: 2/2, and the gate is unchanged.
  - Docs tests: 15/15.
- **Backend:**
  - `generate_viz_contracts.py --check`: match.
  - The 35 viz unit files: 1354 passed. A `-k viz` collection of all unit tests stops on the known Darwin scipy dlopen error.
  - Ruff on the contract files: clean.
  - `mypy app`: 2 errors, in agents/memory.py and capability_center.py, none in viz.

## Round 12 recheck (2026-12-06): D3

Now 15.27 / 23.18. In compact width the insert bar keeps its labels beside a 288 px pane (`insert-menu.tsx`, `@[50rem]`). With the Layers or Format pane open, the header's Ask Astro and Share are icon-only. Left:
- the D14 Style/Text/Rules pane, where D3 draws Build/Format/Data (the frames disagree; we follow D14)
- grouped layers (D12e)
- fit zoom at 51 % against 100 %
- mock canvas content
- no presence avatars

Status: partial.

## Round 13 (2026-12-06): D3 sweep

15.29 / 23.24 with Weekly net revenue selected. Presence was already built
(`dashboard/presence.ts`, `presence-ui.tsx`). The harness now has a second editor (`PRES=1`),
so the avatar and named pointer show, as the frame. Grouped layers follow D12e by task
instruction. Decisions asked:
- the D14 Style/Text/Rules pane against D3's Build/Format/Data pane with Position and size;
- fit zoom (51 % with both panes open) against the frame's 100 % with the page cropped.

Fixture only: the frame's header shape, map, stickers and floating icons.

Status: partial, decisions asked.

## Round 14 (2026-12-06): owner decisions C and D

- (C) D14's Style/Text/Rules pane supersedes D3's Build/Format/Data pane, the same rule as L10
  (the newer frame wins).
- (D) Editing opens the page at 100 % and scrolls. **Fit the page** stays in the zoom control,
  and viewing still fits (`editor.tsx`: the zoom resets when editing starts or ends). Test:
  `editor.test.tsx` "opens the editor at 100 % with Fit the page as an option, and fits again in
  view (D3)". Docs: `dataviz/08-native-dashboards.md`.

D3 is now 15.11 / 19.63 (from 15.29 / 23.24): **fixed**. Left, fixture only: the frame's header
shape, map, stickers and icons, and its scroll to the selected card.
