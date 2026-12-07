"""Feature Store schedules, runs and what the Feature Store page reads (frames 19-19c).

A run is a Feature View version: its trigger, start, finish, row count, error
and column statistics live on the version row (0100). Scheduled runs belong to
the maintenance worker, the same owner as Search builds. It allocates the next
building version (the persisted intent) before any engine effect, builds it
with the Feature Store's own materialization and activates it, so serving moves
to fresh values. A building version whose worker stopped is verified against
the engine, never rebuilt blindly. Everything the page reads is limited to the
views whose source columns the caller's role can read.

On LakeSpace (W5 R7) a scheduled run never uses an administrative identity:
its build, the daily empty-source check and the verification of a stalled run
run as the view's owner under the role the view records, through the task
worker's account acting for ``feature_view:<view uuid>``
(``gateway_store.feature_build_session``). A view that records no owner role
fails its scheduled run with that reason. A manual refresh stays in the
caller's own session.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from app.common.responses import SanitizingJSONResponse
from app.core.config import settings
from app.core.deps import get_current_user
from app.core.metadata_db import MetadataConflict
from app.core.timezones import resolve_timezone
from app.modules.agents.semantic.expressions import quote_identifier, quote_source
from app.modules.intelligence import gateway_store
from app.modules.intelligence.access import can_manage
from app.modules.intelligence.feature_store import (
    FeatureRunRefused,
    FeatureSchedule,
    _admin,
    _audit,
    _column_stats,
    _literal,
    feature_store,
)
from app.modules.intelligence.metadata_repository import (
    intelligence_metadata,
    service_actor,
    user_actor,
)
from app.modules.query.service import query_service

logger = logging.getLogger(__name__)
router = APIRouter()
CurrentUser = Annotated[dict, Depends(get_current_user)]

_SCHEDULER = "feature-scheduler"
#: A building run older than this is verified against the engine.
_RUN_LEASE = timedelta(hours=2)
_POLL_SECONDS = 60


def _zone():
    return resolve_timezone(settings.LAKESPACE_TIMEZONE)


def _at(value: Any) -> datetime | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=UTC)
    return datetime.fromisoformat(str(value))


def schedule_text(schedule: dict | None) -> str:
    """ "Every 15 min", "Hourly", "Every 6 h", "Daily 02:00" or "Manual"."""
    if not schedule:
        return "Manual"
    minutes = schedule.get("every_minutes")
    if minutes:
        return (
            "Hourly"
            if minutes == 60
            else (f"Every {minutes} min" if minutes < 60 else f"Every {minutes // 60} h")
        )
    return f"Daily {schedule.get('daily_at')}"


def next_run(schedule: dict | None, last_start: datetime | None, now: datetime) -> datetime | None:
    """When the scheduler starts the view's next run, or None for manual views."""
    if not schedule:
        return None
    minutes = schedule.get("every_minutes")
    if minutes:
        if last_start is None:
            return now
        return max(now, last_start + timedelta(minutes=int(minutes)))
    hour, minute = (int(part) for part in str(schedule["daily_at"]).split(":"))
    local = now.astimezone(_zone())
    today = local.replace(hour=hour, minute=minute, second=0, microsecond=0)
    if last_start is not None and last_start.astimezone(_zone()) >= today:
        today += timedelta(days=1)
    elif today < local and last_start is None:
        return now
    return today.astimezone(UTC) if today >= local else now


