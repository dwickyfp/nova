# syntax=docker/dockerfile:1.7
# The LakeSpace frontend image (W5 R12): the built single-page app served by
# its own unprivileged nginx on port 8080, separate from the API gateway's
# nginx. One image serves every environment: /config.js is written from the
# environment when the container starts (docker/frontend/30-lakespace-config.sh).
# Build from the repository root: docker build -f docker/frontend.Dockerfile .

FROM node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS build
WORKDIR /src/frontend
# The pnpm version that generated pnpm-lock.yaml, so --frozen-lockfile holds.
RUN npm install --global --no-fund --no-audit pnpm@11.8.0
COPY frontend/package.json frontend/pnpm-lock.yaml frontend/pnpm-workspace.yaml ./
# A slow registry must not fail the build: longer fetch timeout, more
# retries, fewer parallel requests. The package store is a BuildKit cache, so
# a rebuild downloads only what changed; nothing of it enters the image.
RUN --mount=type=cache,id=lakespace-pnpm-store,target=/root/.cache/pnpm-store \
    pnpm_config_fetch_timeout=300000 pnpm_config_fetch_retries=6 \
    pnpm install --frozen-lockfile --store-dir=/root/.cache/pnpm-store \
      --network-concurrency=4
COPY frontend/ ./
# The type check covers a test that reads the assistant's UI component
# contract from the backend; nothing from the backend ships in the image.
COPY backend/app/modules/assistant/ui_components.json /src/backend/app/modules/assistant/ui_components.json
RUN pnpm build
# Precompress every text asset once, at build time, for nginx to serve as is.
COPY docker/frontend/precompress.mjs /src/precompress.mjs
RUN node /src/precompress.mjs dist

FROM nginxinc/nginx-unprivileged:1.29-alpine-slim@sha256:59678856b05324b7f6371f26eb1520be7fcd8bdc8ab380fc4913db8503e5a842
USER root
# envsubst only, for /config.js; the slim image has no gettext.
RUN apk add --no-cache gettext-envsubst \
    && rm -f /etc/nginx/conf.d/default.conf /docker-entrypoint.d/20-envsubst-on-templates.sh
COPY docker/frontend/nginx.conf /etc/nginx/conf.d/lakespace.conf
COPY docker/frontend/assets.conf docker/frontend/security-headers.conf /etc/nginx/lakespace/
COPY --chmod=0755 docker/frontend/30-lakespace-config.sh /docker-entrypoint.d/30-lakespace-config.sh
COPY docker/frontend/config.js.template /etc/nginx/lakespace/config.js.template
COPY --from=build /src/frontend/dist /usr/share/nginx/html
USER 101
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
