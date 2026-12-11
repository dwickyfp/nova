"""Provisioning acceptance on the existing, explicitly disposable PG17 fixture."""

from __future__ import annotations

import asyncio
import json
import os
import re
import secrets
import sys
from contextlib import asynccontextmanager
from dataclasses import dataclass
from uuid import UUID, uuid4

import psycopg
import pytest
import pytest_asyncio
from psycopg import sql
from psycopg.conninfo import conninfo_to_dict, make_conninfo
from psycopg.rows import dict_row
from pydantic import SecretStr

from app.core import metadata_bootstrap as module
from app.core.metadata_bootstrap import (
    ADDED_LOGINS,
    ALL_ROLES,
    ENGINE_ROLES,
    LOGIN_ROLES,
    WORKLOAD_ROLES,
    BootstrapCredentials,
    BootstrapVerificationFailed,
)
from app.core.metadata_db import (
    MetadataOperationFailed,
    MetadataOutcomeUnknown,
    MetadataPoolConfig,
    MetadataSchemaMismatch,
)
from app.core.metadata_logging import logging_is_private
from app.core.metadata_migrations import migrate
from app.core.metadata_schema import LEGACY_SCHEMA, METADATA_SCHEMA

pytestmark = pytest.mark.metadata_pg

# Migration 0132 moved the actor settings from this namespace to lakespace.*.
# A schema from before it reads them here, so a test that drives one binds both.
EARLIER_SETTINGS = "nova"  # rebrand-r8f2: keep, rebrand-r8: keep
SETTINGS_MIGRATION = 132
ACTOR_SETTINGS = (
    "principal", "active_role", "security_context_version", "principal_type",
    "session_id", "request_id", "service_identity",
)
# Settings a repository binds for its own scope, which an older schema reads too.
SCOPE_SETTINGS = (
    "workspace_roles", "edit_source", "stage_action", "stage_database", "stage_schema",
    "catalog_sync_catalog", "catalog_sync_generation",
)


async def bind_earlier_settings(connection):
    """Copy the lakespace.* settings this transaction has bound to the namespace
    a schema before 0132 reads, for a test that drives an older schema. Call it
    again after a repository binds its scope settings."""
    await connection.execute("SELECT " + ", ".join(
        f"CASE WHEN current_setting('lakespace.{name}', true) IS NOT NULL THEN "
        f"set_config('{EARLIER_SETTINGS}.{name}', current_setting('lakespace.{name}', true), true) "
        "END"
        for name in ACTOR_SETTINGS + SCOPE_SETTINGS
    ))


@dataclass(repr=False)
class Environment:
    admin: psycopg.AsyncConnection
    config: MetadataPoolConfig
    credentials: BootstrapCredentials
    deployment_id: UUID

    async def bootstrap(self):
        return await module.bootstrap(
            self.config, self.credentials, deployment_id=self.deployment_id,
        )

    def role_config(self, role):
        return MetadataPoolConfig(make_conninfo(
            self.config.dsn, user=role,
            password=self.credentials.passwords[role].get_secret_value(),
        ))

    @asynccontextmanager
    async def actor_transaction(self, role, actor):
        """A transaction as login ``role`` with ``actor``'s context, without
        MetadataDatabase's admission check, which accepts only the schema of
        the latest shipped migration. For tests that run an older schema, so
        the settings are bound under both namespaces (``bind_earlier_settings``)."""
        async with await psycopg.AsyncConnection.connect(
            self.role_config(role).dsn, row_factory=dict_row, prepare_threshold=None,
        ) as conn, conn.transaction():
            await conn.execute(
                "SELECT set_config('lakespace.principal', %s, true), "
                "set_config('lakespace.active_role', %s, true), "
                "set_config('lakespace.security_context_version', %s, true), "
                "set_config('lakespace.principal_type', %s, true), "
                "set_config('lakespace.session_id', %s, true)",
                (actor.principal, actor.active_role, str(actor.security_context_version),
                 actor.principal_type, actor.session_id or ""),
            )
            await bind_earlier_settings(conn)
            yield conn

    @asynccontextmanager
    async def importer(self):
        """Load a legacy fixture through the migrator's guarded maintenance path."""
        cursor = await self.admin.execute("SELECT maintenance FROM lakespace_meta.deployment_state")
        previous = (await cursor.fetchone())["maintenance"]
        await self.admin.execute("UPDATE lakespace_meta.deployment_state SET maintenance=true")
        try:
            async with await psycopg.AsyncConnection.connect(
                self.role_config("lakespace_meta_migrator").dsn,
                autocommit=True, row_factory=dict_row,
            ) as connection, connection.transaction():
                await connection.execute("SET LOCAL ROLE lakespace_meta_owner")
                yield connection
        finally:
            await self.admin.execute(
                "UPDATE lakespace_meta.deployment_state SET maintenance=%s", (previous,),
            )


