# LakeSpace brand assets

LakeSpace uses one mark across Console, LakeStudio, sign-in, Astro, browser
icons and the root README: two waves on a rounded ink tile. It is drawn in code
by `frontend/src/assets/logo.tsx` (SPEC "Logo mark", 24 × 24, radius 7), which
follows the `--ink` token so dark mode inverts the tile. The two wave colours
(`--logo-wave-top`, `--logo-wave-bottom`) are part of the mark and stay fixed.
The design source is `docs/design/lakespace/` ("Logo mark" and "Logo").

## Files

Every raster is rendered from `lakespace-mark.svg`, which is the same drawing
as the React component with the light-mode ink (`#18181B`).

| File | Size | Use |
| --- | --- | --- |
| `lakespace-mark.svg` | Vector | Browser tab icon where SVG favicons work, and the source of the rasters |
| `lakespace-mark-{64,128,256,512}.png` | Corresponding square size | README and other places that need an image file |
| `favicon-{16,32,48}.png` | Corresponding square size | Browser tabs |
| `favicon.ico` | 16, 32, 48 | Browser fallback |
| `apple-touch-icon.png` | 180 × 180 | Touch icon, on a full ink square because iOS rounds the corners itself |
