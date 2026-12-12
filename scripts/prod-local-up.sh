#!/usr/bin/env bash
# Runs the production Compose (deploy/production/compose.yaml) on this
# machine, with every value an owner would supply generated locally.
#
#   scripts/prod-local-up.sh up        init, load or build images, start, wait, check
#   scripts/prod-local-up.sh upgrade   new images in place: keeps every volume and the
#                                      admin password; migrates, reruns the bootstraps
#   scripts/prod-local-up.sh status    the services and their health
#   scripts/prod-local-up.sh check     the local full-stack check
#   scripts/prod-local-up.sh stop      stop every container; data stays
#   scripts/prod-local-up.sh start     start the stopped stack again
#   scripts/prod-local-up.sh destroy --yes   remove the containers AND their volumes
#   scripts/prod-local-up.sh restore-secrets put back secrets/ from an interrupted upgrade
#
# up and upgrade refuse images built from another commit than this script
# when the images' build inputs differ between the two (see
# check_image_commit); --allow-image-commit-mismatch runs them anyway.
#
# The deployment lives outside Git, in $LAKESPACE_LOCAL_DIR (default
# ~/.local/share/lakespace/prod-local, mode 700): the rendered compose.yaml,
# secrets/ (from deploy/production/init-secrets.sh), a local CA for the
# self-signed edge certificate, local.state (the epoch, deployment ID, image
# tag and metadata database name) and admin-password (the first
# administrator's password).
# Nothing is ever printed from secrets/.
#
# Images come from a release, LAKESPACE_VERSION=vX.Y.Z (see RELEASING.md: the
# four images of that version are pulled from ghcr.io), or from a run of the
# Release images workflow (.github/workflows/
# images.yml) for this machine's architecture: LAKESPACE_IMAGES_RUN=<run id>,
# or the newest successful run on main (LAKESPACE_IMAGES_BRANCH). Each is
# pulled from ghcr.io/<owner>/lakespace-<image>:<commit> (public; only
# changed layers download), else loaded from
# the run's artifact. --build builds them
# locally with BuildKit instead (the gateway is a release Rust build: slow,
# and its build cache needs several GiB; it is pruned after each build).
#
# Settings (environment): LAKESPACE_LOCAL_HOST (lakespace.localhost),
# LAKESPACE_LOCAL_HTTPS_PORT (8443), LAKESPACE_LOCAL_ADMIN (admin),
# LAKESPACE_LOCAL_MIN_FREE_GIB (10: refuse to load or build below this).
# LAKESPACE_LOCAL_CARGO_JOBS (parallel rustc jobs for the gateway image; 1 when
# Docker has under 12 GiB of memory, otherwise one per CPU).
set -euo pipefail

repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
dir=${LAKESPACE_LOCAL_DIR:-$HOME/.local/share/lakespace/prod-local}
host=${LAKESPACE_LOCAL_HOST:-lakespace.localhost}
https_port=${LAKESPACE_LOCAL_HTTPS_PORT:-8443}
admin=${LAKESPACE_LOCAL_ADMIN:-admin}
min_free_gib=${LAKESPACE_LOCAL_MIN_FREE_GIB:-10}
worker=lakespace_worker
project=lakespace
helper=alpine:3.21
images="backend frontend gateway notebook-runtime"

say() { printf 'prod-local: %s\n' "$*" >&2; }
die() { say "$*"; exit 1; }
compose() { docker compose -p "$project" --project-directory "$dir" -f "$dir/compose.yaml" "$@"; }

free_gib() {  # free space on the volume that holds Docker's disk
  df -k "${HOME}" | awk 'NR==2 {printf "%d", $4 / 1048576}'
}
need_space() {  # GiB the next step may take at its peak
  local free; free=$(free_gib)
  (( free - $1 >= min_free_gib )) ||
    die "stopping: $free GiB free, the next step may take $1 GiB, and the floor is $min_free_gib GiB"
}
state() { sed -n "s/^$1=//p" "$dir/local.state" 2>/dev/null; }
set_state() {
  { grep -v "^$1=" "$dir/local.state" 2>/dev/null || true; echo "$1=$2"; } >"$dir/local.state.tmp"
  mv "$dir/local.state.tmp" "$dir/local.state"
}
arch() { case $(docker info --format '{{.Architecture}}') in aarch64|arm64) echo arm64 ;; *) echo amd64 ;; esac; }

