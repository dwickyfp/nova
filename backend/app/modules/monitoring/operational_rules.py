from datetime import UTC, datetime
from typing import Literal
from uuid import UUID

from fastapi import HTTPException
from psycopg.types.json import Jsonb
from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.common import roles
from app.core.metadata_scope import metadata_transaction
from app.modules.access_control.security_context import SecurityContext
from app.modules.monitoring import health_samples
from app.modules.monitoring.alerts import AlertMetrics, AlertResult

MANAGERS = ("OPS_ADMIN", "ACCOUNTADMIN", "SECURITYADMIN")
Signal = Literal[
    "be.disk_used_pct", "query.latency_p95_ms", "query.error_ratio", "job.compaction_failures"
]
SIGNALS = {
    "be.disk_used_pct": ("storage", "be_disk_used_pct_max"),
    "query.latency_p95_ms": ("query", "query_latency_p95_ms"),
    "query.error_ratio": ("query", "query_err_rate"),
    "job.compaction_failures": ("jobs", "be_compaction_failures"),
}


class OperationalRule(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=128)
    signal: Signal
    direction: Literal["above", "below"]
    threshold: float = Field(ge=0, le=1_000_000_000, allow_inf_nan=False)
    severity: Literal["warning", "critical"]
    duration_minutes: Literal[0, 5, 10, 15, 30, 60] = 0

    @model_validator(mode="after")
    def validate_threshold(self):
        if self.signal == "be.disk_used_pct" and self.threshold > 100:
            raise ValueError("Disk usage must be between zero and 100 percent")
        if self.signal == "query.error_ratio" and self.threshold > 1:
            raise ValueError("Query error ratio must be between zero and one")
        return self


class RuleChange(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: int = Field(ge=0)
    definition: OperationalRule


def authorize(actor: SecurityContext) -> None:
    if actor.principal_type != "USER" or not roles.is_any_role(actor.active_role, MANAGERS):
        raise HTTPException(403, "Your active role cannot manage operational alert rules")


async def list_rules(actor: SecurityContext, *, deleted: bool = False) -> list[dict]:
    if deleted or not roles.is_any_role(actor.active_role, ("user_admin", "security_admin")):
        authorize(actor)
    async with metadata_transaction(actor, read_only=True) as scope:
        cursor = await scope.connection.execute(
            "SELECT DISTINCT ON (rule_id) rule_id,revision,definition,previous_definition,"
            "changed_at "
            "FROM lakespace_meta.operational_alert_revisions ORDER BY rule_id,revision DESC"
        )
        rows = await cursor.fetchall()
        rules = [dict(row) for row in rows if (row["definition"] is None) == deleted]
        if not deleted and rules:
            samples = await health_samples.observations(scope.connection)
            now = datetime.now(UTC)
            for rule in rules:
                after_change = [
                    sample for sample in samples if sample["minute"] >= rule["changed_at"]
                ]
                rule["state"] = health_samples.history(rule["definition"], after_change, now=now)
        return rules


async def change_rule(
    actor: SecurityContext,
    rule_id: UUID,
    revision: int,
    action: str,
    definition: OperationalRule | None = None,
) -> dict:
    authorize(actor)
    async with metadata_transaction(actor) as scope:
        cursor = await scope.connection.execute(
            "INSERT INTO "
            "lakespace_meta.operational_alert_revisions(rule_id,revision,action,definition) "
            "VALUES (%s,%s,%s,%s) RETURNING rule_id,revision,definition,previous_definition",
            (rule_id, revision + 1, action, Jsonb(definition.model_dump()) if definition else None),
        )
        row = await cursor.fetchone()
        if row is None:
            raise RuntimeError("The alert rule change did not return a revision")
        return dict(row)


def evaluate_rule(row: dict, metrics: AlertMetrics) -> AlertResult:
    rule = OperationalRule.model_validate(row["definition"])
    category, key = SIGNALS[rule.signal]
    value = getattr(metrics, key)
    status = "unknown"
    if value is not None:
        crossed = value > rule.threshold if rule.direction == "above" else value < rule.threshold
        if rule.duration_minutes and crossed:
            state = row.get("state") or {}
            status = (
                "unknown"
                if state.get("value") is None
                else ("firing" if state.get("firing_since") else "ok")
            )
        else:
            status = "firing" if crossed else "ok"
    return AlertResult(
        str(row["rule_id"]),
        rule.name,
        category,
        rule.severity,
        status,
        value,
        f"{rule.direction} {rule.threshold:g}",
        rule.signal,
    )
