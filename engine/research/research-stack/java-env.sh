#!/usr/bin/env bash
# Source before running the product's Iceberg Java programs against the
# research stack: `. research/research-stack/java-env.sh` from engine/.
# They default to the test stack (engine/test-stack); this points them here.
# Names only; the secrets stay in .env, which the programs load themselves.
here="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
export NOVA_ENGINE_TEST_STACK_ENV="$here/.env"
export NOVA_TEST_CATALOG=nova_research
export NOVA_TEST_POLARIS_URI=http://127.0.0.1:28181/api/catalog
export NOVA_TEST_S3_ENDPOINT=http://127.0.0.1:29100