class FeatureRuns:
    """Read models for the Feature Store page and the scheduled-run loop."""

    async def _visible(self, user: dict) -> list[dict]:
        return [
            view for view in await feature_store.list_views(user) if view["status"] != "DEPRECATED"
        ]

    async def overview(self, user: dict) -> dict[str, Any]:
        """Frame 19: each view with its entity, features, freshness, online state and owner."""
        views = await self._visible(user)
        names = {view["name"] for view in views}
        async with intelligence_metadata(user_actor(user), read_only=True) as repo:
            runs = [run for run in await repo.feature_runs() if run["view_name"] in names]
            online = await repo.online_feature_views()
            models = await repo.view_model_counts()
        latest: dict[str, dict] = {}
        for run in runs:
            latest.setdefault(run["view_name"], run)
        now = datetime.now(UTC)
        rows = []
        for view in views:
            versions = [run for run in runs if run["view_name"] == view["name"]]
            active = next(
                (run for run in versions if run["version"] == view["active_version"]), None
            )
            built = _at(active["completed_at"]) if active else None
            age = (now - built).total_seconds() if built else None
            running = latest.get(view["name"], {}).get("status") == "BUILDING"
            status = (
                "running"
                if running
                else ("stale" if age is None or age > view["freshness_seconds"] else "fresh")
            )
            rows.append(
                {
                    "name": view["name"],
                    "entity_id": view["entity_id"],
                    "features": len(view["feature_columns"]),
                    "age_seconds": round(age) if age is not None else None,
                    "built_at": built.isoformat() if built else None,
                    "online": view["name"] in online,
                    "owner": view.get("owner_role") or view["owner_name"],
                    "status": status,
                    "models": models.get(view["name"], 0),
                    "schedule": view.get("schedule"),
                }
            )
        return {"views": rows, "features": sum(row["features"] for row in rows)}

    async def features(self, user: dict) -> list[dict[str, Any]]:
        """Frame 19a: every feature with its view, type, description, nulls and models.

        Types and nulls were measured on the active version's table; descriptions
        are the source columns' comments, read as the caller.
        """
        views = await self._visible(user)
        async with intelligence_metadata(user_actor(user), read_only=True) as repo:
            models = await repo.view_model_counts()
            actives = {
                view["name"]: await repo.get_feature_view_version(
                    view["name"], view["active_version"]
                )
                for view in views
                if view["active_version"]
            }
        comments: dict[str, dict[str, str]] = {}
        for relation in {view["source_relation"] for view in views}:
            comments[relation] = await self._comments(relation, user)
        rows = []
        for view in views:
            stats = ((actives.get(view["name"]) or {}).get("column_stats")) or {}
            for column in view["feature_columns"]:
                measured = stats.get(column) or {}
                rows.append(
                    {
                        "name": column,
                        "view": view["name"],
                        "entity_id": view["entity_id"],
                        "type": measured.get("type"),
                        "description": comments.get(view["source_relation"], {}).get(
                            column.casefold()
                        )
                        or None,
                        "nulls": measured.get("nulls"),
                        "models": models.get(view["name"], 0),
                    }
                )
        return rows

    @staticmethod
    async def _comments(relation: str, user: dict) -> dict[str, str]:
        """Source column comments, as the caller sees them."""
        parts = relation.split(".")
        database, table = parts[-2], parts[-1]
        try:
            result = await query_service.execute(
                sql=(
                    "SELECT COLUMN_NAME, COLUMN_COMMENT FROM information_schema.columns "
                    f"WHERE TABLE_SCHEMA={_literal(database)} AND TABLE_NAME={_literal(table)}"
                ),
                username=user["username"],
                encrypted_password=user["encrypted_password"],
                database=database,
                role=user.get("active_role"),
                session_id=user.get("session_id"),
                max_rows=2000,
            )
        except Exception:
            return {}
        if result.error:
            return {}
        return {str(row[0]).casefold(): str(row[1] or "") for row in result.rows}

    async def materialization(self, user: dict) -> dict[str, Any]:
        """Frame 19b: the online store, the last 24 hours and each schedule's latest run."""
        views = await self._visible(user)
        names = {view["name"] for view in views}
        async with intelligence_metadata(user_actor(user), read_only=True) as repo:
            runs = [run for run in await repo.feature_runs() if run["view_name"] in names]
            online = await repo.online_feature_views()
        now = datetime.now(UTC)
        day = [run for run in runs if (_at(run["created_at"]) or now) >= now - timedelta(hours=24)]
        in_sync = sum(
            1
            for view in views
            if view["name"] in online
            and view["active_version"]
            and not any(
                run["view_name"] == view["name"]
                and run["status"] == "READY"
                and run["version"] > view["active_version"]
                for run in runs
            )
        )
        schedules = []
        for view in views:
            versions = [run for run in runs if run["view_name"] == view["name"]]
            last = versions[0] if versions else None
            started = _at(last["created_at"]) if last else None
            finished = _at(last["completed_at"]) if last else None
            active = next(
                (run for run in versions if run["version"] == view["active_version"]), None
            )
            served = _at(active["completed_at"]) if active else None
            upcoming = next_run(view.get("schedule"), started, now)
            schedules.append(
                {
                    "view": view["name"],
                    "schedule": schedule_text(view.get("schedule")),
                    "last_run": started.isoformat() if started else None,
                    "duration_seconds": (finished - started).total_seconds()
                    if started and finished
                    else None,
                    # Rows the run wrote: a failed run wrote none.
                    "rows": None
                    if not last or last["status"] == "BUILDING"
                    else 0
                    if last["status"] == "FAILED"
                    else last["row_count"],
                    "next_run": upcoming.isoformat() if upcoming else None,
                    "status": {"BUILDING": "running", "FAILED": "failed"}.get(
                        last["status"], "succeeded"
                    )
                    if last
                    else None,
                    "error": last.get("error") if last else None,
                    "serving_age_seconds": round((now - served).total_seconds())
                    if served
                    else None,
                    "can_run": can_manage(view["owner_name"], user),
                }
            )
        return {
            "online_views": len([view for view in views if view["name"] in online]),
            "online_in_sync": in_sync,
            "runs_24h": len(day),
            "failed_24h": len([run for run in day if run["status"] == "FAILED"]),
            "rows_24h": sum(int(run["row_count"] or 0) for run in day if run["status"] != "FAILED"),
            "schedules": schedules,
        }

    async def set_schedule(self, name: str, schedule: FeatureSchedule | None, user: dict) -> dict:
        view = await feature_store._authorized_view(name, user)
        if not can_manage(view["owner_name"], user):
            raise HTTPException(status_code=404, detail="Feature View not found")
        async with intelligence_metadata(user_actor(user)) as repo:
            current = await repo.get_feature_view(name)
            if current is None:
                raise HTTPException(status_code=404, detail="Feature View not found")
            try:
                await repo.set_feature_view_schedule(
                    name,
                    schedule.stored() if schedule else None,
                    expected_revision=current["metadata_revision"],
                )
            except MetadataConflict as exc:
                raise HTTPException(
                    status_code=409, detail="Feature View changed; reload it"
                ) from exc
        await _audit("SCHEDULE_VIEW", name, user)
        return await feature_store._authorized_view(name, user)

    async def preview(self, relation: str, user: dict) -> dict[str, Any]:
        """Frame 19c: the source's columns, types, comments and one sample row, as the caller."""
        quote_source(relation)
        parts = relation.split(".")
        if len(parts) not in (2, 3):
            raise HTTPException(status_code=422, detail="Choose a table in a database")
        database, table = parts[-2], parts[-1]
        started = time.monotonic()
        common = {
            "username": user["username"],
            "encrypted_password": user["encrypted_password"],
            "database": database,
            "role": user.get("active_role"),
            "session_id": user.get("session_id"),
        }
        described = await query_service.execute(
            sql=(
                "SELECT COLUMN_NAME, DATA_TYPE, COLUMN_COMMENT FROM information_schema.columns "
                f"WHERE TABLE_SCHEMA={_literal(database)} AND TABLE_NAME={_literal(table)} "
                "ORDER BY ORDINAL_POSITION"
            ),
            max_rows=512,
            **common,
        )
        if described.error or not described.rows:
            raise HTTPException(status_code=404, detail="Table not found or not readable")
        names = [str(row[0]) for row in described.rows]
        sample = await query_service.execute(
            sql="SELECT "
            + ",".join(quote_identifier(name) for name in names)
            + f" FROM {quote_source(relation)} LIMIT 1",
            max_rows=1,
            **common,
        )
        if sample.error:
            raise HTTPException(status_code=403, detail="Your role cannot read this table")
        first = sample.rows[0] if sample.rows else None
        return {
            "relation": relation,
            "as_role": user.get("active_role"),
            "elapsed_ms": round((time.monotonic() - started) * 1000),
            "columns": [
                {
                    "name": str(row[0]),
                    "type": str(row[1]).upper(),
                    "description": str(row[2] or "") or None,
                    "sample": None if first is None or first[index] is None else str(first[index]),
                }
                for index, row in enumerate(described.rows)
            ],
        }

    # ── The maintenance worker's scheduled runs ──────────────────────────────

    async def run(self, stop: asyncio.Event) -> None:
        """Poll for due schedules and stalled runs until the worker stops."""
        while not stop.is_set():
            try:
                await self.tick(datetime.now(UTC))
            except Exception as exc:
                logger.warning("Feature schedule poll failed: %s", type(exc).__name__)
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(stop.wait(), timeout=_POLL_SECONDS)

    async def tick(self, now: datetime) -> list[str]:
        """Start every due run, one at a time; returns the views it ran."""
        actor = service_actor(_SCHEDULER)
        async with intelligence_metadata(actor, read_only=True) as repo:
            views = [view for view in await repo.list_feature_views() if view.get("schedule")]
            latest = {
                view["name"]: next(reversed(await repo.feature_view_versions(view["name"])), None)
                for view in views
            }
        started = []
        for view in views:
            last = latest[view["name"]]
            if last and last["status"] == "BUILDING":
                if now - (_at(last["created_at"]) or now) > _RUN_LEASE:
                    await self._verify(view, last, actor)
                continue
            due = next_run(view["schedule"], _at(last["created_at"]) if last else None, now)
            if due is None or due > now or view["active_version"] is None:
                continue
            await self._scheduled_run(view, int(last["version"]) if last else 0, now, actor)
            started.append(view["name"])
        return started

    async def _scheduled_run(self, view: dict, latest: int, now: datetime, actor) -> None:
        definition = {
            "name": view["name"],
            "entity_id": view["entity_id"],
            "source_relation": view["source_relation"],
            "entity_keys": view["entity_keys"],
            "event_timestamp": view["event_timestamp"],
            "feature_columns": view["feature_columns"],
            "freshness_seconds": view["freshness_seconds"],
            "ttl_seconds": view["ttl_seconds"],
        }
        number = latest + 1
        try:
            async with intelligence_metadata(actor) as repo:
                await repo.add_feature_view_version(
                    view["name"],
                    feature_store._physical(view["id"], number),
                    definition,
                    expected_latest=latest,
                    trigger="schedule",
                )
        except Exception as exc:
            # Another run took this number first; the next poll reads it.
            logger.info("Feature run not started: %s", type(exc).__name__)
            return
        refused = await self._empty_day(view, now)
        try:
            await feature_store._materialize(
                view["name"],
                view["id"],
                number,
                definition,
                {},
                actor=actor,
                activate=True,
                refuse_empty=refused,
                scheduled=view,
            )
        except FeatureRunRefused:
            return
        except Exception as exc:
            logger.warning("Scheduled feature run failed: %s", type(exc).__name__)

    @staticmethod
    async def _empty_day(view: dict, now: datetime) -> str | None:
        """A daily run refuses when its source has no rows for the day before."""
        schedule = view.get("schedule") or {}
        if not schedule.get("daily_at"):
            return None
        local = now.astimezone(_zone()).date()
        day = local - timedelta(days=1)
        try:
            if gateway_store.on_gateway():
                count = await _owner_count_for_day(view, day.isoformat(), local.isoformat())
            else:
                column = quote_identifier(view["event_timestamp"])
                result = await _admin().execute(
                    f"SELECT COUNT(*) FROM {quote_source(view['source_relation'])} "
                    f"WHERE {column}>='{day.isoformat()}' AND {column}<'{local.isoformat()}'"
                )
                count = int(result["rows"][0][0])
        except Exception:
            return None
        if count:
            return None
        return f"The source table {view['source_relation']} had no rows for {day:%b} {day.day}."

    async def _verify(self, view: dict, run: dict, actor) -> None:
        """A stalled run is finished from what the engine holds, never rebuilt."""
        if gateway_store.on_gateway():
            await self._verify_on_gateway(view, run, actor)
            return
        table = f"FV_{view['id'].replace('-', '')}_V{run['version']}"
        relation = feature_store._physical(view["id"], int(run["version"]))
        try:
            found = await _admin().execute(
                "SELECT COUNT(*) FROM information_schema.tables "
                f"WHERE TABLE_SCHEMA='_NOVA_FEATURES' AND TABLE_NAME={_literal(table)}"
            )
            exists = int(found["rows"][0][0]) > 0
            count = None
            stats = None
            if exists:
                features = view["feature_columns"]
                measured = await _admin().execute(
                    "SELECT COUNT(*)"
                    + "".join(f",COUNT({quote_identifier(column)})" for column in features)
                    + f" FROM {relation}"
                )
                counts = [int(value or 0) for value in measured["rows"][0]]
                count = counts[0] or None
                if count:
                    types = await feature_store._starrocks_types(view["id"], int(run["version"]))
                    stats = _column_stats(features, counts, types)
        except Exception as exc:
            logger.warning("Feature run verification failed: %s", type(exc).__name__)
            return
        async with intelligence_metadata(actor) as repo:
            await repo.finish_feature_view_version(
                view["name"],
                int(run["version"]),
                row_count=count,
                error=None if count else "The run stopped before it finished.",
                column_stats=stats,
            )
        if not count:
            await feature_store._discard(relation, {})

    async def _verify_on_gateway(self, view: dict, run: dict, actor) -> None:
        """Finish a stalled run from the table the owner's session reads.

        A missing table finishes the run as stopped; any other engine answer
        leaves it building for the next poll, so nothing is rebuilt blindly.
        """
        version = int(run["version"])
        relation = feature_store._physical(view["id"], version)
        features = view["feature_columns"]
        count: int | None = None
        stats = None
        try:
            async with gateway_store.feature_build_session(view) as session:
                rows = await gateway_store.run(
                    session,
                    "SELECT COUNT(*)"
                    + "".join(f",COUNT({gateway_store.identifier(column)})" for column in features)
                    + f" FROM {relation}",
                    role=str(view["owner_role"]),
                    max_rows=1,
                )
            counts = [int(value or 0) for value in rows[0]]
            count = counts[0] or None
            if count:
                stats = _column_stats(features, counts, {})
        except gateway_store.FeatureBuildRefused:
            logger.warning("Feature run verification cannot sign in as the owner")
            return
        except Exception as exc:
            if "LAKESPACE_OBJECT_NOT_FOUND" not in str(exc):
                logger.warning("Feature run verification failed: %s", type(exc).__name__)
                return
        async with intelligence_metadata(actor) as repo:
            await repo.finish_feature_view_version(
                view["name"],
                version,
                row_count=count,
                error=None if count else "The run stopped before it finished.",
                column_stats=stats,
            )
        if not count:
            await feature_store._discard(relation, {}, scheduled=view)