@asynccontextmanager
async def disposable_environment():
    dsn = os.environ.get("LAKESPACE_TEST_METADATA_ADMIN_DSN")
    if not dsn:
        pytest.skip(
            "Existing dedicated PG17 TLS fixture requires LAKESPACE_TEST_METADATA_ADMIN_DSN"
        )
    if os.environ.get("LAKESPACE_TEST_METADATA_DISPOSABLE") != "acknowledged":
        pytest.fail("Disposable database acknowledgement is required")
    assert conninfo_to_dict(dsn).get("dbname") == "lakespace_control"
    deployment_id = uuid4()
    marker = f"lakespace-control-bootstrap:v1:{deployment_id}"
    async with await psycopg.AsyncConnection.connect(
        dsn, autocommit=True, row_factory=dict_row,
    ) as admin:
        assert admin.info.server_version // 10000 == 17
        cursor = await admin.execute(
            "SELECT EXISTS(SELECT 1 FROM pg_roles WHERE rolname=ANY(%s)) "
            "OR EXISTS(SELECT 1 FROM pg_namespace WHERE nspname='lakespace_meta') AS occupied",
            (list(ALL_ROLES),),
        )
        assert not (await cursor.fetchone())["occupied"], "Refusing pre-existing roles/schema"
        cursor = await admin.execute(
            "SELECT shobj_description(oid,'pg_database') AS marker FROM pg_database "
            "WHERE datname=current_database()"
        )
        original_comment = (await cursor.fetchone())["marker"]
        assert original_comment is None, "Fixture must have no pre-existing deployment marker"
        cursor = await admin.execute(
            "SELECT a.privilege_type FROM pg_database d CROSS JOIN LATERAL "
            "aclexplode(coalesce(d.datacl,acldefault('d',d.datdba))) a "
            "WHERE d.datname=current_database() AND a.grantee=0"
        )
        database_public = [row["privilege_type"] for row in await cursor.fetchall()]
        cursor = await admin.execute(
            "SELECT a.privilege_type FROM pg_namespace n CROSS JOIN LATERAL "
            "aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner))) a "
            "WHERE n.nspname='public' AND a.grantee=0"
        )
        schema_public = [row["privilege_type"] for row in await cursor.fetchall()]
        credentials = BootstrapCredentials({
            role: SecretStr(secrets.token_urlsafe(32)) for role in LOGIN_ROLES
        })
        try:
            yield Environment(admin, MetadataPoolConfig(dsn), credentials, deployment_id)
        finally:
            cursor = await admin.execute(
                "SELECT rolname, shobj_description(oid,'pg_authid') AS marker FROM pg_roles "
                "WHERE rolname=ANY(%s)", (list(ALL_ROLES),),
            )
            roles = await cursor.fetchall()
            assert all(row["marker"] == marker for row in roles), "Fixture role ownership changed"
            cursor = await admin.execute(
                "SELECT r.rolname='lakespace_meta_owner' AS owned FROM pg_namespace n "
                "JOIN pg_roles r ON r.oid=n.nspowner WHERE n.nspname='lakespace_meta'"
            ) if roles else None
            schema = await cursor.fetchone() if cursor else None
            if schema:
                assert schema["owned"], "Fixture schema ownership changed"
                await admin.execute("DROP SCHEMA lakespace_meta CASCADE")
            for row in roles:
                await admin.execute(sql.SQL("DROP OWNED BY {}").format(
                    sql.Identifier(row["rolname"]),
                ))
            for row in roles:
                await admin.execute(sql.SQL("DROP ROLE {}").format(sql.Identifier(row["rolname"])))
            await admin.execute("REVOKE ALL ON DATABASE lakespace_control FROM PUBLIC")
            await admin.execute("REVOKE ALL ON SCHEMA public FROM PUBLIC")
            for privilege in database_public:
                assert privilege in {"CONNECT", "CREATE", "TEMPORARY"}
                await admin.execute(sql.SQL(
                    "GRANT {} ON DATABASE lakespace_control TO PUBLIC"
                ).format(sql.SQL(privilege)))
            for privilege in schema_public:
                assert privilege in {"CREATE", "USAGE"}
                await admin.execute(sql.SQL("GRANT {} ON SCHEMA public TO PUBLIC").format(
                    sql.SQL(privilege),
                ))
            await admin.execute(sql.SQL("COMMENT ON DATABASE lakespace_control IS {}").format(
                sql.Literal(original_comment),
            ))