# ── images ────────────────────────────────────────────────────────────

have_images() {
  local image
  for image in $images; do docker image inspect "lakespace-$image:$1" >/dev/null 2>&1 || return 1; done
}

# One artifact's zip, resumed across stalls: `gh run download` can hang with
# nothing written on a slow link, and a fresh signed URL lasts only minutes.
download_artifact() {
  local run=$1 name=$2 out=$3 repo_name id url attempt
  repo_name=$(gh repo view --json nameWithOwner -q .nameWithOwner)
  id=$(gh api "repos/$repo_name/actions/runs/$run/artifacts" \
    -q ".artifacts[] | select(.name == \"$name\") | .id")
  [[ -n $id ]] || die "run $run has no artifact $name"
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    url=$(curl -fsS -o /dev/null -w '%{redirect_url}' -H "Authorization: Bearer $(gh auth token)" \
      "https://api.github.com/repos/$repo_name/actions/artifacts/$id/zip") || url=
    [[ -n $url ]] && curl -fsSL -C - --speed-limit 10000 --speed-time 60 -o "$out" "$url" && return
    say "download of $name stalled; resuming (attempt $attempt)"
  done
  die "could not download $name from run $run"
}

# A release: every image carries the version tag on the registry. Locally they
# are tagged with their commit (from the image's revision label), like the
# images of a run, so check_image_commit and the rollback see one name.
load_release() {
  local version=$1 registry image remote sha="" commit
  [[ $version =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "LAKESPACE_VERSION is vMAJOR.MINOR.PATCH, not $version"
  registry=ghcr.io/$(gh repo view --json owner -q .owner.login | tr '[:upper:]' '[:lower:]')
  for image in $images; do
    remote="$registry/lakespace-$image:$version"
    case $image in backend|notebook-runtime) need_space 3 ;; *) need_space 1 ;; esac
    docker pull -q "$remote" >/dev/null || die "cannot pull $remote (is $version released? see the repository's Releases)"
    commit=$(docker image inspect -f '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$remote")
    [[ -n $commit ]] || die "$remote carries no revision label"
    [[ -z $sha || $sha == "$commit" ]] || die "the images of $version come from different commits"
    sha=$commit
    docker tag "$remote" "lakespace-$image:${sha:0:12}"
    docker rmi "$remote" >/dev/null
    say "pulled lakespace-$image $version (${sha:0:12}, $(arch)) from $registry"
  done
  set_state TAG "${sha:0:12}"
  set_state VERSION "$version"
}

load_images() {
  local run=${LAKESPACE_IMAGES_RUN:-} sha tag image tmp
  if [[ -n ${LAKESPACE_VERSION:-} ]]; then
    [[ -z $run ]] || die "set LAKESPACE_VERSION or LAKESPACE_IMAGES_RUN, not both"
    load_release "$LAKESPACE_VERSION"
    return
  fi
  if [[ -z $run ]]; then
    run=$(gh run list -R "$(gh repo view --json nameWithOwner -q .nameWithOwner)" \
      --workflow images.yml --branch "${LAKESPACE_IMAGES_BRANCH:-main}" \
      --status success --limit 1 --json databaseId -q '.[0].databaseId')
    [[ -n $run ]] || die "no successful Release images run on ${LAKESPACE_IMAGES_BRANCH:-main}; set LAKESPACE_IMAGES_RUN or use --build"
  fi
  sha=$(gh run view "$run" --json headSha -q .headSha)
  tag=${sha:0:12}
  if have_images "$tag"; then set_state TAG "$tag"; return; fi
  tmp=$(mktemp -d)
  # The trap clears itself: a RETURN trap stays set and would fire again
  # when the caller returns, after $tmp is gone ("tmp: unbound variable").
  trap 'rm -rf "$tmp"; trap - RETURN' RETURN
  local registry
  registry=ghcr.io/$(gh repo view --json owner -q .owner.login | tr '[:upper:]' '[:lower:]')
  for image in $images; do
    docker image inspect "lakespace-$image:$tag" >/dev/null 2>&1 && continue
    # Peak: the compressed download plus the loaded image.
    case $image in backend|notebook-runtime) need_space 3 ;; *) need_space 1 ;; esac
    # The registry sends only the layers this machine lacks. When the pull
    # fails (no network to ghcr.io, or a run from before the registry
    # push), the run's artifact is loaded instead.
    if docker pull -q "$registry/lakespace-$image:$tag" >/dev/null 2>&1; then
      docker tag "$registry/lakespace-$image:$tag" "lakespace-$image:$tag"
      docker rmi "$registry/lakespace-$image:$tag" >/dev/null
      say "pulled lakespace-$image:$tag ($(arch)) from $registry"
      continue
    fi
    say "loading lakespace-$image:$tag ($(arch)) from run $run"
    download_artifact "$run" "lakespace-$image-$(arch)" "$tmp/$image.zip"
    unzip -p "$tmp/$image.zip" "lakespace-$image.tar.gz" | gunzip -c | docker load -q
    rm -f "$tmp/$image.zip"
  done
  set_state TAG "$tag"
}

