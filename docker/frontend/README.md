# LakeSpace frontend image

`docker/frontend.Dockerfile` builds the production frontend (W5 R12): the
single-page app served by its own nginx, separate from the API gateway's
nginx (`docker/gateway/`). The gateway routes `/` to this container and `/api`
to the backend, so the app and its API share one origin and need no CORS.

## Build

From the repository root:

```sh
docker build -f docker/frontend.Dockerfile -t lakespace-frontend .
```

The build stage runs Node 22 with `pnpm install --frozen-lockfile` and
`pnpm build`, then writes a `.br` and a `.gz` beside every text asset
(`precompress.mjs`). The runtime stage is `nginxinc/nginx-unprivileged`
(Alpine, slim): user 101, port 8080, with no write outside `/tmp`. Both base
images are pinned by digest.

## Run

```sh
docker run --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  -e LAKESPACE_STUDIO_MAPCN_ENABLED=true -p 127.0.0.1:8080:8080 lakespace-frontend
```

The root file system can be read-only. `/tmp` must be writable: nginx keeps
its PID and temporary files there, and the start script writes `/config.js`
there.

## Runtime settings

One image serves every environment. When the container starts,
`30-lakespace-config.sh` writes `/config.js` from the environment with
`envsubst` (`config.js.template`); the app reads it before it starts
(`frontend/src/lib/runtime-config.ts`). A value outside the allowed ones
stops the container.

| Variable | Values | Effect |
|---|---|---|
| `LAKESPACE_STUDIO_MAPCN_ENABLED` | `true`, `false` or empty | `false` turns the Studio map components off. Empty keeps the build's default |

## What nginx serves

| Path | Behavior |
|---|---|
| `/healthz` | `200 ok`, not logged, not cached. The image's health check calls it |
| `/assets/*` | Content-hashed build files: `Cache-Control: public, max-age=31536000, immutable`. JavaScript, CSS, SVG, JSON and WebAssembly are sent as the precompressed `.br` when the browser accepts Brotli, else the `.gz` when it accepts gzip |
| `/config.js` | This deployment's settings, `no-cache` |
| `/output-frame.html` | The page interactive notebook output runs in, under its own policy (no network; inline scripts allowed), framed only by the app |
| `/api/*` | `404`: the API is served by the backend behind the gateway |
| Anything else | The file when one exists, else `index.html` (single-page routes), `no-cache` |

## Security headers

Every response carries `Content-Security-Policy`, `X-Content-Type-Options:
nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`,
`X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy: same-origin` and a
`Permissions-Policy` (`security-headers.conf`). The policy allows the app's
own scripts and workers (the Monaco editor worker and the MapLibre map
worker are bundled files; MapLibre also uses blob workers), inline styles,
Google Fonts, the public basemaps and road router of the Studio maps, and
Wikimedia images in Studio layouts. No inline or evaluated script runs in
the app, and no other site may frame it (`frame-ancestors 'none'`).

Interactive notebook output (plotly, PyGWalker) needs inline scripts. A
`srcdoc` frame inherits the app's policy, so that output runs in
`/output-frame.html` instead: a sandboxed frame with an opaque origin and
its own policy, which receives the output by `postMessage`.

## Checks

CI's "Frontend image" job builds the image, reports its size (target 30 MB
compressed), checks that an invalid setting stops the container, runs it
read-only as user 101, and runs `check-image.sh` (routes, headers,
compression, `/config.js`, `/healthz`) and `frontend/scripts/image-smoke.mjs`
(Chromium: no policy violation on a deep link, workers start, notebook
output runs). Containers run only in CI.
