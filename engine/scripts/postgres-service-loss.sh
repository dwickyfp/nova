#!/usr/bin/env bash
# Runs before the other catalog-stack tests on their disposable GitHub runner.
set -euo pipefail
umask 077
if [[ ${GITHUB_ACTIONS:-} != true || ${GITHUB_JOB:-} != engine-stack || ${RUNNER_ENVIRONMENT:-} != github-hosted ]]; then
    echo "This drill requires the disposable GitHub-hosted engine-stack job." >&2
    exit 1
fi
cd "$GITHUB_WORKSPACE/engine"
stack=$PWD/catalog-stack
unset NOVA_ENGINE_CATALOG_STACK_DIR NOVA_ENGINE_DB_NAME
compose=(docker compose --project-directory "$stack" -f "$stack/compose.yaml")

docker compose ls
docker ps --format '{{.Names}} {{.Ports}}'
src_pg=$("${compose[@]}" ps -q catalog-db)
src_polaris=$("${compose[@]}" ps -q polaris)
[[ -n $src_pg && -n $src_polaris ]]
net=$(docker inspect -f '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}}{{end}}' "$src_pg")
image=$(docker inspect -f '{{.Image}}' "$src_pg")
db_name="nova-dr-pg-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
export NOVA_DR_CHECKPOINT_DIR
NOVA_DR_CHECKPOINT_DIR=$(mktemp -d "$RUNNER_TEMP/nova-dr-service-loss.XXXXXXXX")
dst_pg=
dst_polaris=
stopped=false

ready() {
    for _ in {1..90}; do
        if [[ $(docker inspect -f '{{.State.Health.Status}}' "$1") == healthy ]]; then return 0; fi
        sleep 1
    done
    echo "Timed out waiting for container health" >&2
    return 1
}
cleanup() {
    local status=$?
    if [[ -n $dst_polaris ]]; then docker rm -f "$dst_polaris" >/dev/null || status=1; fi
    if [[ -n $dst_pg ]]; then docker rm -f "$dst_pg" >/dev/null || status=1; fi
    if [[ $stopped == true ]]; then
        docker start "$src_pg" >/dev/null && ready "$src_pg" &&
            docker start "$src_polaris" >/dev/null && ready "$src_polaris" || status=1
    fi
    rm -rf -- "$NOVA_DR_CHECKPOINT_DIR"
    exit "$status"
}
trap cleanup EXIT
psql_admin() {
    docker exec -i "$1" psql -XqAt -v ON_ERROR_STOP=1 -U catalog_admin -d postgres -c "$2"
}
assert_source_down() {
    for id in "$src_pg" "$src_polaris"; do
        [[ $(docker inspect -f '{{.State.Running}}' "$id") == false ]]
    done
}
test_phase() {
    local name="postgres_service_loss::$1" output rc=0
    output=$(cargo test -p nova-dr --test it --locked -- --ignored --exact "$name" --format pretty --color never) || rc=$?
    printf '%s\n' "$output"
    if (( rc != 0 )); then return "$rc"; fi
    if ! grep -Fxq "test $name ... ok" <<<"$output" ||
        ! grep -q '^test result: ok\. 1 passed; 0 failed; 0 ignored;' <<<"$output"; then
        echo "Expected exactly one passing test named $name" >&2
        return 1
    fi
}

test_phase checkpoints_orders_before_postgres_loss
system_id='SELECT system_identifier FROM pg_control_system()'
original_id=$(psql_admin "$src_pg" "$system_id")
[[ $original_id =~ ^[0-9]+$ ]]
stopped=true
docker stop "$src_polaris" "$src_pg" >/dev/null
assert_source_down

# Reuse the fixture's pinned PG image and login bootstrap. Only the new
# container's tmpfs holds PGDATA. The cluster starts without either dump.
source "$stack/.env"
dst_pg=$(POSTGRES_PASSWORD="$CATALOG_DB_ADMIN_PASSWORD" \
    POLARIS_OWNER_PASSWORD="$POLARIS_OWNER_PASSWORD" POLARIS_APP_PASSWORD="$POLARIS_APP_PASSWORD" \
    docker run --detach --rm --name "$db_name" --network "$net" \
    --tmpfs /var/lib/postgresql/data:rw,size=512m \
    --mount "type=bind,src=$stack/db-init.sh,dst=/docker-entrypoint-initdb.d/10-polaris.sh,readonly" \
    -e POSTGRES_DB=polaris -e POSTGRES_USER=catalog_admin -e POSTGRES_PASSWORD \
    -e POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 -e POLARIS_OWNER_PASSWORD -e POLARIS_APP_PASSWORD \
    --health-cmd 'pg_isready -h 127.0.0.1 -U catalog_admin -d polaris' --health-interval 1s "$image")