build_images() {
  local tag image revision
  tag=$(git -C "$repo" rev-parse --short=12 HEAD)
  revision="org.opencontainers.image.revision=$(git -C "$repo" rev-parse HEAD)"
  for image in $images; do
    docker image inspect "lakespace-$image:$tag" >/dev/null 2>&1 && continue
    case $image in
      gateway) need_space 9 ;;
      backend|notebook-runtime) need_space 5 ;;
      *) need_space 3 ;;
    esac
    say "building lakespace-$image:$tag"
    if [[ $image == notebook-runtime ]]; then
      DOCKER_BUILDKIT=1 docker build --label "$revision" -t "lakespace-$image:$tag" \
        "$repo/docker/notebook-runtime"
    else
      local file=docker/$image.Dockerfile
      local args=()
      if [[ $image == gateway ]]; then
        file=docker/lakespace-gateway.Dockerfile
        # Under 12 GiB of Docker memory, compile one crate at a time: two of
        # the largest at once run out of memory (LAKESPACE_LOCAL_CARGO_JOBS
        # overrides; empty means one job per CPU).
        local jobs=${LAKESPACE_LOCAL_CARGO_JOBS-}
        if [[ -z ${LAKESPACE_LOCAL_CARGO_JOBS+set} ]] &&
          (( $(docker info --format '{{.MemTotal}}') < 12 * 1024 ** 3 )); then
          jobs=1
        fi
        [[ -n $jobs ]] && args+=(--build-arg "LAKESPACE_CARGO_JOBS=$jobs")
      fi
      DOCKER_BUILDKIT=1 docker build ${args[@]+"${args[@]}"} --label "$revision" -f "$repo/$file" \
        -t "lakespace-$image:$tag" "$repo"
    fi
    docker builder prune --force >/dev/null
    docker image prune --force >/dev/null
  done
  set_state TAG "$tag"
}

# ── secrets and the rendered file ─────────────────────────────────────

# The metadata database's name, kept for the life of the deployment: a new
# install creates lakespace_control; a stack whose metadata volume predates
# the setting keeps nova_control. An upgrade never renames or drops it.  rebrand-r7: keep, rebrand-r8d: keep
metadata_database() {
  local name
  name=$(state LAKESPACE_METADATA_DATABASE)
  if [[ -z $name ]]; then
    if docker volume inspect "${project}_metadata_db" >/dev/null 2>&1; then
      name=nova_control  # rebrand-r7: keep, rebrand-r8d: keep
    else
      name=lakespace_control
    fi
    set_state LAKESPACE_METADATA_DATABASE "$name"
  fi
  printf '%s' "$name"
}

# The Polaris realm, kept for the life of the deployment: a new install
# creates lakespace; a stack whose catalog volume predates the setting keeps
# its earlier realm. Polaris cannot rename a realm.
polaris_realm() {
  local name
  name=$(state LAKESPACE_POLARIS_REALM)
  if [[ -z $name ]]; then
    if docker volume inspect "${project}_catalog_db" >/dev/null 2>&1; then
      name=nova  # rebrand-r7c: keep, rebrand-r8d: keep, rebrand-r8: keep
    else
      name=lakespace
    fi
    set_state LAKESPACE_POLARIS_REALM "$name"
  fi
  printf '%s' "$name"
}