@pytest_asyncio.fixture
async def environment():
    async with disposable_environment() as fixture:
        yield fixture


async def test_fresh_roles_reapply_without_password_rotation_and_install_schema(environment):
    env = environment
    first = await env.bootstrap()
    assert first.created and first.login_count == 16 and first.added == ()
    before = await env.admin.execute(
        "SELECT rolname,rolpassword FROM pg_authid WHERE rolname=ANY(%s) ORDER BY rolname",
        (list(LOGIN_ROLES),),
    )
    before_rows = await before.fetchall()
    all_scram = all(row["rolpassword"].startswith("SCRAM-SHA-256$") for row in before_rows)
    assert all_scram, "A login uses an unexpected password verifier"
    second = await env.bootstrap()
    assert not second.created
    after = await env.admin.execute(
        "SELECT rolname,rolpassword FROM pg_authid WHERE rolname=ANY(%s) ORDER BY rolname",
        (list(LOGIN_ROLES),),
    )
    unchanged = before_rows == await after.fetchall()
    assert unchanged, "Reapplication changed a stored verifier"
    await migrate(env.role_config("lakespace_meta_migrator"), app_version="b" * 40)
    async with await psycopg.AsyncConnection.connect(
        env.role_config("lakespace_meta_readonly").dsn, autocommit=True,
    ) as reader:
        cursor = await reader.execute(
            "SELECT maintenance,metadata_epoch FROM lakespace_meta.deployment_state"
        )
        assert await cursor.fetchone() == (True, None)
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            await reader.execute("UPDATE lakespace_meta.deployment_state SET maintenance=false")
    async with await psycopg.AsyncConnection.connect(
        env.role_config("lakespace_meta_backup").dsn, autocommit=True,
    ) as backup:
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            await backup.execute("SELECT * FROM lakespace_meta.deployment_state")


@pytest.mark.parametrize("role", WORKLOAD_ROLES)
async def test_workload_reads_deployment_state_but_cannot_change_authority(environment, role):
    env = environment
    await env.bootstrap()
    await migrate(env.role_config("lakespace_meta_migrator"), app_version="b" * 40)
    async with await psycopg.AsyncConnection.connect(
        env.role_config(role).dsn, autocommit=True,
    ) as app:
        cursor = await app.execute(
            "SELECT maintenance,metadata_epoch FROM lakespace_meta.deployment_state"
        )
        assert await cursor.fetchone() == (True, None)
        for statement in (
            "CREATE SCHEMA forbidden", "CREATE TEMP TABLE forbidden (id int)",
            "UPDATE lakespace_meta.deployment_state SET maintenance=false",
            "SET ROLE lakespace_meta_owner", "SET ROLE lakespace_meta_app",
            "CREATE ROLE forbidden", "CREATE TABLE lakespace_meta.forbidden (id int)",
        ):
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                await app.execute(statement)


@pytest.mark.parametrize("role", LOGIN_ROLES)
async def test_metadata_logins_cannot_enable_statement_or_error_value_logging(environment, role):
    await environment.bootstrap()
    async with await psycopg.AsyncConnection.connect(
        environment.role_config(role).dsn, autocommit=True, row_factory=dict_row,
    ) as app:
        assert await logging_is_private(app)
        for statement in (
            "SET log_min_messages = 'error'", "SET log_statement = 'all'",
            "SET log_min_duration_statement = 0", "SET log_error_verbosity = 'verbose'",
        ):
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                await app.execute(statement)
        assert await logging_is_private(app)


async def test_concurrent_bootstrap_has_one_creator(environment):
    results = await asyncio.gather(environment.bootstrap(), environment.bootstrap())
    assert sorted(result.created for result in results) == [False, True]


async def test_other_deployment_cannot_adopt_roles(environment):
    await environment.bootstrap()
    with pytest.raises(MetadataSchemaMismatch):
        await module.bootstrap(
            environment.config, environment.credentials, deployment_id=uuid4(),
        )


