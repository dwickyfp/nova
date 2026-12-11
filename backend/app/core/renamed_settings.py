"""Refuse runtime settings that still use the old product prefix.

The runtime settings moved to the ``LAKESPACE_`` prefix in one cut, without a
fallback: a process that sees an old name would otherwise start on defaults
and quietly ignore the operator's value. So every process refuses to start
and names each old key with its replacement. ``scripts/rebrand/r5a-runtime-env.sh``
renames the keys of an env file (``--env-file``) or a deployment file
(``--deployment-file``) without touching their values.
"""

from __future__ import annotations

import os
import re
from collections.abc import Iterable, Mapping
from pathlib import Path

#: Setting families and names that moved; scripts/rebrand/r5a-runtime-env.sh
#: holds the same lists (a unit test keeps them equal).
FAMILIES = ("METADATA", "METRICS", "POLARIS", "LAKE", "ASSERTION")
NAMES = (
    "SECRET_KEY", "FERNET_KEY", "CONFIG_PATH", "PROCESS_ROLE", "ENGINE", "TIMEZONE",
    "INTERNAL_TOKEN", "INTERNAL_TRUSTED_PROXY", "OPENSANDBOX_API_KEY", "API_PORT",
    "API_TLS_PORT", "WEB_PORT", "MYSQL_PORT", "TLS_CERT_DIR", "CATALOG_DB_ADMIN_PASSWORD",
    "DUCKDB_EXTENSION_DIR", "SEMANTIC_EMBEDDING_ALIAS", "MEMORY_EMBEDDING_ALIAS",
    "SEMANTIC_CATALOG_TOKENS", "WORKER_PARENT_PID", "WEB_API_URL", "QUERY_API_URL", "UI_URL",
    "SQL_MYSQL_CLI_HOST", "MAP_BENCHMARK_OUTPUT",
)
OLD_PREFIX = "NOVA_"  # rebrand-r8b: keep, rebrand-r8: keep (refuses the names before R5a)
NEW_PREFIX = "LAKESPACE_"
_OLD_KEY = re.compile(
    re.escape(OLD_PREFIX)
    + rf"(?:(?:{'|'.join(FAMILIES)})_[A-Z0-9_]+|(?:{'|'.join(NAMES)}))"
)


def renamed_settings(keys: Iterable[str]) -> list[str]:
    """The old setting names among ``keys``, sorted and without repeats."""
    return sorted({key for key in keys if _OLD_KEY.fullmatch(key)})


def _env_file_keys(path: Path) -> list[str]:
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return []
    keys = []
    for line in lines:
        line = line.strip()
        if line.startswith("export "):
            line = line[len("export "):].lstrip()
        if line and not line.startswith("#") and "=" in line:
            keys.append(line.split("=", 1)[0].strip())
    return keys


def refuse_renamed_settings(
    environ: Mapping[str, str] | None = None, env_file: Path | None = Path(".env"),
) -> None:
    """Stop the process when the environment or ``env_file`` sets an old name."""
    keys = list(os.environ if environ is None else environ)
    if env_file is not None:
        keys += _env_file_keys(env_file)
    old = renamed_settings(keys)
    if old:
        pairs = ", ".join(f"{key} -> {NEW_PREFIX}{key[len(OLD_PREFIX):]}" for key in old)
        raise SystemExit(
            f"These settings were renamed and are no longer read: {pairs}. Rename them"
            " where they are set, for example with scripts/rebrand/r5a-runtime-env.sh"
            " --env-file <file> or --deployment-file <compose file>."
        )
