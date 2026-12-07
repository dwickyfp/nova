#!/usr/bin/env bash
# Recover the entire disposable fixture warehouse with the source object store stopped.
set -euo pipefail
source "$(dirname "$0")/service-loss-common.sh"

src_store=$("${compose[@]}" ps -q object-store)
polaris=$("${compose[@]}" ps -q polaris)
init=$("${compose[@]}" ps -aq object-store-init)
[[ -n $src_store && -n $polaris && -n $init ]]
net=$(docker inspect -f '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}}{{end}}' "$src_store")
store_image=$(docker inspect -f '{{.Image}}' "$src_store")
client_image=$(docker inspect -f '{{.Image}}' "$init")
listener=$(docker port "$src_store" 9000/tcp)
[[ $listener =~ ^127\.0\.0\.1:[0-9]+$ ]]

work=$(mktemp -d "$RUNNER_TEMP/lakespace-dr-warehouse.XXXXXXXX")
export LAKESPACE_DR_CHECKPOINT_DIR="$work/checkpoint"
mkdir "$work/copy" "$work/readback"
dst_store=
stopped=false
cleanup() {
    local status=$?
    if [[ $stopped == true ]]; then
        docker stop "$polaris" >/dev/null || status=1
        if [[ -n $dst_store ]]; then docker rm -f "$dst_store" >/dev/null || status=1; fi
        docker start "$src_store" >/dev/null && ready "$src_store" &&
            docker start "$polaris" >/dev/null && ready "$polaris" || status=1
    fi
    rm -rf -- "$work"
    exit "$status"
}
trap cleanup EXIT

source "$stack/.env"
# The mirror helper receives only the fixture's warehouse storage identity.
mirror() {
    local directory=$1 access=$2 from=$3 to=$4
    POLARIS_S3_ACCESS_KEY="$POLARIS_S3_ACCESS_KEY" POLARIS_S3_SECRET_KEY="$POLARIS_S3_SECRET_KEY" \
        docker run --rm --network "$net" --user "$(id -u):$(id -g)" \
        --volume "$directory:/copy:$access" -e RC_CONFIG_DIR=/tmp/rc \
        -e POLARIS_S3_ACCESS_KEY -e POLARIS_S3_SECRET_KEY --entrypoint /bin/sh "$client_image" -ec '
            rc alias set lake http://object-store:9000 "$POLARIS_S3_ACCESS_KEY" "$POLARIS_S3_SECRET_KEY" >/dev/null
            rc mirror --no-progress --quiet "$1" "$2"
        ' sh "$from" "$to"
}
source_down() {
    [[ $(docker inspect -f '{{.State.Running}}' "$src_store") == false ]]
}

test_phase warehouse_service_loss::checkpoints_every_table_before_store_loss
warehouse="lake/$LAKE_BUCKET/warehouse"
mirror "$work/copy" rw "$warehouse/" /copy/
awk -F '\t' -v root="s3://$LAKE_BUCKET/warehouse/" '
    NF != 4 || index($2, root) != 1 || length($4) != 64 { exit 1 }
    { print $4 "  " substr($2, length(root) + 1) }
' "$LAKESPACE_DR_CHECKPOINT_DIR/inventory.tsv" >"$work/inventory.sha256"
[[ -s $work/inventory.sha256 ]]
(cd "$work/copy" && sha256sum --check --status "$work/inventory.sha256")

# Release the existing listener and clear Polaris's cached storage sessions.
stopped=true
docker stop "$polaris" "$src_store" >/dev/null
source_down
dst_store=$(RUSTFS_ACCESS_KEY="$LAKESPACE_OBJECT_STORE_ROOT_USER" \
    RUSTFS_SECRET_KEY="$LAKESPACE_OBJECT_STORE_ROOT_PASSWORD" \
    docker run -d --rm --network "$net" --network-alias object-store --publish "$listener:9000" \
    --tmpfs /data:rw,size=2g,uid=10001,gid=10001 -e RUSTFS_ACCESS_KEY -e RUSTFS_SECRET_KEY \
    -e RUSTFS_CONSOLE_ENABLE=false -e RUSTFS_REGION=us-east-1 -e RUSTFS_OBS_LOG_DIRECTORY= \
    --health-cmd 'curl -fsS http://localhost:9000/health/ready' --health-interval 1s \
    "$store_image")
ready "$dst_store"
# List buckets before running the normal bucket and storage-user bootstrap.
"${compose[@]}" run -T --rm --no-deps --entrypoint /bin/sh object-store-init -ec '
    export RC_CONFIG_DIR="$(mktemp -d)"
    rc alias set target http://object-store:9000 "$LAKESPACE_OBJECT_STORE_ROOT_USER" "$LAKESPACE_OBJECT_STORE_ROOT_PASSWORD" >/dev/null
    buckets=$(rc bucket list target --json | jq -r ".items[].key")
    test -z "$buckets"
    exec /bin/sh /object-store-init.sh
'
docker start "$polaris" >/dev/null
ready "$polaris"
source_down

tool=target/debug/lakespace-dr
rc=0
"$tool" restore --stack-dir "$stack" --checkpoint "$LAKESPACE_DR_CHECKPOINT_DIR" \
    --name warehouse_empty >"$work/empty.json" || rc=$?
[[ $rc == 2 ]]
jq -e '.status == "SAFE_HOLD" and .confirmed_snapshots == {} and
    any(.checks[]; .check == "storage reachability" and .ok == false) and
    all(.checks[]; .ok or .check == "storage reachability")' "$work/empty.json" >/dev/null
"$tool" discard --stack-dir "$stack" --name warehouse_empty >/dev/null

mirror "$work/copy" ro /copy/ "$warehouse/"
mirror "$work/readback" rw "$warehouse/" /copy/
diff -qr "$work/copy" "$work/readback"
source_down
test_phase warehouse_service_loss::verifies_both_snapshots_on_the_replacement_store
source_down
echo "The empty replacement held recovery. The full warehouse prefix matched the independent copy and native snapshot reads passed with the source object store offline."
