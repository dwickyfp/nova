from unittest.mock import AsyncMock

import pytest

from app.modules.query_autopilot import actions
from app.modules.query_autopilot.models import ActionKind
from app.sql_frontend.engine.autopilot import AutopilotStructure


def structure(**changes):
    return AutopilotStructure.model_validate({
        "format": "lakespace-autopilot/1", "family": "e" * 64, "columns": ["k", "v"],
        "enrolled": [], "tables": ["prod.public.orders"], "order": [0],
        "aggregate": False, "replay": None,
        **changes,
    })


def test_ordering_requires_the_bound_columns_and_equal_rows_for_ties():
    result = structure()
    assert result.ordered(["k", "v"], [[1, 2], [1, 2]])
    with pytest.raises(ValueError, match="ties"):
        result.ordered(["k", "v"], [[1, 2], [1, 3]])
    with pytest.raises(ValueError, match="unproven"):
        result.ordered(["v", "k"], [])
    assert not structure(order=[]).ordered(["k", "v"], [])
    with pytest.raises(ValueError):
        structure(order=[2])


@pytest.mark.parametrize(("kind", "reason"), [
    (ActionKind.REFRESH_POLICY, "REFRESH ASYNC"),
    (ActionKind.REFRESH_POLICY, "SHOW CREATE"),
])
def test_native_mv_refusal_precedes_sql_generation(monkeypatch, kind, reason):
    monkeypatch.setattr(actions, "native_structure", lambda: True, raising=False)
    with pytest.raises(ValueError, match=reason):
        actions.require_native_action(kind)


def test_a_native_materialized_view_is_trialled_but_never_applied(monkeypatch):
    # It becomes a sandbox dynamic-table trial and an owner recommendation.
    monkeypatch.setattr(actions, "native_structure", lambda: True, raising=False)
    actions.require_native_action(ActionKind.MATERIALIZED_VIEW)
    with pytest.raises(ValueError, match="no transparent rewrite"):
        actions.require_native_apply(ActionKind.MATERIALIZED_VIEW)


@pytest.mark.asyncio
async def test_failed_gateway_analysis_collects_no_sample(monkeypatch):
    import hashlib
    from types import SimpleNamespace

    from app.modules.query_autopilot.telemetry import Collector, ExecutionIdentity

    collector = Collector()
    sql = "select * from inaccessible"
    identity = ExecutionIdentity(workload_digest=hashlib.sha256(sql.encode()).hexdigest())
    connection = SimpleNamespace(workload_caller=object(),
                                 autopilot_structure=AsyncMock(side_effect=ValueError("denied")))
    await collector.analyze_workload(identity, connection, sql)
    connection.autopilot_structure.assert_awaited_once_with(sql)
    assert identity.gateway_shape is None and identity.gateway_sample is None
