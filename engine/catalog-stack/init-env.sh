#!/bin/sh
# Writes ./.env with random local-only secrets and the connection settings,
# once. Never prints the secrets.
set -eu
cd "$(dirname "$0")"
r() { LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c "$1"; }
umask 077
if [ -f .env ]; then
  # Settings added since the file was written; existing values stay.
  if ! grep -q '^LAKESPACE_STAGE_VENDOR_SECRET_KEY=' .env; then
    printf 'LAKESPACE_STAGE_VENDOR_ACCESS_KEY=lakespace_stage_vendor\nLAKESPACE_STAGE_VENDOR_SECRET_KEY=%s\n' "$(r 40)" >> .env
    echo ".env exists; added the stage vendor key (run docker compose up -d minio-init)"
  else
    echo ".env exists; keeping it"
  fi
  exit 0
fi
cat > .env <<E
LAKESPACE_CATALOG_POLARIS_URI=http://127.0.0.1:28201/api/catalog
LAKESPACE_CATALOG_S3_ENDPOINT=http://127.0.0.1:29120
LAKESPACE_CATALOG_NAME=nova
LAKE_BUCKET=nova-lake
CATALOG_DB_ADMIN_PASSWORD=$(r 32)
POLARIS_OWNER_PASSWORD=$(r 32)
POLARIS_APP_PASSWORD=$(r 32)
POLARIS_ROOT_SECRET=$(r 40)
POLARIS_TOKEN_KEY=$(r 64)
MINIO_ROOT_USER=catalog-root
MINIO_ROOT_PASSWORD=$(r 32)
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
