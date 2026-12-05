#!/bin/sh
# Writes ./.env with random local-only secrets and the connection settings,
# once. Never prints the secrets.
set -eu
cd "$(dirname "$0")"
[ -f .env ] && { echo ".env exists; keeping it"; exit 0; }
r() { LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c "$1"; }
umask 077
cat > .env <<E
LAKESPACE_TEST_S3_ENDPOINT=http://127.0.0.1:29110
LAKESPACE_TEST_POLARIS_URI=http://127.0.0.1:28191/api/catalog
LAKESPACE_TEST_CATALOG=nova_test
LAKESPACE_TEST_BUCKET=nova-test
MINIO_ROOT_USER=engine-test-root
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
