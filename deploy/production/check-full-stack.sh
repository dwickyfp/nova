#!/usr/bin/env bash
# Runs only on the disposable CI host. The synthetic epoch exercises startup
# after cutover, without certifying an import or publishing a real epoch.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
compose() { docker compose -p "full-stack-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}" -f "$work/compose.yaml" "$@"; }
cleanup() {
  result=$?
  compose ps -a || true
  if (( result != 0 )); then
    # Only traceback locations, exception class names and the startup checks'
    # refusals (which name a setting, never its value) enter the CI log.
    compose logs --no-color --no-log-prefix --tail 100 lakespace-web lakespace-proxy lakespace-scheduler lakespace-outbox-worker lakespace-engine-bootstrap lakespace-gateway lakespace-server |
      sed -nE '/^lakespace: /p; /^[[:space:]]*File "[/[:alnum:]_.-]+", line [0-9]+, in [[:alnum:]_<>]+$/p; s/^([[:alnum:]_.]*(Error|Exception|Mismatch|Denied|Failed))(:.*)?$/\1/p' |
      tail -80 || true
  fi
  compose down -v --remove-orphans || true
  sudo rm -rf "$work"
}
trap cleanup EXIT
epoch=$(cat /proc/sys/kernel/random/uuid)
gateway_ip=$(docker run --rm --add-host h:host-gateway alpine:3.21 sh -c "getent hosts h | cut -d' ' -f1")
schema=$(docker run --rm --network none --entrypoint python lakespace-backend:ci -c \
  'from app.core.metadata_schema import load_migrations; print(len(load_migrations()))')
sed -e 's/:__REQUIRED__/:ci/g' \
    -e 's/&public-host __REQUIRED__/\&public-host localhost/' \
    -e "s/LAKESPACE_PROXY_TLS_NAMES: __REQUIRED__,/LAKESPACE_PROXY_TLS_NAMES: localhost,$gateway_ip,/" \
    -e "s/&schema-version __REQUIRED__/\&schema-version '$schema'/" \
    -e "s/LAKESPACE_METADATA_EPOCH: __REQUIRED__/LAKESPACE_METADATA_EPOCH: $epoch/g" \
    -e "s/LAKESPACE_METADATA_BOOTSTRAP_DEPLOYMENT_ID: __REQUIRED__/LAKESPACE_METADATA_BOOTSTRAP_DEPLOYMENT_ID: $epoch/" \
    -e "s/LAKESPACE_RELEASE: __REQUIRED__/LAKESPACE_RELEASE: $GITHUB_SHA/" \
    -e "s/NOTEBOOK_PROXY_ADDRESS: __REQUIRED__/NOTEBOOK_PROXY_ADDRESS: $gateway_ip/" \
    -e "s/&metadata-database lakespace_control/\&metadata-database ${LAKESPACE_METADATA_DATABASE:-lakespace_control}/" \
    -e 's/WORKER_IMPERSONATION_USER: __REQUIRED__/WORKER_IMPERSONATION_USER: compose_check/' \
    -e 's/WORKER_IMPERSONATION_ROLE: __REQUIRED__/WORKER_IMPERSONATION_ROLE: checker/' \
    -e 's/{"users": \[\], "roles": \[\]}/{"users":[{"name":"compose_check"}],"roles":[]}/' \
    "$here/compose.yaml" > "$work/compose.yaml"
sudo sh "$here/init-secrets.sh" "$work"
sudo openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 \
  -subj /CN=localhost -addext subjectAltName=DNS:localhost \
  -keyout "$work/secrets/edge_tls_key" -out "$work/secrets/edge_tls_cert" 2>/dev/null
openssl rand -hex 32 | sudo tee "$work/secrets/worker_impersonation_password" >/dev/null

compose up lakespace-config --exit-code-from lakespace-config
compose up -d --wait lakespace-metadata-db
compose run --rm lakespace-metadata-migrate
compose exec -T lakespace-metadata-db sh -ec \
  'export PGPASSWORD=$(cat /run/secrets/metadata_admin_password); exec psql -U lakespace_control_admin -d "$POSTGRES_DB" -v ON_ERROR_STOP=1' <<SQL
UPDATE lakespace_meta.deployment_state SET metadata_epoch='$epoch', maintenance=false;
-- The policy store alone grants roles (W5 R2): the policy file names the
-- check's identity and the store holds its role, written before the gateway
-- starts, as a fixture (triggers off, so no audit event or principal).
SET session_replication_role=replica;
INSERT INTO lakespace_meta.lakespace_roles (role_name,created_by,updated_by)
VALUES ('checker','compose-check','compose-check');
INSERT INTO lakespace_meta.lakespace_users (user_name,default_role,locked,created_by,updated_by)
VALUES ('compose_check','checker',false,'compose-check','compose-check');
INSERT INTO lakespace_meta.lakespace_user_roles (user_name,role_name,granted_by)
VALUES ('compose_check','checker','compose-check');
SET session_replication_role=origin;
SQL
compose up -d --wait --wait-timeout 600
curl -fsS --cacert "$work/secrets/edge_tls_cert" https://localhost/ >/dev/null
# lakespace-server forwards the API and keeps internal routes private.
# Without a session the web role refuses with its own JSON 401.
status=$(curl -sS -o /dev/null -w '%{http_code}' --cacert "$work/secrets/edge_tls_cert" \
  https://localhost/api/v1/system/info)
[[ $status == 401 ]] || { echo "the API answered $status through the edge" >&2; exit 1; }
status=$(curl -sS -o /dev/null -w '%{http_code}' --cacert "$work/secrets/edge_tls_cert" \
  https://localhost/api/v1/internal/llm/functions/complete)
[[ $status == 404 ]] || { echo "internal route answered $status through the edge" >&2; exit 1; }
# Check the app's structured refusal too. An unrelated HTTP 404 maps to
# the same gateway status and would otherwise make the SQL probe ambiguous.
body='{"user":"compose_check","role":"checker","query_id":"smoke","rows":[["startup check"]]}'
compose exec -T lakespace-gateway sh -ec '
  { printf "X-LakeSpace-Internal-Token: "; cat /run/secrets/gateway_internal_token; } |
    curl -sS --max-time 15 --header @- --json "$1" \
      http://lakespace-web:8000/api/v1/internal/llm/functions/complete
' sh "$body" | python3 -c 'import json,sys; assert json.load(sys.stdin)["error"]["message"] == "The AI function has no model configured"'
# An empty registry must answer with the gateway's mapped no-model error.
# This exercises registration, TLS login, caller identity, peer and token.
compose exec -T lakespace-web python - <<'PY'
from pathlib import Path
from app.sql_frontend.engine.assertion import load_assertion_key, sign_assertion
from app.sql_frontend.engine.gateway import GatewayClient, GatewayFailure
key = load_assertion_key(Path("/run/secrets/assertion_signing_key").read_text().strip(), "lakespace-app-1")
client = GatewayClient("grpc+tls://lakespace-gateway:32010", tls_root_certs=Path("/lakespace-engine/tls/ca.crt").read_bytes())
with client.open_session(sign_assertion(key, principal="compose_check", role="checker", security_context_version=1, session="compose-ci")) as session:
    try:
        list(session.query("SELECT AI_COMPLETE('startup check')").batches)
    except GatewayFailure as error:
        # The gateway names the function and repeats the app's refusal.
        if "AI_COMPLETE is not set up: The AI function has no model configured" not in str(error):
            raise
    else:
        raise AssertionError("empty registry unexpectedly returned a model response")
PY
