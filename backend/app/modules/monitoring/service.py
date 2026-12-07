"""Monitoring service: business logic for the monitoring pages.

Engine state (running statements, tasks, loads, metrics, alerts and the
readiness audit) is read from the LakeSpace gateway in the caller's own
session (``gateway.py``). History, audit and cost are read from metadata
(``repository.py``).
"""

import logging
from uuid import UUID

from fastapi import HTTPException

from app.common.audit import write_audit_log
from app.core.metadata_db import MetadataUnavailable
from app.modules.access_control.security_context import SecurityContext
from app.modules.monitoring import gateway
from app.modules.monitoring.repository import monitoring_repo
from app.modules.monitoring.runtime_health import RuntimeHealthResponse, runtime_health_probe

logger = logging.getLogger(__name__)


class MonitoringService:
    """Orchestrate monitoring queries with optional business logic."""

    # ── Query History ────────────────────────────────────────────────

    async def get_query_history(self, **kwargs) -> dict:
        return await monitoring_repo.get_query_history(**kwargs)

    async def get_query_history_stats(self, **kwargs) -> dict:
        return await monitoring_repo.get_query_history_stats(**kwargs)

    # ── Audit Trail ──────────────────────────────────────────────────

    async def get_audit_trail(self, **kwargs) -> dict:
        return await monitoring_repo.get_audit_trail(**kwargs)

    # ── Active Queries ───────────────────────────────────────────────

    async def get_active_queries(self, *, actor: SecurityContext) -> list[dict]:
        return await gateway.active_queries(actor)

    async def kill_query(self, query_id: str, *, actor: SecurityContext) -> bool:
        """Stop a statement by its LakeSpace query ID, in the caller's session."""
        try:
            target = str(UUID(str(query_id)))
        except (TypeError, ValueError):
            return False
        if target != str(query_id).lower():
            return False

        async def audit(status: str, request_id: str | None = None) -> str:
            return await write_audit_log(
                event_type="monitoring", action="STOP_QUERY", object_type="QUERY",
                object_name=target, status=status, user_name=actor.principal,
                active_role=actor.active_role, session_id=actor.session_id,
                security_context_version=actor.security_context_version, query_id=request_id,
            )

        request_id = await audit("STARTED")
        try:
            stopped = await gateway.cancel_query(actor, target)
        except Exception:
            await audit("UNKNOWN", request_id)
            raise
        await audit("SUCCESS" if stopped else "UNCONFIRMED", request_id)
        return stopped

    # ── Tasks ────────────────────────────────────────────────────────

    async def get_task_runs(self, *, actor: SecurityContext, **kwargs) -> dict:
        return await gateway.task_runs(actor, **kwargs)

    async def get_tasks(self, *, actor: SecurityContext) -> list[dict]:
        return await gateway.tasks(actor)

    # ── Query Cost ───────────────────────────────────────────────────

    async def get_query_cost_history(self, **kwargs) -> dict:
        """Cost history with each event's ``cpu_time_ms``.

        The CPU time is the sum over the event's engine statements the caller
        may see in ``SHOW QUERIES`` (their own, or everyone's under
        ``ACCOUNTADMIN``); None when none of them is visible or counted.
        """
        result = await monitoring_repo.get_query_cost_history(**kwargs)
        cpu: dict[str, int] = {}
        if any(i["engine_query_ids"] for i in result["items"]):
            cpu = await gateway.cpu_times(kwargs["actor"])
        for item in result["items"]:
            ids = [str(q).lower() for q in item.pop("engine_query_ids", None) or ()]
            known = [cpu[q] for q in ids if q in cpu]
            item["cpu_time_ms"] = sum(known) if known else None
        return result

    async def get_cost_aggregation(self, **kwargs) -> list[dict]:
        return await monitoring_repo.get_cost_aggregation(**kwargs)

    async def get_fe_metrics_summary(self, *, actor: SecurityContext) -> dict:
        return await gateway.metrics_summary(actor)

    async def get_runtime_health(self, *, actor: SecurityContext) -> RuntimeHealthResponse:
        """Read live gateway readiness and Redis, scheduler and worker health."""
        return await runtime_health_probe.collect(actor)

    # ── Data Loads ───────────────────────────────────────────────────

    async def get_data_loads(self, *, actor: SecurityContext, **kwargs) -> dict:
        # The gateway reports an error code and where a rejected row is,
        # never the row's values, so its loads need no redaction.
        return await gateway.loads(actor, **kwargs)

    async def get_load_stats(self, *, actor: SecurityContext) -> dict:
        return await gateway.load_stats(actor)

    # ── Alerts ───────────────────────────────────────────────────────

    async def get_alerts(self, *, actor: SecurityContext) -> dict:
        """Evaluate the alert rules against the gateway's live state.

        The built-in rules read the gateway's readiness, error rate and
        latency as the caller. Operational alert rules defined in Operations
        are evaluated with them.
        """
        from app.modules.monitoring import operational_rules
        from app.modules.monitoring.alerts import evaluate_rules, summarize

        metrics = await gateway.alert_metrics(actor)
        results = evaluate_rules(metrics)
        try:
            rules = await operational_rules.list_rules(actor)
        except HTTPException as exc:
            # A role that may read alerts but not manage operational rules
            # sees the built-in rules only.
            if exc.status_code != 403:
                raise
            rules = []
        except MetadataUnavailable:
            # The engine's own rules still answer while metadata is down.
            logger.warning("Operational alert rules are unavailable")
            rules = []
        results.extend(operational_rules.evaluate_rule(row, metrics) for row in rules)
        definitions = {str(row["rule_id"]): row for row in rules}
        summary = summarize(results, engine_reachable=metrics.engine_reachable)
        return {
            "summary": summary,
            "alerts": [{**r.as_dict(), "rule": definitions.get(r.id)} for r in results],
        }

    # ── Production readiness audit ───────────────────────────────────

    async def get_readiness(self, *, actor: SecurityContext) -> dict:
        """Run the read-only production readiness audit on the gateway, as the caller."""
        from app.modules.monitoring.readiness import build_gateway_report

        return build_gateway_report(await gateway.readiness_input(actor))


monitoring_service = MonitoringService()