init_secrets() {
  # As root in a throwaway container: init-secrets.sh gives each file to its
  # container user, which the host user cannot do. It never replaces a file.
  docker run --rm --network bridge -e HOST="$host" \
    -v "$dir:/deploy" -v "$repo/deploy/production/init-secrets.sh:/init-secrets.sh:ro" \
    "$helper" sh -euc '
      apk add -q --no-cache openssl >/dev/null
      sh /init-secrets.sh /deploy
      s=/deploy/secrets ca=/deploy/local-ca
      # The local CA, kept for the next certificate and for the browser trust.
      if [ ! -e "$ca/ca.crt" ]; then
        umask 077; mkdir -p "$ca"
        openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 825 \
          -subj "/CN=LakeSpace local CA" -keyout "$ca/ca.key" -out "$ca/ca.crt" 2>/dev/null
        chmod 644 "$ca/ca.crt"
      fi
      if grep -q __REQUIRED__ "$s/edge_tls_cert"; then
        w=$(mktemp -d)
        openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$HOST" \
          -keyout "$w/key" -out "$w/csr" 2>/dev/null
        printf "subjectAltName=DNS:%s,DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n" "$HOST" >"$w/ext"
        openssl x509 -req -in "$w/csr" -CA "$ca/ca.crt" -CAkey "$ca/ca.key" -CAcreateserial \
          -days 397 -extfile "$w/ext" -out "$w/crt" 2>/dev/null
        cat "$w/crt" "$ca/ca.crt" >"$s/edge_tls_cert.tmp"
        cp "$w/key" "$s/edge_tls_key.tmp"
        chown 101:101 "$s/edge_tls_cert.tmp" "$s/edge_tls_key.tmp"
        chmod 644 "$s/edge_tls_cert.tmp"; chmod 600 "$s/edge_tls_key.tmp"
        mv "$s/edge_tls_cert.tmp" "$s/edge_tls_cert"; mv "$s/edge_tls_key.tmp" "$s/edge_tls_key"
        rm -rf "$w"
      fi
      if grep -q __REQUIRED__ "$s/worker_impersonation_password"; then
        # The user store wants a digit in every password.
        printf "%s9" "$(openssl rand -hex 24)" >"$s/worker_impersonation_password.tmp"
        chown 10001:10001 "$s/worker_impersonation_password.tmp"
        chmod 600 "$s/worker_impersonation_password.tmp"
        mv "$s/worker_impersonation_password.tmp" "$s/worker_impersonation_password"
      fi
    '
}

schema_count() {  # the metadata migrations the loaded backend image carries
  docker run --rm --network none --entrypoint python "lakespace-backend:$(state TAG)" -c \
    'from app.core.metadata_schema import load_migrations; print(len(load_migrations()))'
}

render() {
  local tag schema cpus
  tag=$(state TAG)
  [[ -n $(state EPOCH) ]] || set_state EPOCH "$(uuidgen | tr 'A-Z' 'a-z')"
  [[ -n $(state DEPLOYMENT_ID) ]] || set_state DEPLOYMENT_ID "$(uuidgen | tr 'A-Z' 'a-z')"
  schema=$(schema_count)
  cpus=$(docker info --format '{{.NCPU}}')
  # The host gateway as a container sees it: where sandboxes reach port 4406.
  gateway_ip=$(docker run --rm --network bridge --add-host h:host-gateway "$helper" \
    sh -c "getent hosts h | cut -d' ' -f1")
  python3 -I "$repo/deploy/production/local/render.py" \
    "$repo/deploy/production/compose.yaml" "$dir/compose.yaml" \
    --tag "$tag" --host "$host" --https-port "$https_port" --schema "$schema" \
    --epoch "$(state EPOCH)" --deployment-id "$(state DEPLOYMENT_ID)" \
    --release "$(git -C "$repo" rev-parse HEAD)" --worker "$worker" --cpus "$cpus" \
    --notebook-proxy-address "$gateway_ip" --metadata-database "$(metadata_database)" \
    --polaris-realm "$(polaris_realm)"
  chmod 600 "$dir/compose.yaml"
}

# ── first start ───────────────────────────────────────────────────────

admin_sql() {
  compose exec -T lakespace-metadata-db sh -ec \
    'export PGPASSWORD=$(cat /run/secrets/metadata_admin_password); exec psql -U lakespace_control_admin -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -tA "$@"' sh "$@"
}

