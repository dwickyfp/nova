#!/bin/sh
# Creates the secret files deploy/production/compose.yaml reads, in
# <deployment directory>/secrets, each owned by the one container user that
# reads it and readable by nobody else. Random values come from openssl.
#
#   sudo sh init-secrets.sh /srv/lakespace
#
# It never prints a secret and never replaces a file that exists, so running
# it again only adds what is missing. Values that only the owner can supply
# (the public TLS certificate and the worker account's password) are written
# as __REQUIRED__, and the services that read them refuse to start until the
# owner replaces them. deploy/production/README.md lists every file.
set -eu

[ "$#" -eq 1 ] || { echo "usage: init-secrets.sh <deployment directory>" >&2; exit 64; }
[ "$(id -u)" -eq 0 ] || { echo "init-secrets.sh: run as root, to give each file to its container user" >&2; exit 77; }
command -v openssl >/dev/null || { echo "init-secrets.sh: OpenSSL 1.1.1 or later is required" >&2; exit 69; }

dir="$1/secrets"
umask 077
mkdir -p "$dir"
chmod 0711 "$dir"

# Container users (compose.yaml): the app, the engine gateway, Polaris,
# the object store (RustFS), the edge nginx; 0 for services that start as root.
APP=10001 GATEWAY=10010 POLARIS=10020 LAKE=10001 EDGE=101 ROOT=0

before=$(ls "$dir" | wc -l)
# put NAME OWNER MODE: the value comes on standard input.
put() {
  if [ -e "$dir/$1" ]; then
    cat >/dev/null
    return
  fi
  cat >"$dir/$1.tmp"
  if [ ! -s "$dir/$1.tmp" ]; then
    rm -f "$dir/$1.tmp"
    echo "init-secrets.sh: could not generate $1" >&2
    exit 70
  fi
  chown "$2:$2" "$dir/$1.tmp"
  chmod "$3" "$dir/$1.tmp"
  mv "$dir/$1.tmp" "$dir/$1"
}
password() { openssl rand -hex 24; }
# Reads an existing secret, so related files stay consistent on a rerun.
value() { cat "$dir/$1"; }

for name in redis_password metadata_admin_password catalog_db_admin_password \
            engine_db_owner_password engine_db_app_password; do
  password | put "$name" "$ROOT" 600
done
for name in polaris_owner_password polaris_app_password polaris_root_secret \
            polaris_token_key polaris_s3_secret_key; do
  password | put "$name" "$POLARIS" 600
done
password | put lake_root_password "$LAKE" 600
# MinIO ran as 1000: an existing file moves to the object store's user.
chown "$LAKE:$LAKE" "$dir/lake_root_password"
if [ -e "$dir/gateway_internal_token" ]; then
  cat "$dir/gateway_internal_token" | put web_internal_token "$APP" 600
else
  password | put web_internal_token "$APP" 600
  cat "$dir/web_internal_token" | put gateway_internal_token "$GATEWAY" 600
fi
cmp -s "$dir/web_internal_token" "$dir/gateway_internal_token" || {
  echo "internal token copies differ" >&2
  exit 78
}
password | put stage_vendor_secret_key "$GATEWAY" 600

openssl rand -hex 32 | put app_secret_key "$APP" 600
openssl rand 32 | openssl base64 -A | tr '+/' '-_' | put app_fernet_key "$APP" 600
# The identity assertion key: the standard base64 of the Ed25519 seed, the
# last 32 bytes of the PKCS#8 key (OpenSSL 1.1.1 or later).
if [ ! -e "$dir/assertion_signing_key" ]; then
  key=$(mktemp)
  openssl genpkey -algorithm ed25519 -outform DER -out "$key"
  tail -c 32 "$key" | openssl base64 -A | put assertion_signing_key "$APP" 600
  rm -f "$key"
fi
password | put app_s3_secret_key "$APP" 600
password | put opensandbox_api_key "$APP" 600
printf 'redis://:%s@lakespace-redis:6379/0' "$(value redis_password)" | put app_redis_url "$APP" 600

# The metadata database's name: the LAKESPACE_METADATA_DATABASE setting of
# the deployment's compose.yaml, read here so the connection strings match it.
database=lakespace_control
if [ -f "$1/compose.yaml" ]; then
  named=$(sed -n 's/^ *LAKESPACE_METADATA_DATABASE: *&metadata-database *\([a-z_][a-z0-9_]*\) *$/\1/p' "$1/compose.yaml")
  [ -n "$named" ] && database=$named
fi

