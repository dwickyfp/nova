from unittest.mock import AsyncMock
from uuid import uuid4

import pytest

from app.modules.monitoring import operational_rules
from app.modules.monitoring.alerts import AlertMetrics
from tests.unit.test_monitoring_rbac import ADMIN_USER, PREFIX, _as, app  # noqa: F401

DEFINITION = {"name": "Backend disk usage", "signal": "be.disk_used_pct", "direction": "above",
              "threshold": 85, "severity": "warning"}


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


@pytest.mark.parametrize("signal", ["security.failed_logins", "access.role_changes"])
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


def test_disk_rule_evaluates_observations_and_unknown_values():
    row = {"rule_id": uuid4(), "definition": DEFINITION}
    for actual, expected in [(85, "ok"), (87, "firing"), (None, "unknown")]:
        metrics = AlertMetrics(be_disk_used_pct_max=actual)
        assert operational_rules.evaluate_rule(row, metrics).status == expected


def test_feed_uses_sustained_observations_and_separates_incidents_after_gaps():
    from datetime import UTC, datetime, timedelta

    from app.modules.monitoring.health_samples import history

    start = datetime(2026, 11, 30, tzinfo=UTC)
    rows = [{"minute": start + timedelta(minutes=i), "disk_used_pct": value}
            for i, value in [(0, 87), (1, 87), (2, 87), (3, None), (5, 87), (6, 87), (7, 87)]]
    definition = {**DEFINITION, "duration_minutes": 2}
    assert history(definition, rows, now=rows[-1]["minute"]) == {
        "samples": 7, "warnings": 2, "longest_minutes": 2, "value": 87,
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