async def _owner_count_for_day(view: dict, day: str, next_day: str) -> int:
    """The source's rows for ``day``, read as the view's owner on the gateway."""
    column = gateway_store.identifier(view["event_timestamp"])
    async with gateway_store.feature_build_session(view) as session:
        rows = await gateway_store.run(
            session,
            f"SELECT COUNT(*) FROM {gateway_store.relation(view['source_relation'])} "
            f"WHERE {column}>=CAST({gateway_store.string(day)} AS TIMESTAMP) "
            f"AND {column}<CAST({gateway_store.string(next_day)} AS TIMESTAMP)",
            role=str(view["owner_role"]),
            max_rows=1,
        )
    return int(rows[0][0])


feature_runs = FeatureRuns()


class ScheduleBody(BaseModel):
    schedule: FeatureSchedule | None = None


class PreviewBody(BaseModel):
    source_relation: str = Field(min_length=3, max_length=512)


@router.get("/overview", response_class=SanitizingJSONResponse)
async def feature_overview(user: CurrentUser):
    return await feature_runs.overview(user)


@router.get("/features", response_class=SanitizingJSONResponse)
async def feature_list(user: CurrentUser):
    return await feature_runs.features(user)


@router.get("/materialization", response_class=SanitizingJSONResponse)
async def feature_materialization(user: CurrentUser):
    return await feature_runs.materialization(user)


@router.put("/views/{name}/schedule", response_class=SanitizingJSONResponse)
async def feature_schedule(name: str, body: ScheduleBody, user: CurrentUser):
    return await feature_runs.set_schedule(name, body.schedule, user)


@router.post("/preview", response_class=SanitizingJSONResponse)
async def feature_preview(body: PreviewBody, user: CurrentUser):
    return await feature_runs.preview(body.source_relation, user)