async def test_partial_existing_role_is_not_adopted(environment):
    env = environment
    marker = f"lakespace-control-bootstrap:v1:{env.deployment_id}"
    await env.admin.execute("CREATE ROLE lakespace_meta_app NOLOGIN")
    await env.admin.execute(sql.SQL("COMMENT ON ROLE lakespace_meta_app IS {}").format(
        sql.Literal(marker),
    ))
    with pytest.raises(MetadataSchemaMismatch):
        await env.bootstrap()
    cursor = await env.admin.execute(
        "SELECT rolname,rolcanlogin FROM pg_roles WHERE rolname=ANY(%s)", (list(ALL_ROLES),),
    )
    assert await cursor.fetchall() == [{"rolname": "lakespace_meta_app", "rolcanlogin": False}]


async def test_existing_schema_is_not_adopted(environment):
    await environment.admin.execute("CREATE SCHEMA lakespace_fixture_existing")
    try:
        with pytest.raises(MetadataSchemaMismatch):
            await environment.bootstrap()
        cursor = await environment.admin.execute(
            "SELECT COUNT(*) AS count FROM pg_roles WHERE rolname=ANY(%s)", (list(ALL_ROLES),),
        )
        assert (await cursor.fetchone())["count"] == 0
    finally:
        await environment.admin.execute("DROP SCHEMA lakespace_fixture_existing")


async def test_ordinary_cli_verifies_without_secret_output(environment):
    env = environment
    process = await asyncio.create_subprocess_exec(
        sys.executable, "-m", "app.core.metadata_bootstrap",
        env={
            **os.environ,
            "LAKESPACE_METADATA_BOOTSTRAP_DSN": env.config.dsn,
            "LAKESPACE_METADATA_BOOTSTRAP_DEPLOYMENT_ID": str(env.deployment_id),
            "LAKESPACE_METADATA_BOOTSTRAP_ROLE_PASSWORDS": json.dumps({
                role: password.get_secret_value()
                for role, password in env.credentials.passwords.items()
            }),
        },
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=30)
    finally:
        if process.returncode is None:
            process.kill()
            await process.communicate()
    output = (stdout + stderr).decode()
    clean = all(password.get_secret_value() not in output
                for password in env.credentials.passwords.values())
    assert clean and env.config.dsn not in output
    assert process.returncode == 0, "Bootstrap CLI failed; output withheld for credential safety"
    assert json.loads(stdout) == {
        "status": "IDENTITIES_VERIFIED", "created": True,
        "login_count": 16, "added_logins": [], "renamed_roles": [],
        "metadata_epoch_published": False,
    }


async def test_wrong_replay_password_is_refused_without_rotation(environment):
    await environment.bootstrap()
    passwords = dict(environment.credentials.passwords)
    passwords["lakespace_meta_web"] = SecretStr(secrets.token_urlsafe(32))
    with pytest.raises(BootstrapVerificationFailed):
        await module.bootstrap(
            environment.config, BootstrapCredentials(passwords),
            deployment_id=environment.deployment_id,
        )
    assert not (await environment.bootstrap()).created


@pytest.mark.parametrize("drift", [
    "ALTER ROLE lakespace_meta_web SUPERUSER",
    "GRANT lakespace_meta_owner TO lakespace_meta_agent",
    "GRANT TEMP ON DATABASE lakespace_control TO PUBLIC",
    "GRANT CONNECT ON DATABASE lakespace_control TO pg_monitor",
    "GRANT USAGE ON SCHEMA public TO PUBLIC",
    "ALTER ROLE lakespace_meta_web SET statement_timeout=0",
    "ALTER ROLE lakespace_meta_web IN DATABASE lakespace_control SET search_path=public",
    "ALTER ROLE lakespace_meta_web RESET log_min_messages",
    "ALTER ROLE lakespace_meta_web SET log_min_messages=error",
    "ALTER ROLE lakespace_meta_web SET log_statement='all'",
    "GRANT SET ON PARAMETER log_min_messages TO lakespace_meta_web",
    "GRANT SET ON PARAMETER session_replication_role TO lakespace_meta_web",
    "GRANT ALTER SYSTEM ON PARAMETER TimeZone TO lakespace_meta_web",
    "ALTER ROLE lakespace_meta_web SET session_replication_role=replica",
])
async def test_privilege_drift_is_refused_without_silently_repairing(environment, drift):
    await environment.bootstrap()
    try:
        await environment.admin.execute(drift)
        with pytest.raises(MetadataSchemaMismatch):
            await environment.bootstrap()
    finally:
        if "pg_monitor" in drift:
            await environment.admin.execute(
                "REVOKE CONNECT ON DATABASE lakespace_control FROM pg_monitor"
            )


