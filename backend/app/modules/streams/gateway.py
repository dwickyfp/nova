"""Streams on the LakeSpace engine: the gateway's own streams (W5 R1, R7).

On LakeSpace a stream is a governed schema object (grammar/pipelines.md §4):
``CREATE STREAM db.schema.name ON TABLE t``. Its changes are the source table's
own Iceberg commits between the stream's offset and the table's current
snapshot, so the change record commits in the same engine transaction as the
data it records: there is no separate journal to keep in step. A consuming
``INSERT`` moves the offset once its write is verified committed, through the
gateway's claimed batches (``lakespace-gateway/src/consume.rs``).

The app's own journal, capture and stream writer serve StarRocks only. On
LakeSpace the Streams API reads ``SHOW STREAMS`` in the caller's own gateway
session, signed in by identity under the active role, so the gateway decides
which streams the role may see. The gateway keeps no consumption history the
app can read, so that route is refused rather than answered empty.
"""

from __future__ import annotations

from typing import Any

from app.common.identifiers import check_identifier
from app.modules.access_control.security_context import SecurityContext
from app.modules.streams.schemas import StreamError

#: The answer to the consumption history on LakeSpace.
NO_CONSUMPTION_HISTORY = (
    "On LakeSpace the gateway keeps a stream's offset with its claimed batches and does "
    "not list past consumptions; SHOW STREAMS gives the offset and the pending commits"
)
#: The answer to the app's stream writer on LakeSpace.
NO_APP_JOURNAL = (
    "On LakeSpace a stream's changes are its source table's own commits; the app's "
    "stream journal and writer serve StarRocks only"
)


def on_gateway() -> bool:
    """Whether streams are the gateway's: the process runs on the LakeSpace engine."""
    from app.sql_frontend.engine import current_engine

    return current_engine().name == "nova"


def _quote(part: str, field: str) -> str:
    return '"' + check_identifier(part, field=field).replace('"', '""') + '"'


def _refusal(message: str) -> StreamError:
    """The gateway's refusal as the Streams API's error, without the statement."""
    from app.common.sql_guard import redact_sql_credentials

    text = redact_sql_credentials(message)[:2000]
    if "LAKESPACE_OBJECT_NOT_FOUND" in text:
        return StreamError("STREAM_NOT_FOUND", "Stream does not exist or is not accessible")
    if "LAKESPACE_PERMISSION_DENIED" in text:
        return StreamError("STREAM_ACCESS_DENIED", "The active role may not read this stream")
    return StreamError("STREAM_ENGINE_REFUSED", text)


async def _run(sql: str, actor: SecurityContext) -> list[dict[str, Any]]:
    """One statement in the caller's gateway session; its rows by column."""
    from app.sql_frontend.engine import current_engine

    try:
        async with current_engine().connect_as_caller(
            actor.principal, "", identity=actor
        ) as session:
            result = await session.execute(sql, role=actor.active_role)
    except Exception as exc:  # noqa: BLE001 - the engine's refusal, redacted
        raise _refusal(str(exc)) from None
    if getattr(result, "error", None):
        raise _refusal(str(result.error))
    return [dict(zip(result.columns, row, strict=True)) for row in result.rows]


def _qualified(row: dict[str, Any]) -> str:
    return f"{row['database_name']}.{row['schema_name']}.{row['name']}"


def _status(row: dict[str, Any]) -> str:
    """The app's stream status: ``READY`` while the gateway answers it, else ``STALE``."""
    return "READY" if row.get("state") == "ACTIVE" and not row.get("stale") else "STALE"


def _listed(row: dict[str, Any]) -> dict[str, Any]:
    """A ``SHOW STREAMS`` row as the API's stream; ``name`` is ``schema.stream``."""
    return {
        "name": f"{row['schema_name']}.{row['name']}",
        "database": row["database_name"],
        "source": row.get("table_name"),
        "stream_id": _qualified(row),
        "owner_role": row.get("owner_role"),
        "created_at": row.get("created_at"),
        "mode": row.get("mode"),
        "status": _status(row),
    }


async def _rows(database: str, actor: SecurityContext) -> list[dict[str, Any]]:
    return await _run(f"SHOW STREAMS IN DATABASE {_quote(database, 'database')}", actor)


async def list_streams(database: str, actor: SecurityContext) -> list[dict[str, Any]]:
    """The streams of ``database`` the caller's role holds a grant on."""
    return sorted(
        (_listed(row) for row in await _rows(database, actor)), key=lambda item: item["name"]
    )


async def _find(database: str, name: str, actor: SecurityContext) -> dict[str, Any]:
    """The ``SHOW STREAMS`` row of ``schema.stream``, or of a bare name in exactly
    one schema. A name the role cannot see reads as not found."""
    schema, _, stream = name.rpartition(".")
    check_identifier(stream, field="stream name")
    if schema:
        check_identifier(schema, field="schema")
    matches = [
        row
        for row in await _rows(database, actor)
        if row["name"] == stream and (not schema or row["schema_name"] == schema)
    ]
    if not matches:
        raise StreamError("STREAM_NOT_FOUND", "Stream does not exist or is not accessible")
    if len(matches) > 1:
        raise StreamError(
            "STREAM_NAME_AMBIGUOUS",
            f"Streams named {stream} exist in several schemas; name it as schema.{stream}",
        )
    return matches[0]


async def status(database: str, name: str, actor: SecurityContext) -> dict[str, Any]:
    """A stream's state: its source, offset, the source's current snapshot and
    the commits between them."""
    row = await _find(database, name, actor)
    pending = row.get("pending_commits")
    out: dict[str, Any] = {
        "name": _qualified(row),
        "source": row.get("table_name"),
        "mode": row.get("mode"),
        "owner_role": row.get("owner_role"),
        "stream_id": _qualified(row),
        "show_initial_rows": bool(row.get("initial_rows")),
        "status": _status(row),
        "offset": row.get("offset_snapshot_id"),
        "head": row.get("current_snapshot_id"),
        "pending_commits": pending,
        "has_data": bool(pending),
    }
    if row.get("reason"):
        out["reason"] = row["reason"]
    return out


async def backlog(database: str, name: str, actor: SecurityContext) -> dict[str, Any]:
    """What a consuming statement would read, in source commits (snapshots)."""
    row = await _find(database, name, actor)
    if _status(row) != "READY":
        raise StreamError("STREAM_STALE", str(row.get("reason") or "The stream is stale"))
    return {
        "name": _qualified(row),
        "pending_commits": row.get("pending_commits"),
        "estimate": "source commits (snapshots) after the offset; row changes are counted "
        "when the stream is read",
    }
