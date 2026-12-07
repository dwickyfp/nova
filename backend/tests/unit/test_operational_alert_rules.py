from unittest.mock import AsyncMock
from uuid import uuid4

import pytest

from app.modules.monitoring import operational_rules
from app.modules.monitoring.alerts import AlertMetrics
from tests.unit.test_monitoring_rbac import ADMIN_USER, PREFIX, _as, app  # noqa: F401

DEFINITION = {"name": "Query latency", "signal": "query.latency_p95_ms", "direction": "above",
              "threshold": 5000, "severity": "warning"}


@pytest.mark.parametrize(("method", "suffix", "revision", "action"), [
    ("PUT", "", 0, "create"), ("PUT", "", 1, "change"),
    ("DELETE", "?revision=2", 2, "delete"), ("POST", "/restore?revision=3", 3, "restore"),
])
def test_ops_admin_manages_operational_rules(app, monkeypatch, method, suffix, revision, action):  # noqa: F811
    rule_id = uuid4()
    write = AsyncMock(return_value={"revision": revision + 1})
    monkeypatch.setattr(operational_rules, "change_rule", write)
    body = {"revision": revision, "definition": DEFINITION} if method == "PUT" else None
    route = f"{PREFIX}/alerts/rules/{rule_id}{suffix}"
    user = {**ADMIN_USER, "roles": ["OPS_ADMIN"], "active_role": "OPS_ADMIN"}
    with _as(app, user) as client:
        assert client.request(method, route, json=body).status_code == 200
    actor, target, expected, command, *_ = write.await_args.args
    assert actor.active_role == "OPS_ADMIN"
    assert (target, expected, command) == (rule_id, revision, action)
    analyst = {**user, "roles": ["OPS_ADMIN", "ANALYST"], "active_role": "ANALYST"}
    with _as(app, analyst) as client:
        assert client.request(method, route, json=body).status_code == 403
    write.assert_awaited_once()


@pytest.mark.parametrize("signal", [
    "security.failed_logins", "access.role_changes",
    # The gateway has no backend disks or compaction jobs.
    "be.disk_used_pct", "job.compaction_failures",
])
def test_ops_admin_cannot_create_or_reclassify_security_rules(app, monkeypatch, signal):  # noqa: F811
    write = AsyncMock()
    monkeypatch.setattr(operational_rules, "change_rule", write)
    user = {**ADMIN_USER, "roles": ["OPS_ADMIN"], "active_role": "OPS_ADMIN"}
    with _as(app, user) as client:
        for revision in (0, 1):
            response = client.put(f"{PREFIX}/alerts/rules/{uuid4()}", json={
                "revision": revision, "definition": {**DEFINITION, "signal": signal},
            })
            assert response.status_code == 422
    write.assert_not_awaited()


def test_latency_rule_evaluates_observations_and_unknown_values():
    row = {"rule_id": uuid4(), "definition": DEFINITION}
    for actual, expected in [(5000, "ok"), (6200, "firing"), (None, "unknown")]:
        metrics = AlertMetrics(query_latency_p95_ms=actual)
        assert operational_rules.evaluate_rule(row, metrics).status == expected


def test_error_ratio_rule_refuses_a_threshold_above_one():
    with pytest.raises(ValueError, match="between zero and one"):
        operational_rules.OperationalRule.model_validate(
            {**DEFINITION, "signal": "query.error_ratio", "threshold": 2})


def test_feed_uses_sustained_observations_and_separates_incidents_after_gaps():
    from datetime import UTC, datetime, timedelta

    from app.modules.monitoring.health_samples import history

    start = datetime(2026, 11, 30, tzinfo=UTC)
    rows = [{"minute": start + timedelta(minutes=i), "query_latency_ms": value}
            for i, value in [(0, 6200), (1, 6200), (2, 6200), (3, None), (5, 6200), (6, 6200),
                             (7, 6200)]]
    definition = {**DEFINITION, "duration_minutes": 2}
    assert history(definition, rows, now=rows[-1]["minute"]) == {
        "samples": 7, "warnings": 2, "longest_minutes": 2, "value": 6200,
        "firing_since": rows[-1]["minute"],
    }
    stale = history(definition, rows, now=start + timedelta(minutes=10))
    assert stale["value"] is None and stale["firing_since"] is None


async def test_rule_write_rolls_back_when_insert_returns_no_revision(monkeypatch):
    from contextlib import asynccontextmanager
    from types import SimpleNamespace

    from app.common.metadata_actors import session_actor

    actor = session_actor({**ADMIN_USER, "roles": ["OPS_ADMIN"], "active_role": "OPS_ADMIN"})
    cursor = AsyncMock()
    cursor.fetchone.return_value = None
    connection = SimpleNamespace(execute=AsyncMock(return_value=cursor))
    errors = []

    @asynccontextmanager
    async def transaction(caller):
        assert caller == actor
        try:
            yield SimpleNamespace(connection=connection)
        except RuntimeError as exc:
            errors.append(exc)
            raise

    monkeypatch.setattr(operational_rules, "metadata_transaction", transaction)
    with pytest.raises(RuntimeError, match="did not return a revision") as error:
        await operational_rules.change_rule(actor, uuid4(), 1, "delete")
    assert errors == [error.value]


async def test_the_sampler_records_the_gateways_readiness_error_ratio_and_latency(monkeypatch):
    from contextlib import asynccontextmanager
    from types import SimpleNamespace

    from app.modules.monitoring import gateway, health_samples

    async def sampled():
        return AlertMetrics(gateway_serving=True, query_err_rate=0.25, query_latency_p95_ms=40.0)

    connection = SimpleNamespace(execute=AsyncMock())

    @asynccontextmanager
    async def transaction(caller):
        assert caller == health_samples.SAMPLER
        yield SimpleNamespace(connection=connection)

    monkeypatch.setattr(gateway, "sampled_metrics", sampled)
    monkeypatch.setattr(health_samples, "metadata_transaction", transaction)
    await health_samples.sample()
    insert = connection.execute.await_args_list[0].args
    assert "(gateway_ready,query_latency_ms,query_error_ratio)" in insert[0]
    assert insert[1] == (True, 40.0, 0.25)