migrate_schema() {
  # The migrator applies new revisions to a published deployment only in
  # maintenance (PG_MIGRATIONS.md). For an upgrade that brings revisions,
  # writes close for the migration and reopen after it, on the same epoch.
  # The migration is one transaction: on failure the schema is unchanged, so
  # writes reopen before stopping. A fresh install (no state yet) and a
  # deployment the owner left in maintenance are migrated as they are.
  # A deployment from before the schema was named lakespace_meta is still on
  # lakespace_meta until this migration renames it, which is an upgrade too.
  local schema state version maintenance published closed=false
  local legacy=nova_meta  # rebrand-r7a: keep, rebrand-r8d: keep, rebrand-r8: keep
  schema=$(admin_sql -c \
    "SELECT coalesce(to_regnamespace('lakespace_meta')::text, to_regnamespace('$legacy')::text, '')" \
    2>/dev/null) || schema=
  [[ -n $schema ]] && state=$(admin_sql -F ' ' -c \
    "SELECT schema_version, maintenance, metadata_epoch IS NOT NULL FROM $schema.deployment_state" \
    2>/dev/null) || state=
  read -r version maintenance published <<<"$state" || true
  if [[ $published == t && $maintenance == f \
        && ( $version -lt $(schema_count) || $schema != lakespace_meta ) ]]; then
    say "metadata schema $schema $version -> lakespace_meta $(schema_count): writes close for the migration"
    admin_sql -c "UPDATE $schema.deployment_state SET maintenance = true" >/dev/null
    closed=true
  fi
  if ! compose run --rm lakespace-metadata-migrate >/dev/null; then
    $closed && admin_sql -c "UPDATE $schema.deployment_state SET maintenance = false" >/dev/null
    die "the metadata migration failed; the schema is unchanged"
  fi
  if $closed; then
    admin_sql -c 'UPDATE lakespace_meta.deployment_state SET maintenance = false' >/dev/null
    say "metadata schema at $(schema_count); writes open again"
  fi
}

publish_epoch() {
  # A fresh install has nothing to import. Releases with the cutover's
  # initialize-epoch command publish the deployment's epoch and open writes in
  # one journalled step, only on a store never frozen, published or imported
  # into (a rerun is refused with epoch_already_published: already done).
  # Older releases lack it; for those the epoch is set directly, as the CI
  # full-stack check does.
  local current
  if docker run --rm --network none --entrypoint python "lakespace-backend:$(state TAG)" -c \
      'import inspect, app.core.metadata_cutover as m; raise SystemExit("initialize-epoch" not in inspect.getsource(m))'; then
    local out
    if out=$(compose run --rm -T lakespace-metadata-migrate sh -c \
        'exec python -m app.core.metadata_cutover initialize-epoch --epoch "$1" --app-version "$2" --operator prod-local --reason "First start"' \
        sh "$(state EPOCH)" "$(git -C "$repo" rev-parse HEAD)" 2>&1); then
      say "published epoch $(state EPOCH)"
    elif [[ $out != *epoch_already_published* ]]; then
      die "initialize-epoch failed: $(printf '%s' "$out" | tail -1)"
    fi
  else
    current=$(admin_sql -c 'SELECT coalesce(metadata_epoch::text, '"''"') FROM lakespace_meta.deployment_state')
    if [[ -z $current ]]; then
      admin_sql -c "UPDATE lakespace_meta.deployment_state SET metadata_epoch='$(state EPOCH)', maintenance=false" >/dev/null
      say "published epoch $(state EPOCH)"
    elif [[ $current != "$(state EPOCH)" ]]; then
      die "the metadata database serves epoch $current, not this deployment's $(state EPOCH)"
    fi
  fi
}

in_web() {  # a command in the web role, with its secrets loaded as at startup
  compose exec -T lakespace-web sh /lakespace/secret-env.sh "$@"
}

first_admin() {
  [[ -s $dir/admin-password ]] && return
  local out=/tmp/first-admin-password
  in_web python -m app.modules.auth.first_admin --user "$admin" --password-out "$out" >/dev/null
  (umask 077; compose exec -T lakespace-web sh -c "cat $out && rm -f $out" >"$dir/admin-password")
  say "first administrator $admin created; password in $dir/admin-password (change it at first sign-in)"
}

