"""0093: per-person MCP sign-ins on the real PG17 fixture.

Each person's tokens are theirs alone; runs under that person read and refresh
them; a user administrator removes a removed person's rows without reading
them; nothing is stored in the clear.
"""

from __future__ import annotations

import re
from datetime import UTC, datetime, timedelta

import pytest

from app.core.metadata_db import (
    MetadataIntegrityViolation,
    MetadataOperationFailed,
    MetadataPermissionDenied,
)
from app.core.metadata_schema import MIGRATION_DIRECTORY, load_migrations
from tests.integration.test_metadata_agents import agents  # noqa: F401
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401

pytestmark = pytest.mark.metadata_pg

STATE = "s" * 43


async def _save(repo, server_id="srv-1", token="enc:access-a"):
    await repo.mcp_oauth_save(server_id, access_token=token, refresh_token="enc:refresh-a",
                              expires_at=datetime.now(UTC) + timedelta(hours=1),
                              scope="tickets.read")


async def test_tokens_belong_to_one_person(agents):  # noqa: F811
    async with agents.transaction(name="ana") as (repo, _):
        await _save(repo)
        await _save(repo, token="enc:access-b")  # a second sign-in replaces the first
        assert (await repo.mcp_oauth_token("srv-1"))["access_token"] == "enc:access-b"
    async with agents.transaction(name="bo") as (repo, conn):
        assert await repo.mcp_oauth_token("srv-1") is None
        assert await repo.mcp_oauth_connections() == []
        # Nothing of Ana's is visible, changeable or removable, directly either.
        cursor = await conn.execute("SELECT count(*) AS n FROM "
                                    "lakespace_meta.config_mcp_oauth_tokens")
        assert (await cursor.fetchall()) == [{"n": 0}]
        cursor = await conn.execute(
            "UPDATE lakespace_meta.config_mcp_oauth_tokens SET access_token='enc:mine'")
        assert cursor.rowcount == 0
        assert await repo.mcp_oauth_disconnect() == 0
    with pytest.raises(MetadataPermissionDenied):
        async with agents.transaction(name="bo") as (_, conn):
            await conn.execute(
                "INSERT INTO lakespace_meta.config_mcp_oauth_tokens "
                "(server_id,user_name,access_token)"
                " VALUES ('srv-1','ana','enc:planted')")
    async with agents.transaction(name="ana", read_only=True) as (repo, _):
        [row] = await repo.mcp_oauth_connections()
        assert row["server_id"] == "srv-1" and row["renews"] is True
        assert "access_token" not in row and "refresh_token" not in row


async def test_runs_under_the_person_read_and_refresh(agents):  # noqa: F811
    async with agents.transaction(name="ana") as (repo, _):
        await _save(repo)
    for workload in ("agent", "automation"):
        async with agents.transaction(workload, name="ana") as (repo, _):
            assert (await repo.mcp_oauth_token("srv-1"))["access_token"].startswith("enc:")
            assert await repo.mcp_oauth_refreshed(
                "srv-1", access_token=f"enc:{workload}", refresh_token=None,
                expires_at=datetime.now(UTC) + timedelta(hours=1)) is True
        async with agents.transaction(workload, name="bo") as (repo, _):
            assert await repo.mcp_oauth_token("srv-1") is None
            assert await repo.mcp_oauth_refreshed(
                "srv-1", access_token="enc:x", refresh_token=None, expires_at=None) is False
    # A run cannot create or delete a sign-in: only the person, in the web process.
    with pytest.raises(MetadataPermissionDenied):
        async with agents.transaction("agent", name="ana") as (repo, _):
            await _save(repo, server_id="srv-2")
    with pytest.raises(MetadataPermissionDenied):
        async with agents.transaction("agent", name="ana") as (repo, _):
            await repo.mcp_oauth_disconnect()
    async with agents.transaction(name="ana") as (repo, _):
        row = await repo.mcp_oauth_token("srv-1")
        assert row["access_token"] == "enc:automation" and row["refresh_token"] == "enc:refresh-a"


async def test_a_sign_in_in_progress_is_one_persons_and_used_once(agents):  # noqa: F811
    async with agents.transaction(name="ana") as (repo, _):
        await repo.mcp_oauth_begin(state=STATE, server_id="srv-1", code_verifier="enc:v",
                                   nonce="n" * 22, redirect_uri="http://x/cb")
    async with agents.transaction(name="bo") as (repo, _):
        assert await repo.mcp_oauth_take(STATE) is None
    async with agents.transaction(name="ana") as (repo, _):
        taken = await repo.mcp_oauth_take(STATE)
        assert taken["server_id"] == "srv-1" and taken["nonce"] == "n" * 22
        assert await repo.mcp_oauth_take(STATE) is None
        await repo.mcp_oauth_begin(state=STATE, server_id="srv-1", code_verifier="enc:v",
                                   nonce="n" * 22, redirect_uri="http://x/cb")
    await agents.admin("ALTER TABLE lakespace_meta.config_mcp_oauth_pending DISABLE TRIGGER USER")
    await agents.admin("UPDATE lakespace_meta.config_mcp_oauth_pending "
                       "SET expires_at=clock_timestamp()-interval '1 second'")
    await agents.admin("ALTER TABLE lakespace_meta.config_mcp_oauth_pending ENABLE TRIGGER USER")
    async with agents.transaction(name="ana") as (repo, _):
        assert await repo.mcp_oauth_take(STATE) is None  # expired, and gone
    assert await agents.admin("SELECT 1 FROM lakespace_meta.config_mcp_oauth_pending") == []


