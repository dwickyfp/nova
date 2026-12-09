from unittest.mock import AsyncMock

import pytest

from app.modules.query.repository import QueryResult
from app.modules.query_autopilot.engine_state import (
    baseline_state,
    compensation_sql,
    inspect_object,
)
from app.modules.query_autopilot.models import ActionKind
from tests.unit.query_autopilot import test_service
from tests.unit.query_autopilot.test_policy_experiments import fixtures

setup = test_service.setup


def baseline(identifier="12", *, enabled="Y", query_ms="1"):
    return QueryResult(
        columns=["Id", "global", "enable", "bindSQL", "planSQL", "source", "updateTime", "queryMs"],
        rows=[[identifier, "Y", enabled, "bound", "planned", "USER", "2026-10-01", query_ms]],
    )


def test_baseline_identity_ignores_runtime_cost_but_detects_definition_changes():
    original = baseline_state(baseline())
    assert original.exists and original.ready and original.identity == "12"
    assert original.binding == baseline_state(baseline(query_ms="50")).binding
    assert original.binding != baseline_state(baseline(enabled="N")).binding
    assert not baseline_state(baseline(), "99").exists
    with pytest.raises(ValueError, match="ambiguous"):
        baseline_state(QueryResult(columns=baseline().columns, rows=baseline().rows * 2))
    with pytest.raises(ValueError, match="truncated"):
        baseline_state(
            QueryResult(columns=baseline().columns, rows=baseline().rows, truncated=True)
        )


async def test_baseline_compensation_reads_only_exact_owned_id():
    candidate, _, _ = fixtures()
    candidate = candidate.model_copy(
        update={"kind": ActionKind.PLAN_BASELINE, "owned_object": "baseline:12"}
    )
    sql = AsyncMock()
    sql.execute.return_value = baseline()
    state = await inspect_object(sql, candidate, candidate.scope, object())
    assert state.identity == "12"
    assert sql.execute.call_args.args[0] == "SHOW BASELINE WHERE Id = 12"
    assert compensation_sql(candidate) == "DROP BASELINE 12"
    with pytest.raises(ValueError, match="identity_required"):
        compensation_sql(candidate.model_copy(update={"owned_object": "baseline:12;DROP TABLE x"}))


@pytest.mark.parametrize(
    "target,database",
    [
        ("sales.public.orders", "sales"),
        ("`sales`.`public`.`orders`", "sales"),
        ("public.orders", "scope_db"),
        ("orders", "scope_db"),
    ],
)
def test_index_compensation_drops_in_the_target_database_not_its_schema(target, database):
    candidate, _, _ = fixtures()
    candidate = candidate.model_copy(
        update={
            "kind": ActionKind.ADD_INDEX,
            "targets": [target],
            "parameters": {"name": "lakespace_ap_orders_idx"},
            "scope": candidate.scope.model_copy(update={"database": "scope_db"}),
        }
    )
    assert compensation_sql(candidate) == (
        f"ALTER TABLE `{database}`.`orders` DROP INDEX `lakespace_ap_orders_idx`"
    )


@pytest.mark.parametrize(
    "change,expected",
    [
        ({}, True),
        ({"last_refresh_state": "FAILED"}, False),
        ({"last_refresh_state": "RUNNING"}, False),
        ({"is_active": "false"}, False),
        ({"query_rewrite_status": "INVALID"}, False),
        ({"last_refresh_error_code": "1"}, False),
        ({"last_refresh_error_message": "Refresh failed"}, False),
        ({"last_freshness_confirmed_at": None}, False),
        ({"last_refresh_time": "2026-10-01 12:01:00"}, False),
        ({"base_table_refresh_version_times": "{}"}, False),
        ({"base_table_refresh_version_times": "[]"}, False),
        ({"base_table_refresh_version_times": "invalid"}, False),
        ({"base_table_refresh_version_times": '{"facts":"2026-10-01 12:01:00"}'}, False),
        ({"base_table_refresh_version_times": '{"facts":null}'}, False),
    ],
)
def test_skipped_refresh_requires_explicit_engine_freshness(change, expected):
    from app.modules.query_autopilot.engine_state import materialized_view_ready

    data = {
        "is_active": "true",
        "last_refresh_state": "SKIPPED",
        "query_rewrite_status": "VALID",
        "last_refresh_error_code": "0",
        "last_refresh_error_message": "",
        "last_refresh_time": "2026-10-01 11:59:00",
        "last_freshness_confirmed_at": "2026-10-01 12:00:00",
        "base_table_refresh_version_times": '{"facts":"2026-10-01 11:59:00"}',
        **change,
    }
    assert materialized_view_ready(data) is expected
