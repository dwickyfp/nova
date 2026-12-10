#!/bin/sh
# Writes ./.env with random local-only secrets and the connection settings,
# once. Never prints the secrets.
set -eu
cd "$(dirname "$0")"
r() { LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c "$1"; }
umask 077
# .env files written for the MinIO-based stack name the object store's root
# login MINIO_ROOT_*; rename them in place (values stay).
if [ -f .env ] && grep -q '^MINIO_ROOT_' .env; then
  sed -i.bak 's/^MINIO_ROOT_USER=/LAKESPACE_OBJECT_STORE_ROOT_USER=/; s/^MINIO_ROOT_PASSWORD=/LAKESPACE_OBJECT_STORE_ROOT_PASSWORD=/' .env
  rm -f .env.bak
  echo ".env: renamed the object store root login settings"
fi
if [ -f .env ]; then
  # Settings added since the file was written; existing values stay.
  kept=yes
  if ! grep -q '^LAKESPACE_STAGE_VENDOR_SECRET_KEY=' .env; then
    printf 'LAKESPACE_STAGE_VENDOR_ACCESS_KEY=lakespace_stage_vendor\nLAKESPACE_STAGE_VENDOR_SECRET_KEY=%s\n' "$(r 40)" >> .env
    echo ".env exists; added the stage vendor key (run docker compose up -d object-store-init)"
    kept=
  fi
  # A stack from before the realm setting keeps the realm it was created
  # with: Polaris cannot rename one.
  if ! grep -q '^LAKESPACE_POLARIS_REALM=' .env; then
    echo 'LAKESPACE_POLARIS_REALM=nova' >> .env  # rebrand-r7c: keep, rebrand-r8c: keep, rebrand-r8: keep
    echo ".env exists; kept the stack's Polaris realm"
    kept=
  fi
  [ -z "$kept" ] || echo ".env exists; keeping it"
  exit 0
fi
cat > .env <<E
LAKESPACE_CATALOG_POLARIS_URI=http://127.0.0.1:28201/api/catalog
LAKESPACE_CATALOG_S3_ENDPOINT=http://127.0.0.1:29120
LAKESPACE_POLARIS_REALM=lakespace
LAKESPACE_CATALOG_NAME=lakespace
LAKE_BUCKET=lakespace-lake
CATALOG_DB_ADMIN_PASSWORD=$(r 32)
POLARIS_OWNER_PASSWORD=$(r 32)
POLARIS_APP_PASSWORD=$(r 32)
POLARIS_ROOT_SECRET=$(r 40)
POLARIS_TOKEN_KEY=$(r 64)
LAKESPACE_OBJECT_STORE_ROOT_USER=catalog-root
LAKESPACE_OBJECT_STORE_ROOT_PASSWORD=$(r 32)
POLARIS_S3_ACCESS_KEY=polaris-$(r 8)
POLARIS_S3_SECRET_KEY=$(r 40)
LAKESPACE_STAGE_VENDOR_ACCESS_KEY=lakespace_stage_vendor
LAKESPACE_STAGE_VENDOR_SECRET_KEY=$(r 40)
LAKESPACE_ENGINE_DB_HOST=127.0.0.1
LAKESPACE_ENGINE_DB_PORT=28203
LAKESPACE_ENGINE_DB_OWNER_PASSWORD=$(r 32)
LAKESPACE_ENGINE_DB_APP_PASSWORD=$(r 32)
E
echo "wrote .env (mode 600)"