# The metadata logins (PG_BOOTSTRAP.md): one JSON map for the bootstrap and
# one file per workload holding only that workload's password.
WORKLOADS="web query proxy agent scheduler task ingestion ml notebook automation maintenance outbox"
# A deployment created before the logins were named lakespace_meta_* keeps its
# passwords under the new names; the metadata bootstrap renames the roles.
legacy_logins() {  # file owner
  [ -e "$dir/$1" ] && grep -q 'nova_meta_' "$dir/$1" || return 0  # rebrand-r7a: keep, rebrand-r8d: keep, rebrand-r8: keep
  sed 's/nova_meta_/lakespace_meta_/g' "$dir/$1" >"$dir/$1.tmp"  # rebrand-r7a: keep, rebrand-r8d: keep, rebrand-r8: keep
  chown "$2:$2" "$dir/$1.tmp"
  chmod 600 "$dir/$1.tmp"
  mv "$dir/$1.tmp" "$dir/$1"
  echo "init-secrets.sh: renamed the metadata logins in $1"
}
legacy_logins metadata_role_passwords "$APP"
legacy_logins metadata_migrator_dsn "$APP"
legacy_logins metadata_policy_store_dsn "$ROOT"
for workload in $WORKLOADS; do
  legacy_logins "metadata_login_$workload" "$APP"
done
if [ ! -e "$dir/metadata_role_passwords" ]; then
  json="{\"lakespace_meta_migrator\": \"$(password)\", \"lakespace_meta_readonly\": \"$(password)\", \"lakespace_meta_backup\": \"$(password)\""
  for workload in $WORKLOADS; do
    json="$json, \"lakespace_meta_$workload\": \"$(password)\""
  done
  json="$json, \"lakespace_meta_engine\": \"$(password)\""
  printf '%s}' "$json" | put metadata_role_passwords "$APP" 600
fi
# A deployment created before the engine gateway had its own login (metadata
# 0080) gains that login's password; every other password stays as it is.
if ! grep -q '"lakespace_meta_engine"' "$dir/metadata_role_passwords"; then
  existing=$(value metadata_role_passwords)
  printf '%s, "lakespace_meta_engine": "%s"}' "${existing%\}}" "$(password)" \
    >"$dir/metadata_role_passwords.tmp"
  chown "$APP:$APP" "$dir/metadata_role_passwords.tmp"
  chmod 600 "$dir/metadata_role_passwords.tmp"
  mv "$dir/metadata_role_passwords.tmp" "$dir/metadata_role_passwords"
  echo "init-secrets.sh: added the lakespace_meta_engine login to metadata_role_passwords"
fi
login() {  # the password of one login, from the JSON map
  value metadata_role_passwords | tr ',' '\n' | sed -n "s/.*\"$1\": \"\([0-9a-f]*\)\".*/\1/p"
}
for workload in $WORKLOADS; do
  printf '{"lakespace_meta_%s": "%s"}' "$workload" "$(login "lakespace_meta_$workload")" \
    | put "metadata_login_$workload" "$APP" 600
done
dsn() {  # user password
  printf 'host=lakespace-metadata-db port=5432 dbname=%s user=%s password=%s sslmode=verify-full sslrootcert=/run/secrets/metadata_tls_ca' "$database" "$1" "$2"
}
dsn lakespace_control_admin "$(value metadata_admin_password)" | put metadata_bootstrap_dsn "$APP" 600
dsn lakespace_meta_migrator "$(login lakespace_meta_migrator)" | put metadata_migrator_dsn "$APP" 600
# The engine gateway's policy-store login; lakespace-engine-bootstrap (root)
# writes it into the gateway's configuration.
dsn lakespace_meta_engine "$(login lakespace_meta_engine)" | put metadata_policy_store_dsn "$ROOT" 600

# TLS for the metadata database: a CA whose key is discarded after signing the
# server certificate for lakespace-metadata-db.
if [ ! -e "$dir/metadata_tls_ca" ]; then
  work=$(mktemp -d)
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 825 \
    -subj "/CN=LakeSpace metadata CA" -keyout "$work/ca.key" -out "$work/ca.crt" 2>/dev/null
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
    -subj "/CN=lakespace-metadata-db" -keyout "$work/server.key" -out "$work/server.csr" 2>/dev/null
  printf 'subjectAltName=DNS:lakespace-metadata-db\nextendedKeyUsage=serverAuth\n' >"$work/ext"
  openssl x509 -req -in "$work/server.csr" -CA "$work/ca.crt" -CAkey "$work/ca.key" \
    -CAcreateserial -days 397 -extfile "$work/ext" -out "$work/server.crt" 2>/dev/null
  put metadata_tls_cert "$ROOT" 644 <"$work/server.crt"
  put metadata_tls_key "$ROOT" 600 <"$work/server.key"
  put metadata_tls_ca "$APP" 644 <"$work/ca.crt"
  rm -rf "$work"
fi

# Supplied by the owner.
echo __REQUIRED__ | put edge_tls_cert "$EDGE" 644
echo __REQUIRED__ | put edge_tls_key "$EDGE" 600
echo __REQUIRED__ | put worker_impersonation_password "$APP" 600

echo "init-secrets.sh: $(($(ls "$dir" | wc -l) - before)) file(s) created in $dir"
for name in edge_tls_cert edge_tls_key worker_impersonation_password; do
  if grep -q __REQUIRED__ "$dir/$name"; then
    echo "init-secrets.sh: replace $dir/$name (README: secrets the owner supplies)"
  fi
done
