#!/bin/sh
# Writes ./.env with random local-only secrets, once. Never prints them.
set -eu
cd "$(dirname "$0")"
[ -f .env ] && { echo ".env exists; keeping it"; exit 0; }
r() { LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c "$1"; }
umask 077
cat > .env <<E
MINIO_ROOT_USER=research-root
MINIO_ROOT_PASSWORD=$(r 32)
POLARIS_ROOT_SECRET=$(r 32)
POLARIS_S3_ACCESS_KEY=polaris-$(r 8)
POLARIS_S3_SECRET_KEY=$(r 32)
WRITER_S3_ACCESS_KEY=writer-$(r 8)
WRITER_S3_SECRET_KEY=$(r 32)
EXECUTOR_S3_ACCESS_KEY=executor-$(r 8)
EXECUTOR_S3_SECRET_KEY=$(r 32)
E
echo "wrote .env (mode 600)"
