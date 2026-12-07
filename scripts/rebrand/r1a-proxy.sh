#!/usr/bin/env bash
# Rebrand R1a: the MySQL proxy's remaining client-facing names. Idempotent;
# run from the repository root so a concurrent branch can rebase with it.
#
# Mechanical part: the proxy's internal column aliases and the reads of the
# role connection attribute. The refusal of the old attribute
# (app/proxy/protocol.py, RENAMED_ROLE_ATTRIBUTE) is written by hand.
set -euo pipefail
files=$(git grep -lE 'nova_(prepare_describe|user_variable)\b|connect_attrs\.get\("nova_role"\)' -- backend || true)
[ -z "$files" ] && exit 0
for f in $files; do
  perl -pi -e '
    s/\bnova_prepare_describe\b/lakespace_prepare_describe/g;
    s/\bnova_user_variable\b/lakespace_user_variable/g;
    s/response\.connect_attrs\.get\("nova_role"\) or None/response.requested_role/g;
  ' "$f"
done
