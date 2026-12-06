"""Monitoring service — business logic for monitoring dashboards.

Thin wrapper that delegates to the repository layer.
Add data transformation or cross-cutting concerns here as the module evolves.
"""

from uuid import UUID

from app.common.audit import write_audit_log
from app.modules.access_control.security_context import SecurityContext
from app.modules.monitoring.repository import monitoring_repo
from app.modules.monitoring.runtime_health import RuntimeHealthResponse, runtime_health_probe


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

    async def get_task_runs(self, **kwargs) -> dict:
        return await monitoring_repo.get_task_runs(**kwargs)

    async def get_tasks(self) -> list[dict]:
        return await monitoring_repo.get_tasks()

    # ── Query Cost ───────────────────────────────────────────────────

    async def get_query_cost_history(self, **kwargs) -> dict:
        return await monitoring_repo.get_query_cost_history(**kwargs)

    async def get_cost_aggregation(self, **kwargs) -> list[dict]:
        return await monitoring_repo.get_cost_aggregation(**kwargs)

    async def get_fe_metrics_summary(self, *, actor: SecurityContext) -> dict:
        from app.modules.monitoring import gateway

        if gateway.on_nova():
            return await gateway.metrics_summary(actor)
        return await monitoring_repo.get_fe_metrics_summary()

    async def get_runtime_health(self, *, actor: SecurityContext) -> RuntimeHealthResponse:
        """Read live Redis, scheduler, and worker process health."""
        return await runtime_health_probe.collect(actor)

    # ── Data Loads ───────────────────────────────────────────────────

    async def get_data_loads(self, **kwargs) -> dict:
        from .load_recovery import diagnostic

        page = await monitoring_repo.get_data_loads(**kwargs)
        return {
            **page,
            "items": [{**item, **diagnostic(item.get("error_msg"))} for item in page["items"]],
        }

    async def get_load_stats(self) -> dict:
        return await monitoring_repo.get_load_stats()

    # ── Alerts ───────────────────────────────────────────────────────

    async def get_alerts(self, *, actor: SecurityContext) -> dict:
        """Evaluate production alert rules against live engine state."""
        from app.modules.monitoring import operational_rules
        from app.modules.monitoring.alerts import evaluate_rules, summarize

        metrics = await monitoring_repo.collect_alert_metrics()
        results = evaluate_rules(metrics)
        rules = await operational_rules.list_rules(actor)
        results.extend(operational_rules.evaluate_rule(row, metrics) for row in rules)
        definitions = {str(row["rule_id"]): row for row in rules}
        summary = summarize(results, engine_reachable=metrics.engine_reachable)
        return {
            "summary": summary,
            "alerts": [{**r.as_dict(), "rule": definitions.get(r.id)} for r in results],
        }

    # ── Production readiness audit ───────────────────────────────────

    async def get_readiness(self) -> dict:
        """Run the read-only production readiness audit."""
        from app.modules.monitoring.readiness import build_report

        data = await monitoring_repo.collect_audit_input()
        return build_report(data)


monitoring_service = MonitoringService()
