# LakeSpace brand assets

The LakeSpace mark is called **Horizon**: a moon over a lake. One mark is used
across Console, LakeStudio, sign-in, Astro, browser icons and the root README.
It is drawn in code by `frontend/src/assets/logo.tsx` (24 × 24) and filled
with `--logo-mark`: Lake `#1A66CC` on light, `#5B9BFF` on dark. It has no tile,
so it reads on both themes without a second asset.

## What it means

- **The upper half** is whole: the one version of the data that people, SQL
  clients, notebooks and agents all read, under one identity and one
  authorization path.
- **The lower half** is its reflection on the water, broken into lines that
  thin out with depth: the Iceberg tables and snapshots stored in layers in
  object storage.
- **The gap between them** is the waterline: the governance layer, applied
  inside every query plan, between what people see and what is stored.
- **The moon itself** is the "Space" in the name, next to Astro, the in-app
  assistant, and the project's first name, which meant a new star.

## Drawings

The mark has three drawings of the same shape, each tuned for a size range.

| Drawing | Used at | Lines below the waterline |
| --- | --- | --- |
| Full | 64 px and up, README | 4 |
| Compact | 24 to 48 px: UI, `lakespace-mark.svg`, `favicon-32`, `favicon-48` | 3 |
| Small | 16 px: `favicon-16` | 2, thicker |

Keep clear space of at least half the mark's width on every side. On a Lake
or dark photo background, use the mark in white. The wordmark is "LakeSpace"
in Geist Medium (Title/Section in the app), 8 px from a 24 px mark.

## Files

| File | Size | Use |
| --- | --- | --- |
| `lakespace-mark.svg` | Vector, compact drawing | Browser tab icon where SVG favicons work; switches to `#5B9BFF` in a dark browser theme |
| `lakespace-mark-{64,128,256,512}.png` | Corresponding square size, full drawing | README and other places that need an image file |
| `favicon-{16,32,48}.png` | Corresponding square size | Browser tabs |
| `favicon.ico` | 16, 32, 48 | Browser fallback |
| `apple-touch-icon.png` | 180 × 180 | Touch icon: white mark on a full Lake square, because iOS rounds the corners itself |
| `docs/assets/readme/lakespace-mark.svg` | Vector, full drawing | Root README |