async def test_failed_setup_rolls_back_every_role_and_marker(environment, monkeypatch):
    original = module._verify_roles

    async def fail(*_args):
        raise MetadataOperationFailed()

    monkeypatch.setattr(module, "_verify_roles", fail)
    with pytest.raises(MetadataOperationFailed):
        await environment.bootstrap()
    cursor = await environment.admin.execute(
        "SELECT COUNT(*) AS count FROM pg_roles WHERE rolname=ANY(%s)", (list(ALL_ROLES),),
    )
    assert (await cursor.fetchone())["count"] == 0
    monkeypatch.setattr(module, "_verify_roles", original)
    assert (await environment.bootstrap()).created


async def test_terminated_provisioning_rolls_back_and_can_be_verified(environment, monkeypatch):
    original = module._verify_roles
    arrived = asyncio.Future()
    proceed = asyncio.Event()

    async def pause(conn, marker):
        if not arrived.done():
            arrived.set_result(conn.info.backend_pid)
            await proceed.wait()
        await original(conn, marker)

    monkeypatch.setattr(module, "_verify_roles", pause)
    task = asyncio.create_task(environment.bootstrap())
    try:
        async with asyncio.timeout(10):
            pid = await arrived
            await environment.admin.execute("SELECT pg_terminate_backend(%s)", (pid,))
            proceed.set()
            with pytest.raises(MetadataOutcomeUnknown):
                await task
        assert (await environment.bootstrap()).created
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


async def test_legacy_fixture_preserves_unpublished_epoch_maintenance(environment):
    from app.core.metadata_migrations import migrate

    await environment.bootstrap()
    await migrate(environment.role_config("lakespace_meta_migrator"), app_version="e" * 40)
    async with environment.importer() as connection:
        cursor = await connection.execute("SELECT current_user")
        assert (await cursor.fetchone())["current_user"] == "lakespace_meta_owner"
    cursor = await environment.admin.execute(
        "SELECT metadata_epoch,maintenance FROM lakespace_meta.deployment_state"
    )
    state = await cursor.fetchone()
    assert state["metadata_epoch"] is None and state["maintenance"] is True


async def test_an_existing_deployment_gains_the_added_logins_and_nothing_else(environment):
    """A deployment bootstrapped before lakespace_meta_engine existed (0080) gains
    that login on its next bootstrap, with the same marker and CONNECT, and
    without touching the stored verifiers of its other logins."""
    env = environment
    await env.bootstrap()
    for role in ADDED_LOGINS:
        await env.admin.execute(sql.SQL("DROP OWNED BY {0}; DROP ROLE {0}").format(
            sql.Identifier(role),
        ))
    others = [role for role in LOGIN_ROLES if role not in ADDED_LOGINS]
    cursor = await env.admin.execute(
        "SELECT rolname,rolpassword FROM pg_authid WHERE rolname=ANY(%s) ORDER BY rolname",
        (others,),
    )
    before = await cursor.fetchall()
    upgraded = await env.bootstrap()
    assert not upgraded.created and upgraded.added == ADDED_LOGINS
    cursor = await env.admin.execute(
        "SELECT rolname,rolpassword FROM pg_authid WHERE rolname=ANY(%s) ORDER BY rolname",
        (others,),
    )
    assert before == await cursor.fetchall(), "The upgrade changed a stored verifier"
    assert (await env.bootstrap()).added == ()
    # Anything else missing is still refused, never recreated.
    await env.admin.execute("DROP OWNED BY lakespace_meta_outbox; DROP ROLE lakespace_meta_outbox")
    with pytest.raises(MetadataSchemaMismatch):
        await env.bootstrap()
    cursor = await env.admin.execute("SELECT 1 FROM pg_roles WHERE rolname='lakespace_meta_outbox'")
    assert await cursor.fetchone() is None


@pytest.mark.parametrize("role", ENGINE_ROLES)
async def test_the_engine_login_holds_only_the_policy_store(environment, role):
    """lakespace_meta_engine is not an app workload: no lakespace_meta_app, no app
    table; after 0080 it reads the deployment state and nothing else."""
    env = environment
    await env.bootstrap()
    await migrate(env.role_config("lakespace_meta_migrator"), app_version="b" * 40)
    async with await psycopg.AsyncConnection.connect(
        env.role_config(role).dsn, autocommit=True,
    ) as engine:
        cursor = await engine.execute(
            "SELECT maintenance,metadata_epoch FROM lakespace_meta.deployment_state"
        )
        assert await cursor.fetchone() == (True, None)
        cursor = await engine.execute("SELECT "
                                      "pg_has_role(current_user,'lakespace_meta_app','USAGE')")
        assert await cursor.fetchone() == (False,)
        for statement in (
            "SELECT * FROM lakespace_meta.lakespace_users",
            "UPDATE lakespace_meta.deployment_state SET maintenance=false",
            "SET ROLE lakespace_meta_app", "CREATE TABLE lakespace_meta.forbidden (id int)",
        ):
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                await engine.execute(statement)


