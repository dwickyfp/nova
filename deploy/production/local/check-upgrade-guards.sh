#!/usr/bin/env bash
# Checks two guards of scripts/prod-local-up.sh without a running stack:
#
# 1. Secret rollback. A deployment whose secret files still name the
#    metadata logins by their earlier names is upgraded: the real init-secrets.sh renames
#    them, then the metadata bootstrap fails (simulated). Every secret file
#    must be back with its earlier bytes and inode, nothing added, and no
#    snapshot left. With a bootstrap that succeeds, the renamed files stay.
#    A snapshot left by an interrupted upgrade blocks the next one until
#    restore-secrets puts it back.
# 2. Image commit. Images whose org.opencontainers.image.revision differs
#    from the script's commit are refused when a build input changed between
#    the two, and allowed when only other files changed or with
#    --allow-image-commit-mismatch.
# 3. Local-only settings. render.py sets AI_PROVIDER_LOOPBACK_HOST; the
#    production template does not.
#
# Needs docker (a throwaway alpine container writes the files as root, as the
# script does) and git. Run from anywhere: bash deploy/production/local/check-upgrade-guards.sh
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/upgrade-guards.XXXXXX")
cleanup() {
  docker run --rm -v "$work:/w" alpine:3.21 rm -rf /w/deploy >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
failures=0
pass() { printf 'ok   %s\n' "$*"; }
fail() { printf 'FAIL %s\n' "$*"; failures=$((failures + 1)); }

# Each case runs in its own bash with the script's functions loaded and the
# stack steps replaced; only the secrets helpers and init-secrets.sh are real.
run_up() {  # bootstrap: fail|ok; prints the script's output, returns its status
  LAKESPACE_LOCAL_DIR=$work/deploy BOOTSTRAP=$1 bash -c '
    source "$0"
    load_images() { :; }
    check_image_commit() { :; }
    render() { :; }
    migrate_object_store() { :; }
    publish_epoch() { :; }
    first_admin() { :; }
    worker_account() { :; }
    check() { :; }
    schema_count() { echo 126; }
    admin_sql() {
      case "$*" in
        *coalesce*) echo nova_meta ;;  # rebrand-r7a: keep, rebrand-r8d: keep, rebrand-r8: keep
        *schema_version*) echo "126 f t" ;;
      esac
    }
    compose() {
      if [[ "$*" == "run --rm lakespace-metadata-migrate" && $BOOTSTRAP == fail ]]; then
        echo "service \"lakespace-metadata-bootstrap\" did not complete successfully: exit 1" >&2
        return 1
      fi
    }
    up
  ' "$root/scripts/prod-local-up.sh" 2>&1
}
helper() { docker run --rm --network none -v "$work/deploy:/deploy" alpine:3.21 sh -euc "$1"; }
listing() {  # inode, owner, mode and checksum of every file in secrets/
  # Docker Desktop's file sharing reports a new inode inside the VM after
  # any rename, so the inode comes from the host when it can list the files.
  helper 'cd /deploy/secrets && for f in * .[!.]*; do [ -e "$f" ] || continue
    printf "%s %s %s %s\n" "$(stat -c "%i %u %a" "$f")" "$(sha256sum "$f" | cut -c1-64)" "$f"; done' |
    while read -r inode rest; do
      name=${rest##* }
      [[ $(uname) == Darwin ]] && host=$(stat -f %i "$work/deploy/secrets/$name" 2>/dev/null) &&
        inode=$host
      echo "$inode $rest"
    done
}

# ── a legacy deployment ───────────────────────────────────────────────
mkdir -p "$work/deploy"
cp "$root/deploy/production/compose.yaml" "$work/deploy/compose.yaml"
LAKESPACE_LOCAL_DIR=$work/deploy bash -c 'source "$0"; init_secrets' "$root/scripts/prod-local-up.sh" >/dev/null
# What a deployment created before the lakespace_meta logins holds.
helper 'cd /deploy/secrets && for f in *; do
  grep -q lakespace_meta_ "$f" || continue
  sed s/lakespace_meta_/nova_meta_/g "$f" >"$f.tmp"  # rebrand-r7a: keep, rebrand-r8d: keep, rebrand-r8: keep
  chown "$(stat -c %u "$f"):$(stat -c %g "$f")" "$f.tmp"; chmod "$(stat -c %a "$f")" "$f.tmp"
  mv "$f.tmp" "$f"
done'
before=$(listing)
legacy=$(grep -c . <<<"$before")

# ── 1a. the bootstrap fails: every file comes back ────────────────────
status=0; out=$(run_up fail) || status=$?
after=$(listing)
[[ $status -ne 0 ]] && pass "a failed bootstrap fails the upgrade (status $status)" ||
  fail "a failed bootstrap did not fail the upgrade"
grep -q "the metadata migration failed" <<<"$out" && grep -q "secret files are back as they were" <<<"$out" &&
  pass "the failure and the restore are reported" || fail "missing report in: $out"
grep -q "renamed the metadata logins" <<<"$out" &&
  pass "init-secrets.sh renamed the logins before the bootstrap ran" ||
  fail "init-secrets.sh did not rename anything, so the case proves nothing: $out"
[[ $before == "$after" ]] && pass "all $legacy secret files have their earlier bytes, inode, owner and mode" ||
  fail "secret files differ after the restore: $(diff <(echo "$before") <(echo "$after") | head -6)"
[[ ! -e $work/deploy/secrets.before ]] && pass "no snapshot is left" || fail "secrets.before is left"

# ── 1b. an interrupted upgrade blocks the next until restore-secrets ──
helper 'mkdir -m 700 /deploy/secrets.before
  for f in /deploy/secrets/*; do ln "$f" /deploy/secrets.before/; done
  cd /deploy/secrets && f=metadata_login_web
  sed s/nova_meta_/lakespace_meta_/g "$f" >"$f.tmp" && mv "$f.tmp" "$f" && : >stray_new_file'  # rebrand-r7a: keep, rebrand-r8d: keep, rebrand-r8: keep
status=0; out=$(run_up ok) || status=$?
[[ $status -ne 0 ]] && grep -q "run restore-secrets first" <<<"$out" &&
  pass "a left snapshot blocks the next upgrade" || fail "a left snapshot did not block: $out"
LAKESPACE_LOCAL_DIR=$work/deploy bash "$root/scripts/prod-local-up.sh" restore-secrets >/dev/null 2>&1
[[ $(listing) == "$before" && ! -e $work/deploy/secrets.before ]] &&
  pass "restore-secrets puts back the earlier files and drops the added one" ||
  fail "restore-secrets left: $(diff <(echo "$before") <(listing) | head -6)"

# ── 1c. the bootstrap succeeds: the renamed files stay ───────────────
status=0; out=$(run_up ok) || status=$?
[[ $status -eq 0 ]] && pass "an upgrade whose bootstrap succeeds finishes" || fail "upgrade failed: $out"
helper '! grep -l nova_meta_ /deploy/secrets/* >/dev/null' &&  # rebrand-r7a: keep, rebrand-r8d: keep, rebrand-r8: keep
  pass "the renamed logins are kept" || fail "legacy login names are back after a successful upgrade"
[[ ! -e $work/deploy/secrets.before ]] && pass "the snapshot is dropped" || fail "secrets.before is left"

# ── 2. image commit ───────────────────────────────────────────────────
repo=$work/repo
mkdir -p "$repo/.github/workflows" "$repo/backend" "$repo/deploy"
cp "$root/.github/workflows/images.yml" "$repo/.github/workflows/"
git -C "$repo" init -q
commit() { git -C "$repo" add -A && git -C "$repo" -c user.name=t -c user.email=t@t commit -qm "$1" && git -C "$repo" rev-parse HEAD; }
echo a >"$repo/backend/app.py"; built=$(commit images)
echo b >"$repo/deploy/notes"; deploy_only=$(commit deploy)
echo c >"$repo/backend/app.py"; backend_changed=$(commit backend)
printf 'TAG=test\n' >"$work/state"
guard() {  # script-commit label-or-empty allow
  git -C "$repo" checkout -q "$1"
  LAKESPACE_LOCAL_DIR=$work LABEL=$2 bash -c '
    source "$0"
    repo=$1
    state() { echo test; }
    docker() { [[ -n $LABEL ]] && echo "$LABEL" || echo "<no value>"; }
    check_image_commit "$2"
  ' "$root/scripts/prod-local-up.sh" "$repo" "$3" 2>&1
}
expect() {  # name status-want output-pattern -- guard args
  local name=$1 want=$2 pattern=$3 status=0 out
  shift 4
  out=$(guard "$@") || status=$?
  if { [[ $want == 0 ]] && [[ $status -eq 0 ]]; } || { [[ $want != 0 ]] && [[ $status -ne 0 ]]; }; then
    grep -q -- "$pattern" <<<"$out" && { pass "$name"; return; }
  fi
  fail "$name (status $status): $out"
}
expect "images from the script's commit run" 0 '' -- "$built" "$built" false
expect "a newer commit that changed no build input runs" 0 "build inputs are the same" -- "$deploy_only" "$built" false
expect "a newer commit that changed a build input is refused" 1 "refusing: .*backend/app.py" -- "$backend_changed" "$built" false
expect "the override runs it with a warning" 0 "WARNING: .*--allow-image-commit-mismatch" -- "$backend_changed" "$built" true
expect "images without the label are refused" 1 "has no org.opencontainers.image.revision label" -- "$built" "" false
expect "images from a commit this checkout lacks are refused" 1 "which this checkout does not have" -- "$built" 0123456789abcdef0123456789abcdef01234567 false

# 3. Local-only settings. The rendered local file sends an AI provider at
#    localhost to the host machine; the production template leaves it unset.
rendered=$work/rendered.yaml
python3 -I "$root/deploy/production/local/render.py" "$root/deploy/production/compose.yaml" \
  "$rendered" --tag t --host lakespace.localhost --schema 1 --epoch e --deployment-id d \
  --release r --worker w --notebook-proxy-address 192.168.65.254 --cpus 4
if grep -q '^  AI_PROVIDER_LOOPBACK_HOST: host.docker.internal$' "$rendered"; then
  pass "the local stack sends a provider at localhost to the host"
else
  fail "the rendered local file does not set AI_PROVIDER_LOOPBACK_HOST"
fi
if grep -q 'AI_PROVIDER_LOOPBACK_HOST' "$root/deploy/production/compose.yaml"; then
  fail "the production template sets AI_PROVIDER_LOOPBACK_HOST"
else
  pass "production leaves localhost as the container"
fi

if ((failures)); then
  echo "$failures check(s) failed"
  exit 1
fi
echo "all upgrade guard checks passed"