ready "$dst_pg"
replacement_id=$(psql_admin "$dst_pg" "$system_id")
[[ $replacement_id =~ ^[0-9]+$ && $replacement_id != "$original_id" ]]
[[ $(psql_admin "$dst_pg" "SELECT count(*) FROM pg_database WHERE datname LIKE 'nova_%'") == 0 ]]
[[ $(docker exec "$dst_pg" psql -XAt -U catalog_admin -d polaris -c \
    "SELECT count(*) FROM pg_tables WHERE schemaname='polaris_schema'") == 0 ]]

# Logical database dumps need their cluster-wide roles. The owner and app
# names match catalog-stack/bootstrap.sh. No engine migrations run here.
export NOVA_ENGINE_DB_APP_PASSWORD NOVA_ENGINE_DB_OWNER_PASSWORD
docker exec -i -e NOVA_ENGINE_DB_OWNER_PASSWORD -e NOVA_ENGINE_DB_APP_PASSWORD "$dst_pg" \
    psql -Xq -v ON_ERROR_STOP=1 -U catalog_admin -d postgres <<'SQL'
\getenv owner_pw NOVA_ENGINE_DB_OWNER_PASSWORD
\getenv app_pw NOVA_ENGINE_DB_APP_PASSWORD
CREATE ROLE nova_engine_owner LOGIN PASSWORD :'owner_pw';
CREATE ROLE nova_engine_app LOGIN PASSWORD :'app_pw';
SQL
export -n NOVA_ENGINE_DB_OWNER_PASSWORD NOVA_ENGINE_DB_APP_PASSWORD

# Restore checks the file digests before loading the databases. With the
# source down, it must hold until a catalog can vend storage credentials.
tool=target/debug/nova-dr
report="$NOVA_DR_CHECKPOINT_DIR/offline.json"
rc=0
"$tool" restore --stack-dir "$stack" --container "$dst_pg" \
    --checkpoint "$NOVA_DR_CHECKPOINT_DIR" --name offline >"$report" || rc=$?
[[ $rc == 2 ]]
jq -e '.status == "SAFE_HOLD" and .databases.catalog == "nova_dr_offline_polaris"
    and any(.checks[]; .check == "storage reachability" and .ok == false)
    and all(.checks[]; .ok or .check == "storage reachability" or .check == "catalog reader access")
    and .confirmed_snapshots == {}' "$report" >/dev/null

# Authenticate the engine app against the restored engine DB and find the
# two committed writes for this fixture. The source port is still offline.
fixture=$(jq -er '.catalog.tables[0].name' "$NOVA_DR_CHECKPOINT_DIR/manifest.json")
app_psql=(docker exec -i -e PGPASSWORD "$dst_pg" psql -XwqAt -h 127.0.0.1
    -U nova_engine_app -d nova_dr_offline_engine -v ON_ERROR_STOP=1)
rc=0
refusal=$(PGPASSWORD=invalid-drill-password "${app_psql[@]}" -c 'SELECT 1' 2>&1) || rc=$?
if [[ $rc != 2 || $refusal != *'password authentication failed for user "nova_engine_app"'* ]]; then
    echo "Expected PostgreSQL to reject the incorrect engine app password" >&2
    exit 1
fi
commits=$(PGPASSWORD="$NOVA_ENGINE_DB_APP_PASSWORD" "${app_psql[@]}" -v fixture="$fixture" <<'SQL'
SELECT count(*) FROM nova_engine.write_intents WHERE table_name = :'fixture' AND state = 'DONE';
SQL
)
[[ $commits == 2 ]]
echo "Independent PG17 cluster restored both dumps. The offline catalog held verification. SCRAM rejected the incorrect app password and the authenticated engine app read both committed intents."

# The new server uses the original listener and MinIO endpoint. Its only
# metadata connection points to the catalog just restored on the new PG.
dst_polaris=$("${compose[@]}" run --rm -d --no-deps --service-ports \
    -e "QUARKUS_DATASOURCE_JDBC_URL=jdbc:postgresql://$db_name:5432/nova_dr_offline_polaris?currentSchema=polaris_schema" polaris)
ready "$dst_polaris"
assert_source_down
export NOVA_DR_RECOVERY_CONTAINER="$dst_pg"
test_phase verifies_backup_and_reads_orders_through_the_restored_catalog
[[ $(psql_admin "$dst_pg" "SELECT count(*) > 0 FROM pg_stat_activity WHERE datname='nova_dr_offline_polaris' AND usename='polaris_app'") == t ]]
assert_source_down
