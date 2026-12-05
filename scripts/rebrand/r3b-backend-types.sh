#!/usr/bin/env bash
# Rebrand R3b: the backend's core types and its distribution name (Nova -> LakeSpace).
#
# Repeatable and idempotent. Run it from the repository root on any branch,
# before or after rebasing onto the R3b commit, to apply the same renames to
# the branch's own changes:
#
#   scripts/rebrand/r3b-backend-types.sh
#
# What it renames:
#   * NovaException, NovaSignIn, NovaUserRepository, NovaAppConfig and
#     NovaSqlSkill -> LakeSpace*, with load_nova_app_config and
#     reload_nova_app_config -> *_lakespace_app_config
#   * the functional SQL test client NovaAPI -> ApiClient (not a brand)
#   * the backend distribution "nova" -> "lakespace-server" in pyproject.toml
#     and uv.lock; the import package stays `app`, and the name `lakespace`
#     is left for the notebook client package (K2)
#
# What stays, for a later phase: the SQL frontend's types (NovaEngine,
# NovaSession, NovaActionPlan, the parser's Nova*Context classes) wait for
# R3a with the grammar; the notebook runtime for R3c; prose, runtime env and
# config file names for later phases. Lines marked `rebrand-r3b: keep` are
# skipped, and history (reports, specs, research, applied migrations) is left
# alone.
set -euo pipefail

[ -d .git ] || [ -f .git ] || { echo "run from the repository root" >&2; exit 1; }

PATTERN='\bNova(?:Exception|SignIn|UserRepository|AppConfig|SqlSkill|API)\b|\b(?:re)?load_nova_app_config\b'
{ git grep -lzP "$PATTERN" -- . \
  ':!docs/reports/**' ':!docs/benchmarks/**' ':!docs/research/**' ':!docs/proposals/**' \
  ':!docs/testing/**' ':!docs/specs/**' ':!docs/architecture/*/source/**' \
  ':!backend/metadata_migrations/**' ':!backend/migrations/**' \
  ':!scripts/rebrand/**' ':!.github/rebrand-guard/**' \
  || true; } | xargs -0 -r perl -pi -e '
    next if /rebrand-r3b: keep/;
    s/\bNova(Exception|SignIn|UserRepository|AppConfig|SqlSkill)\b/LakeSpace$1/g;
    s/\bNovaAPI\b/ApiClient/g;
    s/\b(re|)load_nova_app_config\b/$1load_lakespace_app_config/g;
  '

# The distribution name. uv.lock is regenerated from the cache, so pins stay.
perl -0pi -e 's/^(\[project\]\nname = )"nova"$/$1"lakespace-server"/m' backend/pyproject.toml
if command -v uv >/dev/null && ! grep -q '^name = "lakespace-server"$' backend/uv.lock; then
  (cd backend && { uv lock --offline -q 2>/dev/null || uv lock -q; })
fi
# Longer names can unsort an import block; lines past 100 columns are left to
# the author (ruff E501 on the changed files says where).
if [ -x backend/.venv/bin/ruff ]; then
  (cd backend && git diff HEAD --name-only --relative -- '*.py' \
    | xargs -r .venv/bin/ruff check -q --select I --fix >/dev/null 2>&1) || true
fi
echo "R3b renames applied; review with: git diff --stat, then ruff check on the changed files"