#: The SQL PostgreSQL keeps for the metadata schema, by name, with every name
#: printed as the catalog holds it now (rebrand R7a).
CATALOG = {
    "functions": """
        SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS key,
               pg_get_functiondef(p.oid) || coalesce(p.proacl::text, '') AS value
        FROM pg_proc p WHERE p.pronamespace = %(schema)s::regnamespace
        AND p.prokind IN ('f', 'p')""",
    "relations": """
        SELECT c.relname AS key, concat_ws(' ', c.relkind, pg_get_userbyid(c.relowner),
               c.relacl::text, c.reloptions::text, c.relrowsecurity, c.relforcerowsecurity,
               CASE WHEN c.relkind IN ('v', 'm') THEN pg_get_viewdef(c.oid) END) AS value
        FROM pg_class c WHERE c.relnamespace = %(schema)s::regnamespace""",
    "columns": """
        SELECT c.relname || '.' || a.attname AS key,
               concat_ws(' ', format_type(a.atttypid, a.atttypmod), a.attacl::text,
               pg_get_expr(d.adbin, d.adrelid)) AS value
        FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
        LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE c.relnamespace = %(schema)s::regnamespace AND a.attnum > 0
        AND NOT a.attisdropped""",
    "policies": """
        SELECT c.relname || '.' || p.polname AS key,
               concat_ws(' ', p.polcmd, p.polpermissive, p.polroles::regrole[]::text,
               pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid))
               AS value
        FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
        WHERE c.relnamespace = %(schema)s::regnamespace""",
    "constraints": """
        SELECT conrelid::regclass::text || '.' || conname AS key,
               pg_get_constraintdef(oid) AS value
        FROM pg_constraint WHERE connamespace = %(schema)s::regnamespace""",
    "triggers": """
        SELECT t.tgrelid::regclass::text || '.' || t.tgname AS key,
               pg_get_triggerdef(t.oid) AS value
        FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE c.relnamespace = %(schema)s::regnamespace AND NOT t.tgisinternal""",
    "comments": """
        SELECT d.classoid::regclass::text || ':' || d.objoid || ':' || d.objsubid AS key,
               d.description AS value
        FROM pg_description d JOIN pg_class c ON c.oid = d.objoid
        WHERE c.relnamespace = %(schema)s::regnamespace""",
    "schema": """
        SELECT nspname AS key, concat_ws(' ', pg_get_userbyid(nspowner), nspacl::text) AS value
        FROM pg_namespace WHERE nspname = %(schema)s""",
    "default_privileges": """
        SELECT defaclobjtype::text AS key,
               concat_ws(' ', pg_get_userbyid(defaclrole), defaclacl::text) AS value
        FROM pg_default_acl WHERE defaclnamespace = %(schema)s::regnamespace""",
    "roles": """
        SELECT r.rolname AS key, concat_ws(' ', r.rolcanlogin, r.rolreplication,
               (SELECT string_agg(g.rolname || ':' || m.inherit_option || m.set_option, ','
                ORDER BY g.rolname) FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
                WHERE m.member = r.oid)) AS value
        FROM pg_roles r WHERE r.rolname LIKE %(roles)s""",
}


async def catalog(admin, schema):
    result = {}
    for kind, query in CATALOG.items():
        cursor = await admin.execute(query, {"schema": schema, "roles": schema + "\\_%"})
        result[kind] = {row["key"]: row["value"] for row in await cursor.fetchall()}
    return result


CURRENT_NAME = re.compile(r"\blakespace_meta(?![a-z0-9])")


