"""Who may refresh one catalog: security admin, the owning role, or REFRESH on it."""

from __future__ import annotations

from unittest.mock import AsyncMock

import pytest

from app.modules.access_control.security_context import SecurityContext
from app.modules.catalog import refresh_access
from app.modules.catalog.refresh_access import may_refresh, refresh_granted
from app.modules.catalog.sources import describe_catalog_source

ANALYST = SecurityContext("alice", "ANALYST")
ADMIN = SecurityContext("sara", "SECURITYADMIN")


def rule(resources, roles, accesses, *, enabled=True, policy_type=0):
    return {
        "isEnabled": enabled,
        "policyType": policy_type,
        "resources": {key: {"values": values} for key, values in resources.items()},
        "policyItems": [{"roles": roles, "accesses": [{"type": a, "isAllowed": True}
                                                      for a in accesses]}],
    }


CATALOG_RULE = rule({"catalog": ["snowflake_prod"], "database": ["*"]}, ["ANALYST"],
                    ["refresh", "select"])


@pytest.mark.parametrize(
    ("policies", "granted"),
    [
        ([CATALOG_RULE], True),
        ([rule({"catalog": ["snowflake_*"]}, ["analyst"], ["REFRESH"])], True),
        # A schema or table rule does not reach the catalog itself.
        ([rule({"catalog": ["snowflake_prod"], "database": ["ANALYTICS"]}, ["ANALYST"],
               ["refresh"])], False),
        ([rule({"catalog": ["snowflake_prod"]}, ["ANALYST"], ["select"])], False),
        ([rule({"catalog": ["snowflake_prod"]}, ["DATA_ENG"], ["refresh"])], False),
        ([rule({"catalog": ["other"]}, ["ANALYST"], ["refresh"])], False),
        ([{**CATALOG_RULE, "isEnabled": False}], False),
        ([{**CATALOG_RULE, "policyType": 1}], False),
    ],
)
def test_refresh_is_granted_only_by_an_enabled_catalog_rule(policies, granted):
    assert refresh_granted(policies, "ANALYST", "snowflake_prod") is granted


async def test_a_security_admin_may_refresh_without_reading_owner_or_rules(monkeypatch):
    owner = AsyncMock()
    monkeypatch.setattr(refresh_access, "_owner_role", owner)
    assert await may_refresh(ADMIN, "lake") is True
    assert await may_refresh(ADMIN, None) is True
    owner.assert_not_awaited()


async def test_every_catalog_at_once_stays_with_security_admins():
    assert await may_refresh(ANALYST, None) is False


async def test_the_owning_role_may_refresh(monkeypatch):
    monkeypatch.setattr(refresh_access, "_owner_role", AsyncMock(return_value="analyst"))
    granted = AsyncMock()
    monkeypatch.setattr(refresh_access, "_granted_refresh", granted)
    assert await may_refresh(ANALYST, "lake") is True
    granted.assert_not_awaited()


async def test_another_role_needs_refresh_on_the_catalog(monkeypatch):
    monkeypatch.setattr(refresh_access, "_owner_role", AsyncMock(return_value="DATA_ENG"))
    monkeypatch.setattr(refresh_access, "_granted_refresh", AsyncMock(return_value=False))
    assert await may_refresh(ANALYST, "lake") is False


async def test_an_unreadable_owner_or_rule_refuses(monkeypatch):
    monkeypatch.setattr(refresh_access, "_owner_role", AsyncMock(side_effect=RuntimeError()))
    assert await may_refresh(ANALYST, "lake") is False


def test_sign_in_method_names_the_method_never_a_credential():
    assert describe_catalog_source("snowflake").sign_in_method == "access token"
    assert describe_catalog_source("postgres").sign_in_method == "password"
    assert describe_catalog_source("internal").sign_in_method is None
