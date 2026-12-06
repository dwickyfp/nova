#!/usr/bin/env bash
# Copy a verified checkpoint to a separate object store, lose the host's copy
# and the table's objects, then fetch, reload, restore and read (W5 R13).
# The copy store is its own MinIO server, with its own generated
# credentials and its own data, standing in for another host's store.
set -euo pipefail
source "$(dirname "$0")/service-loss-common.sh"

src_store=$("${compose[@]}" ps -q minio)
init=$("${compose[@]}" ps -aq minio-init)
[[ -n $src_store && -n $init ]]
store_image=$(docker inspect -f '{{.Image}}' "$src_store")
client_image=$(docker inspect -f '{{.Image}}' "$init")

work=$(mktemp -d "$RUNNER_TEMP/lakespace-dr-offhost.XXXXXXXX")
copy_store=
cleanup() {
    local status=$?
    if [[ -n $copy_store ]]; then docker rm -f "$copy_store" >/dev/null || status=1; fi
    rm -rf -- "$work"
    exit "$status"
}
trap cleanup EXIT

LAKESPACE_DR_COPY_ACCESS_KEY_ID=dr$(openssl rand -hex 8)
LAKESPACE_DR_COPY_SECRET_ACCESS_KEY=$(openssl rand -hex 24)
export LAKESPACE_DR_COPY_ACCESS_KEY_ID LAKESPACE_DR_COPY_SECRET_ACCESS_KEY
export LAKESPACE_DR_COPY_BUCKET=lakespace-dr-copies
copy_store=$(MINIO_ROOT_USER=$LAKESPACE_DR_COPY_ACCESS_KEY_ID \
    MINIO_ROOT_PASSWORD=$LAKESPACE_DR_COPY_SECRET_ACCESS_KEY \
    docker run -d --rm --publish 127.0.0.1::9000 --tmpfs /data:rw,size=1g \
    -e MINIO_ROOT_USER -e MINIO_ROOT_PASSWORD \
    --health-cmd 'curl -fsS http://localhost:9000/minio/health/live' --health-interval 1s \
    "$store_image" server /data)
ready "$copy_store"
listener=$(docker port "$copy_store" 9000/tcp)
[[ $listener =~ ^127\.0\.0\.1:[0-9]+$ ]]
export LAKESPACE_DR_COPY_ENDPOINT="http://$listener"
docker run --rm --network "container:$copy_store" -e MC_CONFIG_DIR=/tmp/mc \
    -e LAKESPACE_DR_COPY_ACCESS_KEY_ID -e LAKESPACE_DR_COPY_SECRET_ACCESS_KEY \
    -e LAKESPACE_DR_COPY_BUCKET --entrypoint /bin/sh "$client_image" -ec '
        mc alias set copy http://localhost:9000 "$LAKESPACE_DR_COPY_ACCESS_KEY_ID" "$LAKESPACE_DR_COPY_SECRET_ACCESS_KEY" >/dev/null
        mc mb --quiet "copy/$LAKESPACE_DR_COPY_BUCKET"
    '

export LAKESPACE_DR_EVIDENCE_DIR="$work"
test_phase offhost_copy::a_checkpoint_survives_host_loss_through_an_off_host_copy
jq -e '.restore_rto_ms > 0 and .copy_ms > 0 and .fetch_ms > 0' "$work/offhost-copy.json" >/dev/null
{
    echo "### W5 R13 off-host copy drill"
    echo
    echo '```json'
    cat "$work/offhost-copy.json"
    echo
    echo '```'
} >>"${GITHUB_STEP_SUMMARY:-/dev/null}"
cat "$work/offhost-copy.json"
echo "The copy store held a verified checkpoint; after host loss it was fetched, reloaded, restored VERIFIED and read natively."