async def rewrite_policies(admin, schema, name):
    """Re-create each row policy in ``schema`` that names the current schema
    or a role, with that name as ``name``. PostgreSQL prints a policy it reads
    back in a normalized form (an array of casts becomes a cast array), so a
    fresh install's policies go through this once, as the upgrade's do."""
    cursor = await admin.execute(
        "SELECT p.polname, c.relname, pg_get_expr(p.polqual, p.polrelid) AS qual, "
        "pg_get_expr(p.polwithcheck, p.polrelid) AS checks FROM pg_policy p "
        "JOIN pg_class c ON c.oid = p.polrelid WHERE c.relnamespace = %s::regnamespace",
        (schema,),
    )
    for row in await cursor.fetchall():
        texts = (("USING", row["qual"]), ("WITH CHECK", row["checks"]))
        if not any(text and CURRENT_NAME.search(text) for _, text in texts):
            continue
        clauses = [
            f"{keyword} ({CURRENT_NAME.sub(name, text)})"
            for keyword, text in texts if text is not None
        ]
        await admin.execute(sql.SQL("ALTER POLICY {} ON {}.{} ").format(
            sql.Identifier(row["polname"]), sql.Identifier(schema),
            sql.Identifier(row["relname"]),
        ) + sql.SQL(" ".join(clauses)), prepare=False)


async def make_legacy(admin):
    """Give a fresh install the names an older release gave it: the schema,
    the roles and every name in the SQL PostgreSQL stores as text."""
    pattern = r"\mlakespace_meta(?![a-z0-9])"
    await admin.execute(sql.SQL("ALTER SCHEMA {} RENAME TO {}").format(
        sql.Identifier(METADATA_SCHEMA), sql.Identifier(LEGACY_SCHEMA),
    ))
    for role in ALL_ROLES:
        await admin.execute(sql.SQL("ALTER ROLE {} RENAME TO {}").format(
            sql.Identifier(role), sql.Identifier(module.legacy_role(role)),
        ))
    cursor = await admin.execute(
        "SELECT pg_get_functiondef(oid) AS definition FROM pg_proc "
        "WHERE pronamespace = %s::regnamespace AND prokind IN ('f', 'p')", (LEGACY_SCHEMA,),
    )
    for row in await cursor.fetchall():
        if CURRENT_NAME.search(row["definition"]):
            await admin.execute(
                CURRENT_NAME.sub(LEGACY_SCHEMA, row["definition"]), prepare=False,
            )
    await rewrite_policies(admin, LEGACY_SCHEMA, LEGACY_SCHEMA)
    cursor = await admin.execute(
        "SELECT count(*) AS n FROM pg_proc WHERE pronamespace = %s::regnamespace "
        "AND pg_get_functiondef(oid) ~ %s", (LEGACY_SCHEMA, pattern),
    )
    assert (await cursor.fetchone())["n"] == 0


async def restore_current_names(admin):
    """Leave the fixture's cleanup the names it removes, whatever failed."""
    for role in ALL_ROLES:
        cursor = await admin.execute(
            "SELECT 1 FROM pg_roles WHERE rolname=%s", (module.legacy_role(role),),
        )
        if await cursor.fetchone():
            await admin.execute(sql.SQL("ALTER ROLE {} RENAME TO {}").format(
                sql.Identifier(module.legacy_role(role)), sql.Identifier(role),
            ))
    cursor = await admin.execute(
        "SELECT 1 FROM pg_namespace WHERE nspname=%s", (LEGACY_SCHEMA,),
    )
    if await cursor.fetchone():
        await admin.execute(sql.SQL("ALTER SCHEMA {} RENAME TO {}").format(
            sql.Identifier(LEGACY_SCHEMA), sql.Identifier(METADATA_SCHEMA),
        ))


