#!/usr/bin/env bash
# Checks a running frontend container (docker/frontend.Dockerfile) at $BASE:
# SPA deep links, cache headers, precompressed assets, security headers,
# /config.js and /healthz. Used by CI's "Frontend image" job.
set -euo pipefail
BASE="${BASE:-http://127.0.0.1:8080}"
fail() { echo "FAIL: $*" >&2; exit 1; }
header() { grep -i "^$2:" <<<"$1" | head -1 | cut -d: -f2- | tr -d '\r' | sed 's/^ *//'; }
get() { curl -sS -D - -o /tmp/body "$@"; }

h=$(get "$BASE/healthz"); grep -q "^HTTP/1.1 200" <<<"$h" || fail "healthz"
[ "$(cat /tmp/body)" = "ok" ] || fail "healthz body"

for path in / /sign-in /workspaces/some/deep/link "/studio?x=1"; do
  h=$(get "$BASE$path")
  grep -q "^HTTP/1.1 200" <<<"$h" || fail "$path is not 200"
  grep -q '<div id="root">' /tmp/body || fail "$path is not the app"
  [ "$(header "$h" cache-control)" = "no-cache" ] || fail "$path cache-control"
  csp=$(header "$h" content-security-policy)
  grep -q "frame-ancestors 'none'" <<<"$csp" || fail "$path CSP frame-ancestors"
  grep -q "script-src 'self';" <<<"$csp" || fail "$path CSP script-src"
  [ "$(header "$h" x-content-type-options)" = "nosniff" ] || fail "$path nosniff"
  [ -n "$(header "$h" referrer-policy)" ] || fail "$path referrer-policy"
done

h=$(get "$BASE/config.js")
grep -q 'studioMapcnEnabled: "false"' /tmp/body || fail "config.js was not written from the environment"
[ "$(header "$h" cache-control)" = "no-cache" ] || fail "config.js cache-control"

curl -sS "$BASE/" -o /tmp/index.html
asset=$(grep -o '/assets/[^"]*\.js' /tmp/index.html | head -1)
[ -n "$asset" ] || fail "no script asset in index.html"
css=$(grep -o '/assets/[^"]*\.css' /tmp/index.html | head -1)
for a in "$asset" "$css"; do
  [ -n "$a" ] || continue
  h=$(get -H 'Accept-Encoding: br, gzip' "$BASE$a")
  grep -q "^HTTP/1.1 200" <<<"$h" || fail "$a"
  [ "$(header "$h" content-encoding)" = "br" ] || fail "$a not served as br"
  [ "$(header "$h" cache-control)" = "public, max-age=31536000, immutable" ] || fail "$a cache-control"
  header "$h" content-type | grep -Eq '^(text/javascript|text/css)' || fail "$a content-type"
  [ -n "$(header "$h" content-security-policy)" ] || fail "$a security headers"
  h=$(get -H 'Accept-Encoding: gzip' "$BASE$a")
  [ "$(header "$h" content-encoding)" = "gzip" ] || fail "$a not served as gzip"
  h=$(get "$BASE$a")
  [ -z "$(header "$h" content-encoding)" ] || fail "$a encoded without Accept-Encoding"
done

h=$(get "$BASE/assets/missing-0000.js"); grep -q "^HTTP/1.1 404" <<<"$h" || fail "a missing asset is not 404"
h=$(get "$BASE/api/v1/health"); grep -q "^HTTP/1.1 404" <<<"$h" || fail "/api is served by the frontend"

h=$(get "$BASE/output-frame.html")
header "$h" content-security-policy | grep -q "^default-src 'none'; script-src 'unsafe-inline'" \
  || fail "output frame policy"

echo "frontend image checks passed"
