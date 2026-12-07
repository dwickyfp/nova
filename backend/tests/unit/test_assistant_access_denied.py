"""Frame L9: what the access card says when the engine refuses a table."""

from __future__ import annotations

from typing import Any

import pytest

from app.modules.assistant import access_denied
from app.modules.assistant.access_denied import access_denied_detail, refused_table

REFUSAL = (
    "Access denied; you need (at least one of) the SELECT privilege(s) on TABLE "
    "gl_adjustments for this operation. Please ask the admin to grant permission(s)."
)
SQL = "SELECT * FROM finance_db.gl_adjustments"
USER = {
    "username": "alice", "active_role": "ANALYST", "session_id": "s1",
    "assigned_roles": ["ANALYST", "FINANCE", "MARKETING"],
    "security_context_version": 1,
}


def test_the_query_names_the_database_of_the_refused_table() -> None:
    sql = "SELECT * FROM `finance_db`.`gl_adjustments` a JOIN sales.orders o ON 1=1"
    assert refused_table(REFUSAL, sql, "sales") == "finance_db.gl_adjustments"


def test_an_unqualified_table_takes_the_session_database() -> None:
    assert refused_table(REFUSAL, "SELECT * FROM gl_adjustments", "finance_db") == (
        "finance_db.gl_adjustments"
    )


def test_a_column_or_database_refusal_has_no_card() -> None:
    column = REFUSAL.replace("TABLE gl_adjustments", "COLUMN price")
    assert refused_table(column, "SELECT price FROM t", "db") is None
    assert refused_table("Access denied", "SELECT 1", "db") is None
    assert refused_table(None, "SELECT 1", "db") is None


def test_an_unnamed_database_has_no_card() -> None:
    assert refused_table(REFUSAL, "SELECT * FROM gl_adjustments", None) is None


class FakeAccess:
    def __init__(self, grants: dict[str, set[str]], *, fail: bool = False) -> None:
        self.grants = grants
        self.fail = fail
        self.asked: list[str] = []

    async def available_roles(self, security: Any) -> list[str]:
        if self.fail:
            raise RuntimeError("the gateway is down")
        return ["ANALYST", "FINANCE", "MARKETING"]

    async def effective_access(self, *, principal: str, active_role: str, resource: str) -> dict:
        assert principal == "alice" and resource == "finance_db.gl_adjustments"
        self.asked.append(active_role)
        return {"object_access": sorted(self.grants.get(active_role, set()))}


@pytest.fixture
def policy(monkeypatch: pytest.MonkeyPatch):
    def install(fake: FakeAccess) -> FakeAccess:
        from app.modules.access_control import service

        monkeypatch.setattr(service, "access_control_service", fake)
        return fake

    return install


async def test_the_card_lists_only_the_callers_other_roles_that_can_read(policy) -> None:
    fake = policy(FakeAccess({"FINANCE": {"SELECT"}, "MARKETING": {"INSERT"}}))
    detail = await access_denied_detail(
        USER, REFUSAL, "SELECT * FROM finance_db.gl_adjustments", None
    )
    assert detail == {
        "object": "finance_db.gl_adjustments", "role": "ANALYST", "roles_with_access": ["FINANCE"],
    }
    assert "ANALYST" not in fake.asked


async def test_a_policy_failure_leaves_only_the_request(policy) -> None:
    policy(FakeAccess({}, fail=True))
    detail = await access_denied_detail(
        USER, REFUSAL, "SELECT * FROM finance_db.gl_adjustments", None
    )
    assert detail is not None and detail["roles_with_access"] == []


async def test_no_session_means_no_card() -> None:
    assert await access_denied_detail(None, REFUSAL, "SELECT 1", "db") is None
    assert access_denied._MAX_ROLES >= 1
