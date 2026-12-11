<!-- Copied by source/handoff.py from the FigCraft design folder. Edit the source there, not this copy. -->

# LakeSpace handoff for implementing agents

This folder is everything an agent needs to build LakeSpace exactly as designed. Read this file first, then the
files it points to. Do not work from memory of the design or from a screenshot alone.

## What is here

| Path | What it is | Trust it for |
| --- | --- | --- |
| `tokens.json` | Every colour (light and dark), type style, size, radius, shadow and breakpoint | Exact values. It wins over any hex written in prose. |
| `SPEC.md`, `spec.json` | Measured from the design file: every component variant, the shell and the patterns, with padding, gap, alignment, radius, border sides, shadow, icon size and text style. Also every value used across all screens. | The small details: exact padding, gaps and radii per component |
| `tokens.css` | The same tokens as CSS variables, plus one `.type-*` class per type style | Drop-in values for the frontend theme |
| `screens/INDEX.md` | Every frame in the design: page, name, size, node id, image, and the generator module that drew it | Finding a screen or state by its ID (`02h`, `D12b`, `AR9e`, `P5`) |
| `screens/<page>/*.webp` | Each frame at 1x, light | What the screen looks like |
| `screens-dark/<page>/*.webp` | The same frames in dark mode | Checking dark mode |
| `RULES.md` | The rules: type, weights, colour roles, surfaces, dark mode, responsive, components, overlays, and each product area | Behaviour and intent. Cite its section numbers. |
| `INVENTORY.md` | Every page and component, with screen IDs | Scope: what exists |
| `STATES.md` | Every open state (menu, dialog, drawer, popover) and the screen that draws it | Interaction coverage |
| `LakeSpace Design System.figcraft` | The design file | Exact geometry, through the FigCraft MCP |
| `source/*.mjs` | The generator that draws the file | Exact layout as code: padding, gaps, sizes and which component is used |

## Order of authority

When two sources disagree, the higher one wins. Report the disagreement instead of picking silently.

1. `tokens.json` for any value: colour, size, type. `SPEC.md` for the measured value of each component part.
2. `RULES.md` for behaviour, wording and which token is used where.
3. The generator source and the `.figcraft` file for geometry.
4. The screen images for overall look and composition.

## Rules that are never broken

Each of these is in the rules file. They are repeated here because they are the most common way an implementation drifts.

- **Type:** use Geist, and Geist Mono for code and identifiers only. Weights are 400 and 500, never 600 or 700. Body text is 12 px and nothing is under 11 px. Use sentence case, with no uppercase or tracked labels. A row has at most one Medium element. (§1–3)
- **Colour:** components use roles (`text/muted`, `bg/selected`, `status/danger`), never raw hex. Lake `#1A66CC` is the one accent. Status is always a dot plus a label. Use one primary button per view. (§4)
- **Surfaces:** a grey canvas, one white content surface per screen, cards with a 1 px border and no shadow. Only floating layers get a shadow. There is no glass, no gradient and no glow. (§5)
- **Dark mode:** switch the token set. No component picks its own dark colour. Reports and user content keep their own colours. (§5a)
- **Responsive:** use the four states Compact, Medium, Expanded and Wide. Each state is its own layout. Touch targets are 44 px, nothing works on hover only, and the page never scrolls sideways. (§5b)
- **Sizes:** controls are 26, small controls 22 and fields 28. List rows are 52, table rows 34, nav items 26 and menu items 28. Radius is set by role: 4 small, 6 chips, 7 nav, 8 controls, 10 menus, 12 cards and the surface, 14 dialogs. Layout uses 4 px steps; inside controls gaps of 5 and 6 are deliberate. The exact values are in `SPEC.md`. (§6)
- **Tables vs list rows:** a collection that grows past a page is a paginated table. A small curated set is shown as list rows. (§7–8)
- **Writing:** plain language and exact labels. Buttons are verbs. No exclamation marks, emoji or sparkles. (§11)

## How to implement a screen

1. Find the screen by its ID in `screens/INDEX.md`. Open its light and dark images.
2. Read the rules section for that area (for example §10 for Workspaces, §10b for LakeStudio, §9a for overlays).
3. Take component padding, gaps, radii, borders and icon sizes from `SPEC.md`. Do not round them to a grid. For anything specific to the screen, get exact geometry from one of two places:
   - the module named for that page in `INDEX.md` (search for the frame name);
   - the FigCraft MCP: `open_file` on the `.figcraft`, then `get_node` or `inspect_document` with the node id.
4. Check the states audit for every menu, dialog and drawer the screen opens. Build those states too.
5. Build with tokens and shared components only. If a value has no token, ask before adding one.
6. Verify:
   - Screenshot the built page at 1440×900 next to the design image, in both light and dark.
   - Check that every open state from step 4 is built.
   - At Compact width, compare against the matching `Responsive ·` frames.

## Implementing in the LakeSpace frontend

The repository's `DESIGN.md` and `frontend/src/styles/theme.css` already follow LakeSpace. The earlier system, with a brick-red primary and its own type weights, is gone; nothing sits beside LakeSpace.

- The repository owner adopted LakeSpace and renamed the product to LakeSpace, with Astro as its assistant. Use those names everywhere.
- When the design changes, change `theme.css`, `DESIGN.md` and the lint gates together, in one change. Keep the existing variable names, which the components already use, and point them at LakeSpace values (`--primary` → `action/primary`, `--background` → `bg/canvas`, `--card` → `bg/surface`, `--muted-foreground` → `text/muted`, `--border` → `border/default`, `--input` → `border/strong`, `--ring` → `accent/lake`, `--destructive` → `status/danger`). The repository's dark selector is `.dark`, and `tokens.css` already uses it.
- Follow the repository's own `AGENTS.md`: update `/docs` for visible changes, run the frontend gates and keep the UI checks.

## Keeping this folder current

The design file and this folder are generated, never edited by hand. After any design change, regenerate both:

```bash
cd "/Users/dwickyferiansyahputra/Public/FigCraft/lakespace-v2"
node build.mjs && python3 run.py && python3 handoff.py
```

A full build takes about 9 minutes. A design change goes into the generator (`*.mjs`) and the rules file together, so the drawing and the written rule never drift apart.
