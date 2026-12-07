"""A pipe as the Database Explorer lists and shows it."""

from __future__ import annotations

import json
from typing import Any


def summary(row: dict[str, Any], status: dict[str, dict[str, Any]]) -> dict[str, Any]:
    """A pipe as the Database Explorer lists and shows it."""
    from app.modules.pipes.control import properties_of

    counts = status.get(str(row["id"]), {})
    properties = properties_of(row).as_text()
    load_status = {
        "loadedFiles": counts.get("FINISHED", 0),
        "loadedBytes": counts.get("loaded_bytes", 0),
        "loadingFiles": counts.get("LOADING", 0) + counts.get("UNLOADED", 0),
        "errorFiles": counts.get("ERROR", 0),
        "loadedRows": counts.get("loaded_rows", 0),
    }
    options = ", ".join(f'"{key}" = "{value}"' for key, value in properties.items())
    return {
        "name": row["name"], "database": row["database_name"], "pipe_id": str(row["id"]),
        "state": row["state"], "target_table": row["target_table"],
        "properties": properties, "load_status": json.dumps(load_status),
        "last_error": row["last_error"], "created_time": row["created_at"],
        "owner_role": row["owner_role"],
        "create_ddl": f"CREATE PIPE {row['database_name']}.{row['name']}\n"
                      f"PROPERTIES ({options})\nAS\n{row['definition']}",
    }



async def explorer_pipes(user: dict[str, Any], database: str) -> list[dict[str, Any]]:
    from app.modules.pipes.control import PipeCaller, pipe_control

    caller = PipeCaller(str(user.get("username")), user.get("active_role"),
                        user.get("session_id"), int(user.get("security_context_version") or 1))
    rows, status, _ = await pipe_control.visible(caller, database)
    return [summary(row, status) for row in rows]
