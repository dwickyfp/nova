"""Load recovery discloses structured diagnostics and reuses pipe ownership checks."""

import re

from fastapi import HTTPException

from app.core.metadata_scope import actor_for, metadata_transaction
from app.modules.pipes.control import PipeCaller, PipeError, pipe_control

_WIDTH = re.compile(
    r"\bcolumn\s+[`'\"]?([a-z_][a-z0-9_]*)[`'\"]?\s+"
    r"(?:has a value longer than|exceeds(?: its)?(?: maximum)? length(?: of)?)\s+(\d{1,6})",
    re.IGNORECASE,
)


def diagnostic(raw: str | None) -> dict:
    """Engine error text can contain a literal rejected cell or a storage URL."""
    if not raw:
        return {"error_msg": None, "width_error": None}
    match = _WIDTH.search(raw)
    if match and 0 < int(match[2]) < 65533:
        column, width = match[1], int(match[2])
        return {
            "error_msg": f"Column {column} has a value longer than {width} characters. "
            "Shorten it in the source file or widen the column, then retry.",
            "width_error": {"column": column, "limit": width},
        }
    return {
        "error_msg": "The load failed. Check the source file and target definition.",
        "width_error": None,
    }


async def managed_file(label: str, database: str, table: str, user: dict) -> dict | None:
    actor = actor_for(user)
    async with metadata_transaction(actor, read_only=True) as scope:
        cursor = await scope.connection.execute(
            "SELECT p.id,p.database_name,p.name,f.file_name FROM lakespace_meta.pipe_batches b "
            "JOIN lakespace_meta.config_pipes p ON p.id=b.pipe_id "
            "JOIN lakespace_meta.pipe_files f ON f.pipe_id=b.pipe_id AND f.batch_label=b.label "
            "WHERE b.label=%s AND b.state='FAILED' AND f.load_state='ERROR' "
            "AND p.owner_role=%s AND p.target_table=%s LIMIT 2",
            (label, actor.active_role, f"{database}.{table}"),
        )
        rows = await cursor.fetchall()
    return dict(rows[0]) if len(rows) == 1 else None


async def retry(label: str, database: str, table: str, user: dict) -> None:
    from app.modules.task_orchestration.access import verify_active_role

    await verify_active_role(user)
    row = await managed_file(label, database, table, user)
    if row is None:
        raise HTTPException(404, "No failed managed pipe file is available to retry")
    actor = actor_for(user)
    caller = PipeCaller(
        actor.principal, actor.active_role, actor.session_id, actor.security_context_version
    )
    try:
        await pipe_control.alter(
            (row["database_name"], row["name"]),
            caller,
            database=row["database_name"],
            action="retry_file",
            file_name=row["file_name"],
            expected_batch=(row["id"], label),
        )
    except PipeError as exc:
        raise HTTPException(409, str(exc)) from None
