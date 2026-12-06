"""What the Database Explorer shows about one pipe (frame 04m).

Read in the caller's metadata transaction: forced RLS shows only the pipes of
the active role, so a pipe the caller may not see answers ``None``. Only
counts, times, the file names and the engine's error text are returned; never
file contents or storage credentials.
"""

from __future__ import annotations

import re
from datetime import date, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

from app.common.metadata_actors import metadata_scope
from app.core.timezones import zone_name_or_utc

#: A row or line number in an engine load error, such as ``row 18,211``.
_ERROR_ROW = re.compile(r"\b(?:row|line)\s*[:#]?\s*(\d[\d,]*)", re.IGNORECASE)


def error_row(message: str | None) -> int | None:
    match = _ERROR_ROW.search(message or "")
    return int(match.group(1).replace(",", "")) if match else None


def source_summary(row: dict[str, Any]) -> dict[str, Any]:
    """The file path the pipe watches, its format and whether it skips a header row."""
    from app.modules.pipes.control import source_of

    source = source_of(row)
    options = {str(key).lower(): str(value) for key, value in source.get("options") or []}
    try:
        header = int(options.get("csv.skip_header", "0")) > 0
    except ValueError:
        header = False
    return {
        # As DESC PIPE shows it: the stage label, then the folders and file glob.
        "path": "/".join(
            [str(source.get("stage_label") or ""), *map(str, source.get("segments") or [])]
        ),
        "format": str(source.get("format") or "").upper() or None,
        "header_row": header,
    }


def per_day(days: list[tuple[date, int]], today: date, count: int) -> list[dict[str, Any]]:
    """``count`` consecutive local days ending today, with zero for a quiet day."""
    by_day = dict(days)
    first = today - timedelta(days=count - 1)
    dates = [first + timedelta(days=i) for i in range(count)]
    return [{"day": day.isoformat(), "files": by_day.get(day, 0)} for day in dates]


async def pipe_insights(
    user: dict[str, Any], database: str, name: str, *, days: int = 7, tz: str | None = None,
    now: datetime | None = None,
) -> dict[str, Any] | None:
    from app.modules.pipes.control import PipeCaller
    from app.modules.pipes.repository import PipeRepository

    zone = zone_name_or_utc(tz)
    moment = (now or datetime.now(ZoneInfo("UTC"))).astimezone(ZoneInfo(zone))
    today = moment.date()
    since = datetime.combine(today - timedelta(days=days - 1), datetime.min.time(), ZoneInfo(zone))
    caller = PipeCaller(str(user.get("username")), user.get("active_role"),
                        user.get("session_id"), int(user.get("security_context_version") or 1))
    actor = caller.actor()
    async with metadata_scope(actor, read_only=True) as connection:
        repo = PipeRepository(connection, actor)
        row = await repo.get_pipe(database, name)
        if row is None:
            return None
        stats = await repo.file_insights(row["id"], since, zone)
    totals = stats["totals"]
    files = stats["files_in_window"]
    median = stats["median_seconds"]
    error = stats["last_error"]
    message = str(error["error_msg"]) if error and error.get("error_msg") else None
    return {
        "name": name,
        "database": database,
        "days": days,
        "loaded": totals.get("FINISHED", 0),
        "waiting": totals.get("UNLOADED", 0) + totals.get("LOADING", 0),
        "failed": totals.get("ERROR", 0),
        "files_per_day": per_day(stats["days"], today, days),
        "rows_loaded": stats["rows_in_window"],
        "rows_per_file": round(stats["rows_in_window"] / files) if files else None,
        "median_load_seconds": float(median) if median is not None else None,
        "last_file_at": stats["last_file_at"],
        "last_error": (
            {
                "file_name": error["file_name"],
                "row": error_row(message),
                "message": message,
                "at": error["at"],
            }
            if error
            else None
        ),
        **source_summary(row),
        # A file that fails alone is ERROR until RETRY; the other files keep loading.
        "on_error": "skip_file",
        "poll_interval_seconds": int(row["poll_interval"]),
        "owner_role": row["owner_role"],
        "target_table": row["target_table"],
    }


#: A waiting file this much larger than the usual loaded file is "larger than usual".
LARGER_THAN_USUAL = 1.5


async def table_load_progress(
    user: dict[str, Any], database: str, table: str, *, hours: int = 24, buckets: int = 12,
    tz: str | None = None, now: datetime | None = None,
) -> dict[str, Any]:
    """Load progress into one table from the pipe ledger (frame 04n, owner decision).

    Routine load is retired at W5; its page shows the progress the pipes into
    the same table recorded: rows per second over the last ``hours`` in
    ``buckets`` equal steps (the oldest first, the last ending now), rows
    since local midnight, and the files still waiting. Only pipes the
    caller's active role can see count. COPY INTO statements keep no history
    of their own, so only pipe loads appear.
    """
    from app.modules.pipes.control import PipeCaller
    from app.modules.pipes.repository import PipeRepository

    zone = zone_name_or_utc(tz)
    moment = (now or datetime.now(ZoneInfo("UTC"))).astimezone(ZoneInfo(zone))
    step = hours * 3600 // buckets
    since = moment - timedelta(seconds=step * buckets)
    midnight = moment.replace(hour=0, minute=0, second=0, microsecond=0)
    caller = PipeCaller(str(user.get("username")), user.get("active_role"),
                        user.get("session_id"), int(user.get("security_context_version") or 1))
    actor = caller.actor()
    async with metadata_scope(actor, read_only=True) as connection:
        history = await PipeRepository(connection, actor).table_load_history(
            database, table, since, midnight, bucket_seconds=step,
            usual_since=moment - timedelta(days=7),
        )
    per_bucket = history["buckets"]
    waiting = history["waiting_bytes"]
    usual = history["usual_bytes"]
    return {
        "database": database,
        "table": table,
        "pipes": history["pipes"],
        "hours": hours,
        "bucket_seconds": step,
        "rows_per_second": [
            round(per_bucket.get(i, 0) / step, 1) for i in range(buckets)
        ] if history["pipes"] else [],
        "rows_today": history["rows_today"] if history["pipes"] else None,
        "waiting_files": history["waiting_files"],
        "waiting_since": history["waiting_since"],
        "larger_than_usual": bool(
            waiting is not None and usual and float(waiting) > LARGER_THAN_USUAL * float(usual)
        ),
    }
