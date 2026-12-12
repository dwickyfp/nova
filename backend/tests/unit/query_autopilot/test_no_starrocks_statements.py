"""Query Autopilot sends no StarRocks statement (QA D14).

StarRocks resource groups and the session variables that went with them
(``SET resource_group``, ``query_mem_limit``, ``enable_profile``) are retired:
the LakeSpace engine has none of them, and each attempt failed in the user's
query history. A sandbox experiment's budget is the gateway's
``STATEMENT_TIMEOUT``.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

from app.modules.query_autopilot.models import ActionKind
from app.modules.query_autopilot.service import AutopilotService
from tests.unit.query_autopilot.test_policy_experiments import fixtures
from tests.unit.query_autopilot.test_service import MemoryRepository, Payloads

PACKAGE = Path(__file__).resolve().parents[3] / "app" / "modules" / "query_autopilot"

#: StarRocks statements Autopilot used to send; none is LakeSpace SQL.
RETIRED = re.compile(
    r"RESOURCE\s+GROUPS?\b|SET\s+resource_group|query_mem_limit|enable_profile"
    r"|SET\s+query_timeout",
)


class _NoSQL:
    """An Autopilot SQL runner that fails the test if anything is sent."""

    def __init__(self) -> None:
        self.sent: list[str] = []

    async def execute(self, sql, *_args, **_kwargs):
        self.sent.append(sql)
        raise AssertionError(f"Autopilot sent {sql!r}")

    def connection(self, *_args, **_kwargs):
        raise AssertionError("Autopilot opened an engine connection")

    async def capabilities(self):
        raise AssertionError("Autopilot asked the engine for capabilities")


def test_autopilot_source_writes_no_resource_group_statement():
    offenders = [
        f"{path.name}:{number}: {line.strip()}"
        for path in sorted(PACKAGE.glob("*.py"))
        for number, line in enumerate(path.read_text().splitlines(), start=1)
        if RETIRED.search(line) and "LakeSpace has no" not in line
    ]
    assert offenders == []
    assert not (PACKAGE / "resource_trial.py").exists()


@pytest.mark.parametrize(
    "kind",
    [
        ActionKind.RESOURCE_GROUP,
        ActionKind.STATISTICS,
        ActionKind.HISTOGRAM,
        ActionKind.ADD_INDEX,
        ActionKind.PLAN_BASELINE,
        ActionKind.NATIVE_FEEDBACK,
        ActionKind.REFRESH_POLICY,
    ],
)
async def test_starrocks_only_experiments_are_blocked_before_any_statement(kind):
    candidate, enrollment, policy = fixtures()
    sql = _NoSQL()
    service = AutopilotService(MemoryRepository(), sql=sql, payloads=Payloads(),
                               client=object())

    outcome = await service.run_experiment(
        candidate.model_copy(update={"kind": kind}), enrollment, policy, {"id": "job"},
    )

    assert outcome["state"] == "BLOCKED" and outcome["reason"]
    assert sql.sent == []


def test_an_enrollment_needs_no_resource_group():
    _, enrollment, _ = fixtures()
    raw = enrollment.model_dump(mode="json")
    raw["budget"] = {}
    restored = type(enrollment).model_validate(raw)
    assert restored.budget.timeout_seconds == 900