async def test_a_legacy_deployment_upgrades_to_the_catalog_of_a_fresh_install(environment):
    """A deployment an older release installed under the legacy schema and
    role names: the bootstrap renames the roles and the migrator, in maintenance
    only, renames the schema and the names in its stored SQL. The result is
    the catalog a fresh install has, with the same ledger, state, data and
    passwords."""
    env = environment
    await env.bootstrap()
    migrator = env.role_config("lakespace_meta_migrator")
    await migrate(migrator, app_version="c" * 40)
    await env.admin.execute(
        "UPDATE lakespace_meta.deployment_state SET maintenance=false, "
        "metadata_epoch=gen_random_uuid()"
    )
    await rewrite_policies(env.admin, METADATA_SCHEMA, METADATA_SCHEMA)
    fresh = await catalog(env.admin, METADATA_SCHEMA)
    assert fresh["functions"] and fresh["policies"] and fresh["roles"]
    cursor = await env.admin.execute(
        "SELECT version, checksum FROM lakespace_meta.schema_migrations ORDER BY version"
    )
    ledger = await cursor.fetchall()
    cursor = await env.admin.execute("SELECT * FROM lakespace_meta.deployment_state")
    state = await cursor.fetchone()
    try:
        await make_legacy(env.admin)
        legacy = await catalog(env.admin, LEGACY_SCHEMA)
        assert legacy["functions"].keys() == fresh["functions"].keys()
        assert legacy["functions"] != fresh["functions"]

        renamed = await env.bootstrap()
        assert renamed.renamed == tuple(sorted(ALL_ROLES, key=module.legacy_role))
        assert (await env.bootstrap()).renamed == ()
        # Writes are open: the schema is renamed only in maintenance.
        with pytest.raises(MetadataSchemaMismatch):
            await migrate(migrator, app_version="c" * 40)
        await env.admin.execute(sql.SQL(
            "UPDATE {}.deployment_state SET maintenance=true"
        ).format(sql.Identifier(LEGACY_SCHEMA)))
        result = await migrate(migrator, app_version="c" * 40)
        assert result.applied_versions == ()
        upgraded = await catalog(env.admin, METADATA_SCHEMA)
        for kind in CATALOG:
            assert upgraded[kind] == fresh[kind], kind
        cursor = await env.admin.execute(
            "SELECT version, checksum FROM lakespace_meta.schema_migrations ORDER BY version"
        )
        assert await cursor.fetchall() == ledger
        cursor = await env.admin.execute("SELECT * FROM lakespace_meta.deployment_state")
        after = await cursor.fetchone()
        assert after["metadata_epoch"] == state["metadata_epoch"] and after["maintenance"]
        cursor = await env.admin.execute(
            "SELECT 1 FROM pg_namespace WHERE nspname=%s", (LEGACY_SCHEMA,),
        )
        assert await cursor.fetchone() is None
        # Every login signs in with the password it had.
        for role in LOGIN_ROLES:
            async with await psycopg.AsyncConnection.connect(
                env.role_config(role).dsn, autocommit=True,
            ) as login:
                assert login.info.user == role
    finally:
        await restore_current_names(env.admin)


async def test_a_legacy_role_beside_its_current_name_is_refused(environment):
    """The bootstrap renames only where the current name is free."""
    env = environment
    await env.bootstrap()
    legacy = module.legacy_role("lakespace_meta_web")
    marker = f"lakespace-control-bootstrap:v1:{env.deployment_id}"
    await env.admin.execute(sql.SQL("CREATE ROLE {} NOLOGIN").format(sql.Identifier(legacy)))
    try:
        await env.admin.execute(sql.SQL("COMMENT ON ROLE {} IS {}").format(
            sql.Identifier(legacy), sql.Literal(marker),
        ))
        with pytest.raises(MetadataSchemaMismatch):
            await env.bootstrap()
    finally:
        await env.admin.execute(sql.SQL("DROP ROLE {}").format(sql.Identifier(legacy)))


async def test_a_deployment_marked_before_the_rename_takes_the_current_marker(environment):
    """Roles and the database marked by a release before rebrand R8f2 carry the
    earlier marker; the bootstrap gives them this deployment's current one. The
    earlier marker of another deployment is still refused."""
    env = environment
    await env.bootstrap()
    database = module.metadata_database()
    marker = f"lakespace-control-bootstrap:v1:{env.deployment_id}"

    async def mark(value):
        for role in ALL_ROLES:
            await env.admin.execute(sql.SQL("COMMENT ON ROLE {} IS {}").format(
                sql.Identifier(role), sql.Literal(value),
            ))
        await env.admin.execute(sql.SQL("COMMENT ON DATABASE {} IS {}").format(
            sql.Identifier(database), sql.Literal(value),
        ))

    async def marks():
        cursor = await env.admin.execute(
            "SELECT DISTINCT shobj_description(oid, 'pg_authid') AS marker FROM pg_roles "
            "WHERE rolname=ANY(%s) UNION SELECT shobj_description(oid, 'pg_database') "
            "FROM pg_database WHERE datname=%s",
            (list(ALL_ROLES), database),
        )
        return [row["marker"] for row in await cursor.fetchall()]

    try:
        await mark(f"{module.LEGACY_MARKER_PREFIX}{uuid4()}")
        with pytest.raises(MetadataSchemaMismatch):
            await env.bootstrap()

        await mark(f"{module.LEGACY_MARKER_PREFIX}{env.deployment_id}")
        result = await env.bootstrap()
        assert not result.created and result.renamed == ()
        assert await marks() == [marker]
    finally:
        await mark(marker)