worker_account() {
  # The account scheduled work runs through (WORKER_IMPERSONATION_USER): its
  # own role, no administrator role, the password from its secret.
  in_web python - "$admin" "$worker" <<'PY'
import asyncio, sys
from pathlib import Path
from app.core.metadata_process import open_process_metadata
from app.modules.access_control.policy_store import LakeSpacePolicyRepository
from app.modules.access_control.security_context import SecurityContext
from app.modules.auth.user_store import LakeSpaceUserRepository

admin, worker = sys.argv[1], sys.argv[2]

async def main() -> None:
    database = await open_process_metadata("web")
    actor = SecurityContext(admin, "ACCOUNTADMIN", session_id="prod-local-worker")
    try:
        async with database.transaction(actor) as connection:
            users = LakeSpaceUserRepository(connection, actor)
            if await users.user(worker) is not None:
                return
            await LakeSpacePolicyRepository(connection, actor).create_role(
                worker, "The account scheduled work runs through")
            password = Path("/run/secrets/worker_impersonation_password").read_text().strip()
            await users.create_user(worker, roles=[worker], default_role=worker,
                                    password=password, must_change_password=False)
            print(f"prod-local: created the worker account {worker}", file=sys.stderr)
    finally:
        await database.close()

asyncio.run(main())
PY
}

# ── object store migration ────────────────────────────────────────────

# Until RustFS, the object store was MinIO on the <project>_lake_data volume.
# The first upgrade after that change stops the stack, starts RustFS on its own
# volume, copies every bucket and object from the MinIO volume into it and
# checks every object (scripts/object-store-migrate.sh). The MinIO volume is
# kept, unmounted, until the owner removes it. Access keys need no copy:
# lakespace-lake-init issues the same users and keys from secrets/.
migrate_object_store() {
  local old=${project}_lake_data report
  [[ $(state OBJECT_STORE) == rustfs ]] && return
  if ! docker volume inspect "$old" >/dev/null 2>&1; then
    set_state OBJECT_STORE rustfs
    return
  fi
  say "moving the object store from MinIO ($old) to RustFS; the stack stops while it copies"
  compose stop >/dev/null
  compose up -d --wait lakespace-lake
  compose up lakespace-lake-init --exit-code-from lakespace-lake-init >/dev/null
  report=$dir/object-store-migration.json
  OBJECT_STORE_MIGRATE_SOURCE_VOLUME=$old \
  OBJECT_STORE_MIGRATE_SOURCE_ROOT_USER=lakespace-lake-root \
  OBJECT_STORE_MIGRATE_SOURCE_PASSWORD_FILE=$dir/secrets/lake_root_password \
  OBJECT_STORE_MIGRATE_NETWORK=${project}_catalog \
  OBJECT_STORE_MIGRATE_TARGET_ENDPOINT=http://lakespace-lake:9000 \
  OBJECT_STORE_MIGRATE_TARGET_ROOT_USER=lakespace-lake-root \
  OBJECT_STORE_MIGRATE_TARGET_PASSWORD_FILE=$dir/secrets/lake_root_password \
  OBJECT_STORE_MIGRATE_REPORT=$report \
    "$repo/scripts/object-store-migrate.sh" ||
    die "the object store copy did not verify; MinIO's volume $old is unchanged (report: $report)"
  set_state OBJECT_STORE rustfs
  say "object store moved; $old is kept until you remove it (docker volume rm $old)"
}

# ── image commit ──────────────────────────────────────────────────────

# The images' build inputs: the push paths of the Release images workflow,
# as git pathspecs (`backend/**` becomes `backend/`).
image_inputs() {
  sed -n '/^    paths:/,/^  [^ ]/s/^      - \(.*\)$/\1/p' "$repo/.github/workflows/images.yml" |
    sed 's#/\*\*$#/#'
}

