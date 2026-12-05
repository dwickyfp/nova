# Shared by the disposable GitHub engine-stack service-loss drills.
umask 077
if [[ ${GITHUB_ACTIONS:-} != true || ${GITHUB_JOB:-} != engine-stack || ${RUNNER_ENVIRONMENT:-} != github-hosted ]]; then
    echo "This drill requires the disposable GitHub-hosted engine-stack job." >&2
    exit 1
fi
cd "$GITHUB_WORKSPACE/engine"
stack=$PWD/catalog-stack
unset LAKESPACE_ENGINE_CATALOG_STACK_DIR LAKESPACE_ENGINE_DB_NAME
compose=(docker compose --project-directory "$stack" -f "$stack/compose.yaml")

docker compose ls
docker ps --format '{{.Names}} {{.Ports}}'
ready() {
    for _ in {1..90}; do
        if [[ $(docker inspect -f '{{.State.Health.Status}}' "$1") == healthy ]]; then return 0; fi
        sleep 1
    done
    echo "Timed out waiting for container health" >&2
    return 1
}
test_phase() {
    local name="$1" output rc=0
    output=$(cargo test -p lakespace-dr --test it --locked -- --ignored --exact "$name" --format pretty --color never) || rc=$?
    printf '%s\n' "$output"
    if (( rc != 0 )); then return "$rc"; fi
    if ! grep -Fxq "test $name ... ok" <<<"$output" ||
        ! grep -q '^test result: ok\. 1 passed; 0 failed; 0 ignored;' <<<"$output"; then
        echo "Expected exactly one passing test named $name" >&2
        return 1
    fi
}
