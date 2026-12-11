"""Monitoring repository: metadata reads for the monitoring pages.

Query history, audit, cost and AI usage are read from the metadata audit log
in the caller's own transaction, so row-level security applies to them.
Engine state is read on the gateway (``gateway.py``).
"""

import asyncio
import json
import logging
from dataclasses import replace
from datetime import datetime

from app.common.audit_origin import CLIENT_LABELS
from app.common.metadata_audit import AuditReader, audit_filter, store_change
from app.core.metadata_scope import metadata_transaction
from app.modules.access_control.security_context import SecurityContext
from app.modules.monitoring.audit_projection import audit_statements


def _audit_policy_ids(raw: str | None) -> str | None:
    if not raw:
        return None
    try:
        ids = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(ids, list) or not all(type(item) is int and item > 0 for item in ids):
        return None
    return ", ".join(map(str, ids)) or None


logger = logging.getLogger(__name__)


class MonitoringRepository:
    """Metadata reads powering the monitoring pages."""

    async def assistant_usage(
        self, actor: SecurityContext, start: datetime, end: datetime, *, limit: int,
    ) -> list[dict]:
        """Token counters only; conversation bodies never enter monitoring."""
        async with metadata_transaction(actor, read_only=True) as scope:
            if actor.active_role == "OPS_ADMIN":
                cursor = await scope.connection.execute(
                    "SELECT * FROM lakespace_meta.operations_assistant_usage(%s,%s,%s)",
                    (start, end, limit),
                )
                return list(await cursor.fetchall())
            cursor = await scope.connection.execute(
                "SELECT m.message_id,m.created_at,m.user_name,m.model_name,m.prompt_tokens,"
                "m.completion_tokens,m.total_tokens,t.workspace_file_id,m.agent_id,"
                "m.security_context->>'active_role' AS active_role "
                "FROM lakespace_meta.config_assistant_messages m "
                "LEFT JOIN lakespace_meta.config_assistant_threads t "
                "ON t.thread_id=m.thread_id AND t.user_name=m.user_name "
                "WHERE m.role='assistant' AND (m.agent_id IS NULL "
                "OR m.agent_id NOT IN ('__smart__', '__auto__')) "
                "AND m.created_at>=%s AND m.created_at<%s "
                "ORDER BY m.created_at DESC,m.message_id DESC LIMIT %s",
                (start, end, limit),
            )
            return list(await cursor.fetchall())

    async def ai_function_batches(
        self, actor: SecurityContext, start: datetime, end: datetime, *, limit: int,
    ) -> list[dict]:
        """The LakeSpace gateway's AI function batches (``AI_FUNCTION`` audit
        events, one per batch with the calling statement's query ID), still
        subject to the audit log's RLS."""
        async with metadata_transaction(actor, read_only=True) as scope:
            cursor = await scope.connection.execute(
                "SELECT log_id,event_time,user_name,object_name,status,duration_ms,"
                "engine_query_ids->>0 AS query_id "
                "FROM lakespace_meta.audit_log WHERE event_type='AI_FUNCTION' "
                "AND event_time>=%s AND event_time<%s "
                "ORDER BY event_time DESC,log_id DESC LIMIT %s",
                (start, end, limit),
            )
            return list(await cursor.fetchall())

    # ── Query History (audit events where event_type='query') ────────
    #
    # Audit reads run in the caller's metadata transaction. Row-level security
    # shows an administration role every event and anyone else their own.

    async def get_query_history(
        self,
        *,
        actor: SecurityContext,
        limit: int = 50,
        offset: int = 0,
        user_name: str | None = None,
        status: str | None = None,
        database_name: str | None = None,
        min_duration_ms: int | None = None,
        date_from: str | None = None,
        date_to: str | None = None,
        search: str | None = None,
        relation: tuple[str, str] | None = None,
    ) -> dict:
        """Paginated query history (event_type='query' only).

        ``relation`` ``(database, table)`` keeps statements naming that table,
        the rule the Explorer's Insights counts use ("View all").
        """
        selection = audit_filter(
            event_type="query",
            user_name=user_name or None,
            status=status.upper() if status else None,
            database_name=database_name or None,
            min_duration_ms=min_duration_ms,
            since=date_from,
            through=date_to,
            sql_contains=search or None,
            names_relation=relation,
        )
        async with metadata_transaction(actor, read_only=True) as scope:
            reader = AuditReader(scope.connection)
            total = await reader.count(selection)
            rows = await reader.events(
                selection,
                ("log_id", "query_id", "event_time", "user_name", "sql_text", "status",
                 "duration_ms", "rows_affected", "error_message", "database_name",
                 "schema_name", "session_id", "file_id"),
                limit=limit, offset=offset,
            )
        items = [
            {
                "log_id": row["log_id"],
                "query_id": row["query_id"] or "",
                "event_time": str(row["event_time"]) if row["event_time"] else "",
                "user_name": row["user_name"] or "",
                "sql_text": row["sql_text"] or "",
                "status": row["status"] or "",
                "duration_ms": row["duration_ms"],
                "rows_affected": row["rows_affected"],
                "error_message": row["error_message"],
                "database_name": row["database_name"],
                "schema_name": row["schema_name"],
                "session_id": row["session_id"],
                "file_id": row["file_id"],
            }
            for row in rows
        ]
        return {"items": items, "total": total}

    async def get_query_history_stats(
        self,
        *,
        actor: SecurityContext,
        date_from: str | None = None,
        date_to: str | None = None,
    ) -> dict:
        """Aggregate stats for the query history dashboard."""
        selection = audit_filter(event_type="query", since=date_from, through=date_to)
        async with metadata_transaction(actor, read_only=True) as scope:
            summary = await AuditReader(scope.connection).summary(selection)
        total = summary["total"] or 0
        error_count = summary["error_count"] or 0
        return {
            "total": total,
            "avg_duration_ms": round(float(summary["avg_duration_ms"] or 0), 2),
            "error_count": error_count,
            "success_count": summary["non_error_count"] or 0,
            "error_rate": round(error_count / total, 4) if total > 0 else 0.0,
        }

    # ── Audit Trail (ALL event types) ────────────────────────────────

    async def get_audit_trail(
        self,
        *,
        actor: SecurityContext,
        limit: int = 50,
        offset: int = 0,
        event_type: str | None = None,
        user_name: str | None = None,
        status: str | None = None,
        result: str | None = None,
        users: tuple[str, ...] = (),
        change_kind: str | None = None,
        change_search: str | None = None,
        rule_changes_only: bool = False,
        date_from: str | None = None,
        date_to: str | None = None,
    ) -> dict:
        """Paginated audit trail — ALL event types."""
        selection = audit_filter(
            event_type=event_type or None,
            user_name=user_name or None,
            status=status.upper() if status else None,
            result=result, users=users, change_kind=change_kind, change_search=change_search,
            rule_changes_only=rule_changes_only,
            since=date_from,
            through=date_to,
        )
        async with metadata_transaction(actor, read_only=True) as scope:
            reader = AuditReader(scope.connection)
            total = await reader.count(selection)
            rows = await reader.audit_page(selection, limit=limit, offset=offset)
            people = await reader.audit_people(replace(selection, user_name=None, users=()))


        # The gateway writes the literal-free text (audit_projection).
        shown = await audit_statements(row["sql_text"] for row in rows)

        def project() -> list[dict]:
            items = []
            for row in rows:
                item = dict(row)
                # A policy store event names its object and change in words.
                label, summary = store_change(item)
                item.pop("metadata_key", None)
                if label:
                    item["object_label"] = label
                if summary and not item.get("change_summary"):
                    item["change_summary"] = summary
                item["sql_text"] = shown.get(row["sql_text"]) if row["sql_text"] else None
                item["client_label"] = CLIENT_LABELS.get(item.pop("client_category"))
                filename = item.pop("file_name", None)
                if row["file_id"]:
                    item["source_label"] = (
                        f"SQL editor · {filename}" if filename else "Workspace file"
                    )
                item["ranger_policy_ids"] = _audit_policy_ids(row["ranger_policy_ids"])
                item["event_time"] = row["event_time"].isoformat() if row["event_time"] else ""
                items.append(item)
            return items

        return {"items": await asyncio.to_thread(project), "total": total, "people": people}

    # ── Active Queries (processlist) ─────────────────────────────────

    async def get_query_cost_history(
        self,
        *,
        actor: SecurityContext,
        limit: int = 50,
        offset: int = 0,
        user_name: str | None = None,
        database_name: str | None = None,
        date_from: str | None = None,
        date_to: str | None = None,
    ) -> dict:
        """Paginated query cost history with duration/rows."""
        selection = audit_filter(
            event_type="query",
            user_name=user_name or None,
            database_name=database_name or None,
            since=date_from,
            through=date_to,
        )
        async with metadata_transaction(actor, read_only=True) as scope:
            reader = AuditReader(scope.connection)
            total = await reader.count(selection)
            rows = await reader.events(
                selection,
                ("log_id", "query_id", "event_time", "user_name", "database_name",
                 "sql_text", "duration_ms", "rows_affected", "status", "error_message",
                 "engine_query_ids"),
                limit=limit, offset=offset,
            )
        items = [
            {
                "log_id": row["log_id"] or "",
                "query_id": row["query_id"] or "",
                "event_time": str(row["event_time"]) if row["event_time"] else "",
                "user_name": row["user_name"] or "",
                "database_name": row["database_name"],
                "sql_text": row["sql_text"] or "",
                "duration_ms": row["duration_ms"] or 0,
                "rows_affected": row["rows_affected"] or 0,
                "status": row["status"] or "",
                "error_message": row["error_message"],
                # The engine statements the event ran, for their CPU time.
                "engine_query_ids": list(row.get("engine_query_ids") or ()),
            }
            for row in rows
        ]
        return {"items": items, "total": total}

    async def get_cost_aggregation(
        self,
        *,
        actor: SecurityContext,
        group_by: str = "hour",
        date_from: str | None = None,
        date_to: str | None = None,
    ) -> list[dict]:
        """Query events by UTC hour or day for chart data."""
        selection = audit_filter(event_type="query", since=date_from, through=date_to)
        async with metadata_transaction(actor, read_only=True) as scope:
            rows = await AuditReader(scope.connection).buckets(
                selection, "day" if group_by == "day" else "hour",
            )
        return [
            {
                "period": row["period"] or "",
                "query_count": row["query_count"] or 0,
                "avg_duration_ms": round(float(row["avg_duration_ms"] or 0), 2),
                "total_rows": row["total_rows"] or 0,
                "error_count": row["error_count"] or 0,
            }
            for row in rows
        ]


monitoring_repo = MonitoringRepository()
