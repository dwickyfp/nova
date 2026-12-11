# LakeSpace design: the complete in-repo package

LakeSpace is the target design system for the LakeSpace frontend. [DESIGN.md](../../../DESIGN.md) section 0 explains what is binding now and how cutover works.

This folder holds every FigCraft asset of the design. An agent needs nothing outside the repository. **Start with [AGENTS.md](AGENTS.md)**: it gives the order of authority, the rules that are never broken and the steps for building one screen.

Every file here is a generated copy. Do not edit any of them here. Change the design in its FigCraft source, then regenerate.

| Path | What it holds |
| --- | --- |
| [AGENTS.md](AGENTS.md) | The guide for implementing agents |
| [tokens.json](tokens.json) | Colour for light and dark, type styles, sizes, radii, shadows and breakpoints. When a hex in prose disagrees with a token, the token wins. |
| [SPEC.md](SPEC.md), [spec.json](spec.json) | Measured from the design file: every component variant, the shell and the patterns, with padding, gap, alignment, radius, border sides, shadow, icon size and text style, plus every value used across all screens. Use it for the small details. |
| [tokens.css](tokens.css) | The same tokens as CSS variables. Dark mode uses `.dark`, as the LakeSpace frontend does. It also has one `.type-*` class per type style. |
| [RULES.md](RULES.md) | The full design rules. Section numbers (§5a, §10b) are cited across the design. |
| [INVENTORY.md](INVENTORY.md) | Every page, component and screen ID |
| [STATES.md](STATES.md) | Every menu, dialog, drawer and popover, and the screen that draws its open state |
| [screens/INDEX.md](screens/INDEX.md) | All 398 frames: page, ID, size, node id, image and the module that draws each one |
| `screens/`, `screens-dark/` | A light and a dark image of every frame, WebP at 1x |
| `LakeSpace Design System.figcraft` | The design file. Open it in FigCraft, or inspect a node id from the index with the FigCraft MCP. |
| `source/` | The generator that draws the design file (`*.mjs`), with its build, run and handoff scripts. Read it for exact padding, gaps and sizes. |

The design text sometimes names its source files: `LakeSpace Design Rules.md`, `LakeSpace Handoff/` and `lakespace-v2/`. In this folder they are `RULES.md`, this folder itself, and `source/`.

## Regenerating

The source of truth is the FigCraft design folder on the design machine. Run this in its `lakespace-v2/`:

```bash
node build.mjs && python3 run.py && python3 handoff.py
```

`handoff.py` rebuilds the images and then refreshes this whole folder. To copy the current package again without re-exporting, run `python3 handoff.py --mirror-only`.

The design file and the images are binary and add about 87 MB to Git each time they change. Commit a refreshed copy only together with a design change that the frontend needs.
