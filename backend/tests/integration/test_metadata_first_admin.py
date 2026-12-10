"""The first accountadmin on PG17 (W5 step 4): created in an empty store with
a forced password change, able to sign in only with the temporary password
from its file and to act as the administrator; a rerun and a second administrator
are refused or change nothing; the creation is audited without a hash."""

from __future__ import annotations

import json
from contextlib import asynccontextmanager

import pytest

from app.modules.auth import first_admin as fa
from app.modules.auth.user_store import (
    LakeSpaceSignIn,
    LakeSpaceUserRepository,
    PasswordChangeRequired,
    open_user_session,
)
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_lakespace_users import store  # noqa: F401

pytestmark = pytest.mark.metadata_pg


def transactions(fixture):
    @asynccontextmanager
    async def transaction(actor):
        async with fixture.web.transaction(actor) as connection:
            yield LakeSpaceUserRepository(connection, actor)

    return transaction


async def test_the_first_admin_is_created_once_and_can_act(store, tmp_path):  # noqa: F811
    secret = tmp_path / "first-admin.secret"
    row = await fa.create_first_admin("lakespace_admin", secret, transactions(store),
                                      database="lake")
    assert row["status"] == "created" and len(row["granted"]) == 4
    # The fresh-install grants on the engine database, in the policy store.
    grants = await store.inspect(
        "SELECT grantee_role, privilege FROM lakespace_meta.lakespace_scope_privileges "
        "WHERE scope='database' AND database_name='lake' ORDER BY 1, 2"
    )
    assert grants == [
        {"grantee_role": "accountadmin", "privilege": "CREATE SCHEMA"},
        {"grantee_role": "accountadmin", "privilege": "USAGE"},
        {"grantee_role": "ai_search", "privilege": "CREATE SCHEMA"},
        {"grantee_role": "ai_search", "privilege": "USAGE"},
    ]
    password = secret.read_text().strip()
    assert secret.stat().st_mode & 0o777 == 0o600

    stored = await store.inspect(
        "SELECT u.must_change_password, u.default_role, r.role_name "
        "FROM lakespace_meta.lakespace_users u JOIN lakespace_meta.lakespace_user_roles r "
        "USING (user_name) "
        "WHERE u.user_name='lakespace_admin'"
    )
    assert stored == [{"must_change_password": True, "default_role": "accountadmin",
                       "role_name": "accountadmin"}]
    # The temporary password signs in only to be changed: no session opens.
    signed_in = await LakeSpaceSignIn(store.web).authenticate("lakespace_admin", password)
    assert signed_in.must_change_password
    with pytest.raises(PasswordChangeRequired):
        open_user_session(None, None, signed_in, signed_in.identity(session_id="s"))

    # A rerun changes nothing; a second first administrator is refused.
    again = await fa.create_first_admin("lakespace_admin", tmp_path / "again",
                                        transactions(store), database="lake")
    assert again["status"] == "present" and again["granted"] == []
    assert not (tmp_path / "again").exists()
    with pytest.raises(fa.FirstAdminRefused, match="already held"):
        await fa.create_first_admin("other", tmp_path / "other", transactions(store))
    count = await store.inspect("SELECT count(*) AS n FROM lakespace_meta.lakespace_users")
    assert count == [{"n": 1}]

    # The new administrator reads its own row: unlocked, holding accountadmin.
    async with transactions(store)(fa._actor("lakespace_admin")) as users:
        own = await users.user("lakespace_admin")
    assert own and not own["locked"] and "accountadmin" in own["roles"]

    audited = await store.inspect(
        "SELECT user_name, active_role FROM lakespace_meta.audit_log "
        "WHERE object_type='lakespace_user' AND action='CREATE_USER' "
        "AND object_name='lakespace_admin'"
    )
    assert audited == [{"user_name": "lakespace_admin", "active_role": "ACCOUNTADMIN"}]
    text = json.dumps(await store.inspect("SELECT * FROM lakespace_meta.audit_log"), default=str)
    assert "$argon2" not in text and password not in text