# The script, the template and init-secrets.sh must belong to the images they
# run: a newer script can rename secrets or expect migrations that older
# images do not have. The images' commit is their
# org.opencontainers.image.revision label. Images from another commit pass
# only when no build input changed between that commit and this script's, so
# a commit that touches only deploy/ or scripts/ needs no new images.
check_image_commit() {  # allow: true runs mismatched images with a warning
  local allow=$1 tag image commit built= script changed
  tag=$(state TAG)
  for image in $images; do
    commit=$(docker image inspect "lakespace-$image:$tag" \
      --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' 2>/dev/null) || commit=
    [[ -n $commit && $commit != "<no value>" ]] || {
      image_mismatch "$allow" "lakespace-$image:$tag has no org.opencontainers.image.revision label"
      return
    }
    [[ -z $built || $built == "$commit" ]] || {
      image_mismatch "$allow" "the images with tag $tag come from different commits (${built:0:12}, ${commit:0:12})"
      return
    }
    built=$commit
  done
  script=$(git -C "$repo" rev-parse HEAD 2>/dev/null) || {
    image_mismatch "$allow" "$repo is not a git checkout, so the script's commit is unknown"
    return
  }
  [[ $built == "$script" ]] && return
  git -C "$repo" cat-file -e "$built^{commit}" 2>/dev/null || {
    image_mismatch "$allow" "the images come from ${built:0:12}, which this checkout does not have (git fetch, then run again)"
    return
  }
  changed=$(git -C "$repo" diff --name-only "$built" "$script" -- $(image_inputs) | head -5)
  if [[ -z $changed ]]; then
    say "images from ${built:0:12}; their build inputs are the same at ${script:0:12}"
    return
  fi
  image_mismatch "$allow" "the images come from ${built:0:12}, but this script is at ${script:0:12} and their build inputs changed: $(tr '\n' ' ' <<<"$changed")"
}
image_mismatch() {  # allow reason
  if $1; then
    say "WARNING: $2; running anyway (--allow-image-commit-mismatch)"
    return
  fi
  die "refusing: $2. Use images from this script's commit (a Release images run for it, LAKESPACE_IMAGES_RUN, or --build), or check out the images' commit. --allow-image-commit-mismatch runs them anyway."
}

# ── secrets rollback ──────────────────────────────────────────────────

# An upgrade can rewrite secret files: init-secrets.sh renames the metadata
# logins, and the metadata bootstrap renames the roles to match. If
# init-secrets.sh, the bootstrap or the migration fails, the files go back to
# what they were. The snapshot is hard links to the files as they were
# (init-secrets.sh always writes a new file and renames it over the old one),
# so restoring brings back the very files running containers have mounted.
# A hard link shares its file's owner and mode, which init-secrets.sh may also
# change in place, so the snapshot records them too. Every step runs as root
# in a throwaway container, like init-secrets.sh.
secrets_snapshot=false
in_helper() { docker run --rm --network none -v "$dir:/deploy" "$helper" sh -euc "$1"; }
snapshot_secrets() {
  [[ -e $dir/secrets.before ]] &&
    die "$dir/secrets.before is left from an upgrade that did not finish; run restore-secrets first"
  # secrets/ is root's with mode 700 on a Linux host, so only the helper
  # can see whether it holds files.
  [[ -d $dir/secrets ]] || return 0
  in_helper '[ -n "$(ls -A /deploy/secrets)" ] || exit 0
    mkdir -m 700 /deploy/secrets.before
    for f in /deploy/secrets/*; do ln "$f" /deploy/secrets.before/; done
    cd /deploy/secrets && stat -c "%u %g %a %n" * >/deploy/secrets.before/.modes'
  [[ -d $dir/secrets.before ]] || return 0
  secrets_snapshot=true
  trap on_exit EXIT
}
restore_secrets() {
  # Files the failed step added go; every earlier file comes back by rename.
  in_helper 's=/deploy/secrets b=/deploy/secrets.before
    for f in "$s"/* "$s"/.[!.]*; do
      [ -e "$f" ] || continue
      [ -e "$b/${f##*/}" ] || rm -f "$f"
    done
    for f in "$b"/*; do
      [ -e "$f" ] || continue
      n=${f##*/}
      if [ -e "$s/$n" ] && [ "$(stat -c %i "$f")" = "$(stat -c %i "$s/$n")" ]; then
        rm -f "$f"
      else
        mv -f "$f" "$s/$n"
      fi
    done
    if [ -e "$b/.modes" ]; then
      while read -r uid gid mode n; do
        [ -e "$s/$n" ] && chown "$uid:$gid" "$s/$n" && chmod "$mode" "$s/$n"
      done <"$b/.modes"
      rm -f "$b/.modes"
    fi
    rmdir "$b"'
}
commit_secrets() {
  $secrets_snapshot || return 0
  in_helper 'rm -rf /deploy/secrets.before'
  secrets_snapshot=false
}
on_exit() {
  local status=$?
  if $secrets_snapshot; then
    secrets_snapshot=false
    if restore_secrets; then
      say "the upgrade failed; the secret files are back as they were before it"
    else
      say "the upgrade failed and the secret files could not be restored; the earlier files are in $dir/secrets.before (run restore-secrets)"
    fi
  fi
  exit "$status"
}

# ── checks ────────────────────────────────────────────────────────────

