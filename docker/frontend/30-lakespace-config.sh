#!/bin/sh
# Writes /config.js from the environment before nginx starts, so one image
# serves every environment (docker/frontend.Dockerfile). The root file system
# is read-only; the file goes to /tmp, which nginx serves at /config.js.
# A value that is not one of the allowed ones stops the container.
set -eu

: "${LAKESPACE_STUDIO_MAPCN_ENABLED:=}"
case "$LAKESPACE_STUDIO_MAPCN_ENABLED" in
  "" | true | false) ;;
  *)
    echo "lakespace-frontend: LAKESPACE_STUDIO_MAPCN_ENABLED must be true, false or empty" >&2
    exit 1
    ;;
esac
export LAKESPACE_STUDIO_MAPCN_ENABLED

mkdir -p /tmp/lakespace
envsubst '${LAKESPACE_STUDIO_MAPCN_ENABLED}' \
  < /etc/nginx/lakespace/config.js.template > /tmp/lakespace/config.js.new
mv /tmp/lakespace/config.js.new /tmp/lakespace/config.js
