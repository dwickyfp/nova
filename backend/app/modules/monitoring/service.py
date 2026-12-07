"""Monitoring service — business logic for monitoring dashboards.

Thin wrapper that delegates to the repository layer.
Add data transformation or cross-cutting concerns here as the module evolves.
"""

import logging
from uuid import UUID

from fastapi import HTTPException

from app.common.audit import write_audit_log
from app.core.metadata_db import MetadataUnavailable
from app.modules.access_control.security_context import SecurityContext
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
        from app.modules.monitoring import gateway

        if gateway.on_nova():
            return await gateway.active_queries(actor)
        return await monitoring_repo.get_active_queries(actor=actor)

    async def kill_query(self, connection_id: int | str, *, actor: SecurityContext) -> bool:
        """Stop a statement: a StarRocks connection ID, or a LakeSpace query ID."""
        from app.modules.monitoring import gateway


        native = gateway.on_nova()
        try:
            target = str(UUID(str(connection_id))) if native else str(int(connection_id))
        except (TypeError, ValueError):
            return False
        if native and target != str(connection_id).lower():
            return False
        if not native and int(target) <= 0:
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
            stopped = (
                await gateway.cancel_query(actor, target) if native
                else await monitoring_repo.kill_query(int(target), actor=actor)
            )
        except Exception:
            await audit("UNKNOWN", request_id)
            raise
        await audit("SUCCESS" if stopped else "UNCONFIRMED", request_id)
        return stopped

    # ── Tasks ────────────────────────────────────────────────────────

    async def get_task_runs(self, *, actor: SecurityContext, **kwargs) -> dict:
        from app.modules.monitoring import gateway

        if gateway.on_nova():
            return await gateway.task_runs(actor, **kwargs)
        return await monitoring_repo.get_task_runs(**kwargs)

    async def get_tasks(self, *, actor: SecurityContext) -> list[dict]:
        from app.modules.monitoring import gateway

        if gateway.on_nova():
            return await gateway.tasks(actor)
        return await monitoring_repo.get_tasks()

    # ── Query Cost ───────────────────────────────────────────────────

    async def get_query_cost_history(self, **kwargs) -> dict:
        """Cost history; each event's ``cpu_time_ms`` on LakeSpace, else None.

        On LakeSpace the CPU time is the sum over the event's engine statements
        the caller may see in ``SHOW QUERIES`` (their own, or everyone's under
        ``ACCOUNTADMIN``); None when none of them is visible or counted.
        """
        from app.modules.monitoring import gateway

        result = await monitoring_repo.get_query_cost_history(**kwargs)
        cpu: dict[str, int] = {}
        if gateway.on_nova() and any(i["engine_query_ids"] for i in result["items"]):
            cpu = await gateway.cpu_times(kwargs["actor"])
        for item in result["items"]:
            ids = [str(q).lower() for q in item.pop("engine_query_ids", None) or ()]
            known = [cpu[q] for q in ids if q in cpu]
            item["cpu_time_ms"] = sum(known) if known else None
        return result

    async def get_cost_aggregation(self, **kwargs) -> list[dict]:
        return await monitoring_repo.get_cost_aggregation(**kwargs)

    async def get_fe_metrics_summary(self, *, actor: SecurityContext) -> dict:
        from app.modules.monitoring import gateway

        if gateway.on_nova():
            return await gateway.metrics_summary(actor)
        return await monitoring_repo.get_fe_metrics_summary()

    async def get_runtime_health(self, *, actor: SecurityContext) -> RuntimeHealthResponse:
        """Read live gateway readiness and Redis, scheduler and worker health."""
        return await runtime_health_probe.collect(actor)

    # ── Data Loads ───────────────────────────────────────────────────

    async def get_data_loads(self, *, actor: SecurityContext, **kwargs) -> dict:
        from app.modules.monitoring import gateway

        from .load_recovery import diagnostic

        if gateway.on_nova():
            # The gateway reports an error code and where a rejected row is,
            # never the row's values, so its loads need no redaction.
            return await gateway.loads(actor, **kwargs)
        page = await monitoring_repo.get_data_loads(**kwargs)
        return {
            **page,
            "items": [{**item, **diagnostic(item.get("error_msg"))} for item in page["items"]],
        }

    async def get_load_stats(self, *, actor: SecurityContext) -> dict:
        from app.modules.monitoring import gateway

        if gateway.on_nova():
            return await gateway.load_stats(actor)
        return await monitoring_repo.get_load_stats()

    # ── Alerts ───────────────────────────────────────────────────────

    async def get_alerts(self, *, actor: SecurityContext) -> dict:
        """Evaluate production alert rules against live engine state.

        On the LakeSpace gateway the rule set is the gateway's own: its
        readiness, error rate and latency, read as the caller. Operational
        alert rules defined in Operations are evaluated on both paths.
        """
        from app.modules.monitoring import gateway, operational_rules
        from app.modules.monitoring.alerts import (
            LAKESPACE_ALERT_RULES,
            evaluate_rules,
            summarize,
        )

        if gateway.on_nova():
            metrics = await gateway.alert_metrics(actor)
            results = evaluate_rules(metrics, LAKESPACE_ALERT_RULES)
        else:
            metrics = await monitoring_repo.collect_alert_metrics()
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
        """Run the read-only production readiness audit.

        On the LakeSpace gateway the audit is the gateway's own, read as the
        caller; nothing reaches StarRocks.
        """
        from app.modules.monitoring import gateway
        from app.modules.monitoring.readiness import build_gateway_report, build_report

        if gateway.on_nova():
            return build_gateway_report(await gateway.readiness_input(actor))
        data = await monitoring_repo.collect_audit_input()
        return build_report(data)


monitoring_service = MonitoringService()
