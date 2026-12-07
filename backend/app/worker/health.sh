#!/bin/sh
# Container health of one worker role, without starting Python.
#
#   health.sh ROLE [--ready]
#
# The role's process writes "<up> <metadata ready> <last heartbeat>" to
# $LAKESPACE_HEALTH_DIR/<service> (app/observability/metrics.py). Liveness:
# the role is up and its heartbeat is at most WORKER_PROCESS_STALE_SECONDS
# old. --ready also requires it to reach the metadata database at its
# published epoch. Same rule as `python -m app.worker.health`.
set -eu

case "${1:-}" in
  task) service=worker ;;
  ml|notebook|automation|autopilot|maintenance|outbox) service="$1-worker" ;;
  *) echo "usage: health.sh ROLE [--ready]" >&2; exit 2 ;;
esac
ready=0
[ "${2:-}" = "--ready" ] && ready=1

file="${LAKESPACE_HEALTH_DIR:-/tmp/lakespace-health}/$service"
[ -r "$file" ] || exit 1
read -r up metadata stamp < "$file" || exit 1
[ "$up" = 1 ] || exit 1
[ "$ready" = 0 ] || [ "$metadata" = 1 ] || exit 1
case "$stamp" in ''|*[!0-9]*) exit 1 ;; esac
age=$(( $(date +%s) - stamp ))
[ "$age" -ge 0 ] && [ "$age" -le "${WORKER_PROCESS_STALE_SECONDS:-30}" ]
