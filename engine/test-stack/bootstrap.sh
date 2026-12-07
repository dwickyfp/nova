#!/bin/sh
# Waits for Polaris, then creates the test catalog and namespaces
# (idempotent). Reads ./.env and never prints its secrets.
set -eu
cd "$(dirname "$0")"
set -a; . ./.env; set +a
API=${LAKESPACE_TEST_POLARIS_URI%/api/catalog}
CAT=$LAKESPACE_TEST_CATALOG
BUCKET=$LAKESPACE_TEST_BUCKET
i=0
until curl -fs -o /dev/null "http://127.0.0.1:28192/q/health/ready" 2>/dev/null; do
  i=$((i + 1)); [ "$i" -ge 120 ] && { echo "polaris did not become ready" >&2; exit 1; }
  sleep 2
done

TOKEN=$(curl -fsS "$API/api/catalog/v1/oauth/tokens" \
  -d grant_type=client_credentials -d client_id=root \
  --data-urlencode "client_secret=$POLARIS_ROOT_SECRET" -d scope=PRINCIPAL_ROLE:ALL |
  python3 -c 'import sys,json; print(json.load(sys.stdin)["access_token"])')
H="Authorization: Bearer $TOKEN"

code=$(curl -s -o /dev/null -w '%{http_code}' -H "$H" "$API/api/management/v1/catalogs/$CAT")
if [ "$code" != 200 ]; then
  curl -fsS -H "$H" -H 'Content-Type: application/json' "$API/api/management/v1/catalogs" -d '{
    "catalog": {
      "name": "'"$CAT"'", "type": "INTERNAL",
      "properties": {"default-base-location": "s3://'"$BUCKET"'/warehouse", "polaris.config.drop-with-purge.enabled": "true"},
      "storageConfigInfo": {
        "storageType": "S3",
        "allowedLocations": ["s3://'"$BUCKET"'/warehouse"],
        "endpoint": "'"$LAKESPACE_TEST_S3_ENDPOINT"'",
        "endpointInternal": "http://object-store:9000",
        "pathStyleAccess": true,
        "stsUnavailable": true,
        "region": "us-east-1"
      }
    }}' >/dev/null
  curl -fsS -X PUT -H "$H" -H 'Content-Type: application/json' \
    "$API/api/management/v1/catalogs/$CAT/catalog-roles/catalog_admin/grants" \
    -d '{"grant": {"type": "catalog", "privilege": "CATALOG_MANAGE_CONTENT"}}' >/dev/null
  curl -fsS -X PUT -H "$H" -H 'Content-Type: application/json' \
    "$API/api/management/v1/principal-roles/service_admin/catalog-roles/$CAT" \
    -d '{"catalogRole": {"name": "catalog_admin"}}' >/dev/null
fi
for ns in fixtures writes; do
  curl -s -o /dev/null -H "$H" -H 'Content-Type: application/json' \
    "$API/api/catalog/v1/$CAT/namespaces" -d '{"namespace": ["'"$ns"'"]}'
done
echo "polaris: catalog $CAT ready"
