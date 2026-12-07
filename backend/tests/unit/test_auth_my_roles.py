"""The caller's own roles with descriptions (phone Menu and Switch role sheet)."""

from __future__ import annotations

import asyncio
from datetime import datetime

import pytest

from app.core import redis as redis_module
from app.modules.access_control.service import access_control_service
from app.modules.auth import router as auth_router


def _user(**extra: object) -> dict:
    return {"username": "dwicky", "roles": ["ANALYST", "SALES_READ"], "active_role": "ANALYST",
            "assigned_roles": ["ANALYST", "SALES_READ"], "session_id": "s",
            "security_context_version": 1, **extra}


def test_lists_only_the_callers_roles_with_descriptions(monkeypatch: pytest.MonkeyPatch) -> None:
    async def catalog(security) -> list[dict]:
        assert security.principal == "dwicky"
        return [
            {"name": "analyst", "description": " sales and finance reads "},
            {"name": "sales_read"},
            {"name": "securityadmin", "description": "Not this caller's role"},
        ]

    monkeypatch.setattr(access_control_service, "list_roles", catalog)
    result = asyncio.run(auth_router.my_roles(_user()))
    assert [(role.name, role.description) for role in result.roles] == [
        ("ANALYST", "sales and finance reads"),
        ("SALES_READ", ""),
    ]


def test_lists_roles_without_descriptions_when_the_catalog_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def broken(security) -> list[dict]:
        raise RuntimeError("catalog down")

    monkeypatch.setattr(access_control_service, "list_roles", broken)
    result = asyncio.run(auth_router.my_roles(_user()))
    assert [(role.name, role.description) for role in result.roles] == [
        ("ANALYST", ""),
        ("SALES_READ", ""),
    ]


def test_a_new_session_records_when_it_signed_in(monkeypatch: pytest.MonkeyPatch) -> None:
    written: dict = {}

    class _Redis:
        async def hset(self, key: str, mapping: dict) -> None:
            written.update(mapping)

        async def expire(self, key: str, ttl: int) -> None:
            return None

    store = redis_module.SessionStore()
    monkeypatch.setattr(store, "_redis", _Redis())
    asyncio.run(
        store.create("dwicky", "x", ["ANALYST"], default_role="ANALYST", active_role="ANALYST")
    )
    assert datetime.fromisoformat(written["signed_in_at"]).tzinfo is not None
