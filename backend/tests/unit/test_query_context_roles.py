"""The Workspace context lists the session's roles; the user store is not read again.

The user store (``lakespace_meta.lakespace_users``) is granted to the web process only;
``/query/context`` runs in the query process, so re-reading it there is refused.
"""

from unittest.mock import AsyncMock, patch

import pytest

from app.modules.query.service import QueryService


@pytest.mark.asyncio
async def test_context_roles_come_from_the_session(monkeypatch):
    service = QueryService()
    monkeypatch.setattr(service, "_list_user_databases", AsyncMock(return_value=["lake"]))
    monkeypatch.setattr(service, "list_schemas", AsyncMock(return_value=["public"]))
    stored_roles = AsyncMock(side_effect=AssertionError("the user store was read"))
    with (
        patch("app.modules.query.service.session_password", return_value=""),
        patch("app.common.preference_store.read_values", AsyncMock(return_value={})),
        patch("app.modules.auth.service.auth_service.get_user_roles", stored_roles),
    ):
        context = await service.get_context(
            "admin", "", "ACCOUNTADMIN", roles=["SYSADMIN", "ACCOUNTADMIN"], session_id="s"
        )

    assert context["roles"] == ["ACCOUNTADMIN", "SYSADMIN"]
    assert context["databases"] == ["lake"]
    assert context["defaults"] == {"database": "lake", "schema": "public", "role": "ACCOUNTADMIN"}


@pytest.mark.asyncio
async def test_role_completions_filter_the_session_roles():
    service = QueryService()
    with patch("app.modules.query.service.session_password", return_value=""):
        result = await service.get_completions(
            username="admin", encrypted_password="", kind="role", prefix="sys",
            roles=["ACCOUNTADMIN", "SYSADMIN"],
        )
    assert [item["label"] if isinstance(item, dict) else item for item in result["items"]] == [
        "SYSADMIN"
    ]