async def test_nothing_is_stored_in_the_clear(agents):  # noqa: F811
    async with agents.transaction(name="ana") as (_, conn):
        with pytest.raises(Exception) as caught:
            await conn.execute(
                "INSERT INTO lakespace_meta.config_mcp_oauth_tokens "
                "(server_id,user_name,access_token)"
                " VALUES ('srv-1','ana','plain-token')")
    assert "plain-token" not in str(caught.value)
    from app.modules.agents.metadata_repository import CredentialRefused as Refused

    with pytest.raises(Refused):
        async with agents.transaction(name="ana") as (repo, _):
            await _save(repo, token="plain-token")
    with pytest.raises((MetadataIntegrityViolation, MetadataOperationFailed)):
        async with agents.transaction(name="ana") as (repo, _):
            await repo.mcp_oauth_begin(state="short", server_id="srv-1", code_verifier="enc:v",
                                       nonce="n" * 22, redirect_uri="http://x/cb")


async def test_a_user_administrator_forgets_a_removed_person(agents):  # noqa: F811
    async with agents.transaction(name="ana") as (repo, _):
        await _save(repo)
        await _save(repo, server_id="srv-2")
        await repo.mcp_oauth_begin(state=STATE, server_id="srv-1", code_verifier="enc:v",
                                   nonce="n" * 22, redirect_uri="http://x/cb")
    async with agents.transaction(name="bo") as (repo, _):
        await _save(repo)
    for name, role in (("colleague", "ANALYST"),):
        with pytest.raises(MetadataPermissionDenied):
            async with agents.transaction(name=name, active=role) as (repo, _):
                await repo.mcp_oauth_forget_user("ana")
    # The function's setting opens nothing directly.
    async with agents.transaction(name="colleague", active="user_admin") as (_, conn):
        await conn.execute("SELECT set_config('nova.mcp_oauth_forget','ana',true)")
        cursor = await conn.execute("SELECT count(*) AS n FROM "
                                    "lakespace_meta.config_mcp_oauth_tokens")
        assert (await cursor.fetchall()) == [{"n": 0}]
    async with agents.transaction(name="admin", active="user_admin") as (repo, _):
        assert await repo.mcp_oauth_forget_user("ana") == 2
    left = await agents.admin(
        "SELECT user_name FROM lakespace_meta.config_mcp_oauth_tokens ORDER BY user_name")
    assert [row["user_name"] for row in left] == ["bo"]
    assert await agents.admin("SELECT 1 FROM lakespace_meta.config_mcp_oauth_pending") == []
    # Not from a run either.
    with pytest.raises(MetadataPermissionDenied):
        async with agents.transaction("agent", name="admin", active="ACCOUNTADMIN") as (repo, _):
            await repo.mcp_oauth_forget_user("bo")


async def test_an_admin_sets_how_a_server_is_signed_in_to(agents):  # noqa: F811
    async with agents.transaction(name="platform-admin", active="ACCOUNTADMIN") as (repo, _):
        server = await repo.create_mcp_server({"name": "tickets", "transport": "http",
                                               "endpoint": "https://tickets.example/mcp"},
                                              owner_name="__nova__")
        assert server["auth_mode"] == "token"
        changed = await repo.update_mcp_server(
            server["server_id"], {"auth_mode": "oauth", "oauth_config": {
                "issuer": "https://auth.example", "client_id": "c1"},
                "oauth_client_secret": "enc:sealed"},
            expected_revision=server["metadata_revision"], owner_name="__nova__")
        assert changed["auth_mode"] == "oauth" and changed["oauth_config"]["client_id"] == "c1"
    from app.modules.agents.metadata_repository import CredentialRefused as Refused

    with pytest.raises(Refused):
        async with agents.transaction(name="platform-admin", active="ACCOUNTADMIN") as (repo, _):
            await repo.update_mcp_server(
                server["server_id"], {"oauth_client_secret": "plain"},
                expected_revision=changed["metadata_revision"], owner_name="__nova__")


def test_the_reversal_drops_exactly_what_0080_adds():
    [migration] = [m for m in load_migrations() if m.name.startswith("0093_")]
    reversal = (MIGRATION_DIRECTORY / "rollback" / migration.name).read_text()
    for name in ("config_mcp_oauth_tokens", "config_mcp_oauth_pending", "auth_mode",
                 "oauth_config", "oauth_client_secret", "mcp_oauth_forget_user",
                 "mcp_oauth_write_guard"):
        assert re.search(rf"\b{name}\b", migration.statement)
        assert re.search(rf"\b{name}\b", reversal)
