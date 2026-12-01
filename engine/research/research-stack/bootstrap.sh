#!/bin/sh
# Creates the `nova_research` catalog in Polaris (idempotent). Reads secrets
# from ./.env and never prints them.
set -eu
cd "$(dirname "$0")"
set -a; . ./.env; set +a
API=http://127.0.0.1:28181
CAT=nova_research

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
      "properties": {"default-base-location": "s3://nova-research/warehouse", "polaris.config.drop-with-purge.enabled": "true"},
      "storageConfigInfo": {
        "storageType": "S3",
        "allowedLocations": ["s3://nova-research/warehouse"],
        "endpoint": "http://127.0.0.1:29100",
        "endpointInternal": "http://minio:9000",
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
for ns in fixtures writes tpch; do
  curl -s -o /dev/null -H "$H" -H 'Content-Type: application/json' \
    "$API/api/catalog/v1/$CAT/namespaces" -d '{"namespace": ["'"$ns"'"]}'
done
echo "polaris: catalog $CAT ready"
