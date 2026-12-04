# LakeSpace audit: dashboard canvas (shapes, connectors, layers)

Area: `canvas`. Frames D3, D12, D12b, D12c, D12d, D12e and D13 from the LakeStudio Dashboards section, checked against RULES §10b "Shapes on dashboards".

Setup:
- Built page: the Vite dev server at `http://127.0.0.1:5174`, route `/studio?tab=dataviz`, viewport 1440×900, light and dark.
- API: mocked by a copy of `harness/shot-studio-dash.mjs` (presence returns `{others: [], more: 0}`). The copy added a behind-visuals band, a block arrow pinned to a chart, a callout and a labelled curved connector between two cards. The copy was deleted after use.
- Images are in `.lakespace-audit/shots/canvas/`:
  - `design-<frame>-<theme>.png` is the design.
  - `built-<frame>-<theme>.png` is the built page.
  - `<frame>-compare-<theme>.png` shows design | built.

**Summary: 7 frames. match 0 · fixed 0 · partial 7 · not built 0 · n/a 0.** Every frame is now built through the normal edit path and saved in the contract. Each one still differs from its design in some detail, listed below, so none is counted as `match`.

## Frames

| Frame | Status | Measured (built) | Built | Remaining | Images |
| --- | --- | --- | --- | --- | --- |
| D3 Edit, free layout | partial | Insert bar 40 high; items 28 high. With a pane open, Image, Filter and Format show only their icon, with a tooltip. Layers and Publish always stay visible. | One **Shapes and icons** picker replaces Shape and Icon. Image is now an insert item. Filter is labelled as designed. There is a **Snap** switch, which is saved as `grid.snap`/`snap_to_elements`; the Snap icon was removed from the Arrange group. **Layers** toggles the left pane. **Format** keeps the existing Format and layers panel, which holds page background and tab order. | Button, Calculated field and Theme have no add-command or feature in my area, so they are not shown rather than faked. The `(x)` item seen in the bar belongs to another agent. Arrange, Show grid and Page settings stay as icons. | `D3-compare-light.png`, `D3-compare-dark.png` |
| D12 Insert picker | partial | Popover 412 × 634; search row 30; band rows 28; tiles 34. Sections: Connectors (6), Basic shapes (7), Block arrows (12), Flowchart (4) and Callouts (3) side by side, Stars and banners (4), Icons (73, Business row or search results), Image. Footer 28. | All of these are real insertable kinds in the contract (`ShapeKind`, 32 kinds). | The image source is upload only (PNG, JPEG or WebP up to 2 MB, the real limits). The design's "From a stage" and its icon count (293) are not built. | `D12-compare-*.png` |
| D12b Block arrow selected | partial | 8 resize handles, a rotate handle 14 at −29 px with a stem, and 2 adjust diamonds (11 handles in all). Shape pane 300 wide. | Rotation (Shift for 15° steps) and adjust values (head and shaft) preview live and save once, with Escape to cancel. The Shape pane has Type, Fill (7 swatches, colour, transparency), Outline, Text in shape (size, colour, align), Size and rotation, Arrange and Pin to a card. Text is shown inside the shape. | The diamonds use the `status-warning` token (amber #B45309 in light, #FBBF24 in dark) because there is no #EAB308 token and the lint rule bans hex. No "Change shape" button; Type changes the kind instead. | `D12b-compare-*.png` |
| D12c Dragging a shape | partial | A lake pill reads "X 840 · Y 403". Guides and gap labels are red (`--status-danger`). An ink hint box reads "N px to the nearest item / Hold Alt to turn off guides". | Shapes, icons and connectors never snap to the grid; guides to item edges stay on, and Alt turns them off. Pinned shapes follow their card during a move. | The hint does not name the target card. | `D12c-compare-*.png` |
| D12d Right-click menu | partial | Menu 248 wide. | Cut, Copy, Paste, Duplicate, Bring to front, Bring forward, Send backward, Send to back, Send behind visuals / Bring in front of visuals, Group, Lock/Unlock, Pin to a card / Unpin from the card, and Delete, with platform shortcuts. Items that would change nothing are disabled. The footnote depends on the layer. | The clipboard lives in the page session only. It is not the system clipboard. | `D12d-compare-*.png` |
| D12e Layers pane | partial | Pane 232 × 706 on the left. Header 40. Order toolbar 231 × 40 with "12 layers". Rows 28. | Groups: Shapes · in front, Visuals, Behind visuals, Background (with a Page background row). Each row has hide and lock. Dragging a row reorders it, and dropping it in another group moves the shape to that layer. The "In view mode" note. Chart rows show the chart's own title. | The width follows the brief (232). The D12e generator draws 264. | `D12e-compare-*.png` |
| D13 Connector selected | partial | Connector pane 288 wide. | Six connector kinds. Ends snap to the n/e/s/w anchors of any card, with a target outline and a "Name · top" readout, and follow the cards. Alt leaves an end loose. The pane has Type (Straight, Elbow, Curved), Line (colour, width, dash), Ends (start, end), Label (text, position, background), Attached to (with select buttons) and Arrange. | Anchors are the four edge midpoints only. | `D13-compare-*.png` |

Shapes, icons and connectors live in layer bands: background (z 0), behind visuals (200), visuals (400) and front (600). Shapes saved before this change have no `layer` and keep stacking among the visuals. In view mode only the painted path of a shape takes the pointer, so a covered part of a visual takes no clicks and the visible parts still do.

## Contract and backend changes (no migration)

All fields are additive and excluded at their defaults. Stored revisions dump byte-identically (tested against every v3 golden), so there is no version bump and no upcaster.

- `contracts/dashboards.py`:
  - `Geometry.rotation` (0–359).
  - `ShapeKind` grows from 5 to 32 kinds.
  - `Layer` = front | behind | background.
  - `ShapeTextStyle`.
  - `ShapeElement.adjust` (up to 2 values, 0–100), `text` (plain words only), `text_style`, `pinned_to` and `layer`.
  - `IconElement.layer`.
  - `ConnectorElement.tail`, `label`, `label_at`, `label_fill` and `layer`.
  - The page rule refuses a pin to a missing item or to the shape itself.
- `contracts/commands.py`: `ElementPatch` gains `shape`, `adjust`, `text_style`, `pinned_to`, `layer`, `tail`, `label_at` and `label_fill`.
- `operations.py`: removing an item unpins the shapes pinned to it.
- New golden fixture `tests/fixtures/viz_dashboards_v3/canvas-shapes.json`, with tests in `tests/unit/test_native_viz_canvas.py`.
- Generated schemas were regenerated with `generate_viz_contracts.py`, not hand-edited.

## Shared-component findings

- The dashboard page frame renders with the class `light` in the dark app theme, so canvas cards stay light in dark shots. This belongs to the dashboard theme, not this area.
- `editor.tsx` changed under me: another agent rewired the Filter item to toggle a filters dock. The editor test "returns focus to the button that opened the filters drawer" now fails for that reason.
- No `#EAB308` token exists; see D12b.

## Commands and results

- Backend:
  - `uv run pytest tests/unit/test_native_viz_canvas.py`: 351 passed.
  - `generate_viz_contracts.py --check`: "Native Viz contracts match the backend schema".
  - Ruff on the 4 changed backend files: all checks passed.
  - `uv run mypy app --no-error-summary`: 21 errors, all in files outside viz contracts and operations (studio_files, newsroom, memory, favorites and others). None are in my files.
- Frontend:
  - `pnpm exec tsc -b --noEmit`: no errors in my files. Other agents' files still have errors (`zz-widgets-shot.test.tsx`, `bookmarks.ts`, `calculated-field-dialog.tsx`, `chart-inspector.tsx`, `dashboard/home`).
  - `eslint` on 13 changed files: 0 errors. 3 react-refresh warnings for helper exports. The hex error was fixed by using a token.
  - Vitest `--maxWorkers=2` on `native-dataviz/` and `studio/dataviz/`: 416 passed and 64 failed, on a machine running several agents' builds. Most failures were timeouts. The others came from other agents' fields (`tooltip_page_id` in `upcast.test.ts`, duplicate "Widget actions", KPI text, view-mode tab order).
  - The rerun of `editor.test.tsx`, `item-panel.test.tsx` and `images.test.tsx` with `--maxWorkers=1`: 35 passed and 1 failed (the Filter dock change above).
  - Editor tests changed in this area: the keyboard flow now inserts through the picker, Snap is a switch, and Filter is renamed. No assertion was weakened.
  - The perf gate `vitest --project perf drag-budget.perf.test.tsx`: 2/2 passed, and the gate is unchanged.
- Docs: `frontend/src/features/docs/content/dataviz/08-native-dashboards.md` covers the picker, rotate and adjust, free placement, the Shape and Connector panes, pinning, layers, the right-click menu and the Snap switch.
