from unittest.mock import AsyncMock

import pytest

from app.modules.query.repository import QueryResult
from app.modules.query_autopilot.engine_state import compensation_sql, inspect_object
from app.modules.query_autopilot.models import ActionKind
from app.modules.query_autopilot.resource_trial import (
    trial_group_statement,
    validate_resource_baseline,
)
from app.sql_frontend.parser import parse_statement
from tests.unit.query_autopilot import test_service
from tests.unit.query_autopilot.test_policy_experiments import fixtures

setup = test_service.setup


def inventory(name="sandbox", identity="12", **overrides):
    row = {
        "name": name,
        "id": identity,
        "cpu_weight_percent": "10",
        "exclusive_cpu_percent": "null",
        "mem_limit": "10.0%",
        "concurrency_limit": "2",
        "big_query_cpu_second_limit": "0",
        "big_query_scan_rows_limit": "100000",
        "big_query_mem_limit": "0",
        "spill_mem_limit_threshold": "100%",
        "classifiers": "",
        "warehouses": "",
        **overrides,
    }
    return QueryResult(columns=list(row), rows=[list(row.values())])


def test_trial_preserves_limits_and_cannot_classify_other_clients():
    statement = trial_group_statement(
        inventory(), "sandbox", "nova_ap_trial", {"concurrency_limit": 1}
    )
    parse_statement(statement)
    assert statement.startswith(
        "CREATE RESOURCE GROUP `nova_ap_trial` TO (source_ip = '0.0.0.0/32') WITH"
    )
    assert '"mem_limit" = "0.1"' in statement
    assert '"big_query_scan_rows_limit" = "100000"' in statement
    assert '"concurrency_limit" = "1"' in statement
    assert "classifiers" not in statement


@pytest.mark.parametrize(
    "changes",
    [
        {"concurrency_limit": 0},
        {"concurrency_limit": 3},
        {"mem_limit": "20%"},
        {"big_query_scan_rows_limit": 0},
        {"warehouses": "other"},
        {"mem_limit": "NaN"},
        {"concurrency_limit": 1.5},
    ],
)
def test_budget_expansion_and_unsupported_limits_block(changes):
    with pytest.raises(ValueError, match="sandbox_resource"):
        trial_group_statement(inventory(), "sandbox", "nova_ap_trial", changes)


@pytest.mark.parametrize(
    "overrides",
    [
        {"cpu_weight_percent": "null"},
        {"cpu_weight_percent": "0"},
        {"exclusive_cpu_percent": "10"},
        {"warehouses": "other"},
        {"spill_mem_limit_threshold": "0%"},
    ],
)
def test_uncertifiable_inherited_budget_blocks(overrides):
    with pytest.raises(ValueError, match="sandbox_resource"):
        trial_group_statement(inventory(**overrides), "sandbox", "nova_ap_trial", {})


async def test_cleanup_binding_detects_replaced_group_or_new_classifier():
    candidate, _, _ = fixtures()
    candidate = candidate.model_copy(
        update={
            "kind": ActionKind.RESOURCE_GROUP,
            "owned_object": "sandbox-resource-group:nova_ap_trial",
            "parameters": {"resource_group": "nova_ap_trial", "properties": {}},
        }
    )
    sql = AsyncMock()
    sql.execute.return_value = inventory("nova_ap_trial")
    original = await inspect_object(sql, candidate, candidate.scope, object())
    for result in (
        inventory("nova_ap_trial", "13"),
        inventory("nova_ap_trial", classifiers="user=other"),
    ):
        sql.execute.return_value = result
        current = await inspect_object(sql, candidate, candidate.scope, object())
        assert current.binding != original.binding
    assert compensation_sql(candidate) == "DROP RESOURCE GROUP `nova_ap_trial`"
    with pytest.raises(ValueError, match="ownership_required"):
        compensation_sql(candidate.model_copy(update={"owned_object": None}))


@pytest.mark.parametrize("changes", [
    {"concurrency_limit": "1"}, {"mem_limit": "20%"},
    {"cpu_weight_percent": "20"}, {"big_query_scan_rows_limit": "0"},
])
def test_production_baseline_must_be_represented_in_sandbox(changes):
    with pytest.raises(ValueError, match="sandbox_resource_baseline_differs_from_production"):
        validate_resource_baseline(
            inventory("production", "38", **changes), "production", inventory(), "sandbox",
        )


def test_baseline_binds_original_group_identity_and_classifiers():
    original = validate_resource_baseline(
        inventory("production", "38", classifiers="user=alice"), "production",
        inventory(), "sandbox",
    )
    replaced = validate_resource_baseline(
        inventory("production", "39", classifiers="user=bob"), "production",
        inventory(), "sandbox",
    )
    assert original.identity == "38" and original.binding != replaced.binding