check() {
  local bad
  bad=$(compose ps -a --format '{{.Service}}|{{.State}}|{{.Health}}|{{.ExitCode}}' |
    awk -F'|' '($2=="running" && $3!="" && $3!="healthy") || ($2=="exited" && $4!="0") || ($2!="running" && $2!="exited")')
  [[ -z $bad ]] || die "not healthy: $bad"
  curl -fsS --cacert "$dir/local-ca/ca.crt" --resolve "$host:$https_port:127.0.0.1" \
    "https://$host:$https_port/" | grep -qi '<html' || die "the UI did not answer"
  # The API through the edge: an unauthenticated request gets the app's 401.
  [[ $(curl -sS -o /dev/null -w '%{http_code}' --cacert "$dir/local-ca/ca.crt" \
    --resolve "$host:$https_port:127.0.0.1" "https://$host:$https_port/api/v1/auth/me") == 401 ]] ||
    die "the API did not answer through the edge"
  # The gateway: a governed session as the worker account, over the
  # engine's TLS, with the app's identity assertion.
  # The gateway reads new users from the policy store within seconds.
  local try
  for try in 1 2 3 4 5 6; do
    gateway_session && break
    (( try < 6 )) || die "the gateway session failed"
    sleep 10
  done
  say "check passed: every service healthy, the UI, the API and a gateway session answer"
}

gateway_session() {
  in_web python - "$worker" <<'PY' 2>/dev/null
import sys
from pathlib import Path
from app.sql_frontend.engine.assertion import load_assertion_key, sign_assertion
from app.sql_frontend.engine.gateway import GatewayClient
worker = sys.argv[1]
key = load_assertion_key(Path("/run/secrets/assertion_signing_key").read_text().strip(), "lakespace-app-1")
client = GatewayClient("grpc+tls://lakespace-gateway:32010", tls_root_certs=Path("/lakespace-engine/tls/ca.crt").read_bytes())
with client.open_session(sign_assertion(key, principal=worker, role=worker, security_context_version=1, session="prod-local-check")) as session:
    rows = [row for batch in session.query("SELECT 1 AS ok").batches for row in batch.to_pylist()]
assert rows == [{"ok": 1}], rows
PY
}

# ── commands ──────────────────────────────────────────────────────────

up() {
  local build=false allow=false
  while (($#)); do
    case $1 in
      --build) build=true ;;
      --allow-image-commit-mismatch) allow=true ;;
      *) die "unknown option $1" ;;
    esac
    shift
  done
  command -v docker >/dev/null && command -v python3 >/dev/null || die "docker and python3 are required"
  mkdir -p "$dir" && chmod 700 "$dir"
  set_state VERSION ""
  if $build; then build_images; else load_images; fi
  check_image_commit "$allow"
  render
  snapshot_secrets
  init_secrets
  compose up lakespace-config --exit-code-from lakespace-config >/dev/null
  migrate_object_store
  compose up -d --wait lakespace-metadata-db
  migrate_schema
  # The bootstrap and the migration have renamed the roles the files name.
  commit_secrets
  publish_epoch
  # --remove-orphans stops and removes containers of services the new
  # release no longer defines (their volumes stay), so none keeps running
  # the old image and fails the check.
  compose up -d --wait --wait-timeout 900 --remove-orphans
  first_admin
  worker_account
  check
  say "ready: https://$host:$https_port (trust $dir/local-ca/ca.crt; see deploy/production/README.md)"
}

upgrade() {
  [[ -s $dir/admin-password && -s $dir/local.state ]] ||
    die "no local deployment in $dir to upgrade; run up first"
  up "$@"
}

# Sourced (deploy/production/local/check-upgrade-guards.sh): functions only.
if (return 0 2>/dev/null); then return 0; fi

case ${1:-} in
  up) shift; up "$@" ;;
  upgrade) shift; upgrade "$@" ;;
  status) compose ps -a --format 'table {{.Service}}\t{{.State}}\t{{.Health}}\t{{.Status}}' ;;
  check) check ;;
  restore-secrets)
    [[ -d $dir/secrets.before ]] || die "no $dir/secrets.before to restore"
    restore_secrets && say "secrets/ is back as it was before the unfinished upgrade" ;;
  stop) compose stop ;;
  start) compose up -d --wait --wait-timeout 900 ;;
  destroy)
    [[ ${2:-} == --yes ]] || die "destroy removes every volume of the stack; run: destroy --yes"
    compose down -v --remove-orphans ;;
  *) sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit 64 ;;
esac
