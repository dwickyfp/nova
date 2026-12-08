"""The W5 pipe migration against a real gateway (W5 R8, Migrated pipes).

The gateway runs on the CI catalog stack (Polaris, MinIO, the engine
database) with the policy store on the disposable PG17 metadata fixture,
which ``GRANT OWNERSHIP ON PIPE`` writes to. The migration translates an
app pipe, creates it suspended as the cutover operator (``accountadmin``),
gives it to its owner role and creator, checks the app's loaded files
against the stage, and resumes it only once every file is keyed or decided.
Its loads then run as the creator under the owner role, skip the file the
table already holds and load the changed and the new file once.

The import's own keys are ``lakespace-migrate``'s (its load tests); here a
``COPY INTO`` of the keyed file stands in for them: it records the same key
(stage object ID, path, size, ETag).
"""

from __future__ import annotations

import asyncio
import base64
import os
import time
from contextlib import AsyncExitStack
from pathlib import Path
from typing import Any
from uuid import uuid4

import psycopg
import pytest
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from app.core.metadata_migrations import migrate
from app.modules.pipes import migration as m
from app.sql_frontend.engine import selection
from app.sql_frontend.engine.gateway import GatewayClient
from app.sql_frontend.engine.lakespace import LakeSpaceEngine

from . import policy_store_seed as seed
from .test_lakespace_dataset_inspection import catalog_config
from .test_lakespace_gateway_e2e import KEY, running_gateway
from .test_metadata_bootstrap import disposable_environment
from .test_metadata_policy_roles import Store

pytestmark = [pytest.mark.gateway, pytest.mark.metadata_pg]


def _stack_values(stack: Path) -> dict[str, str]:
    return dict(
        line.split("=", 1) for line in (stack / ".env").read_text().splitlines() if "=" in line
    )


async def _await_run(engine_db: str, database: str, pipe: str, after: str) -> dict[str, Any]:
    """The pipe's newest run after ``after`` (a run ID or ''), once it ends."""
    deadline = time.monotonic() + 60
    async with await psycopg.AsyncConnection.connect(engine_db, autocommit=True) as pg:
        while time.monotonic() < deadline:
            cursor = await pg.execute(
                "SELECT r.run_id::text, r.state, r.error_code, r.owner_principal, r.run_role "
                "FROM lakespace_engine.engine_task_runs r JOIN lakespace_engine.engine_objects o "
                "ON o.object_id = r.task_id WHERE o.database_name = %s "
                "AND o.object_name = %s AND o.kind = 'pipe' "
                "ORDER BY r.created_at DESC, r.run_id DESC LIMIT 1",
                (database, pipe),
            )
            row = await cursor.fetchone()
            if row and row[0] != after and row[1] not in ("pending", "running"):
                return dict(zip(("run_id", "state", "error_code", "owner", "role"), row,
                                strict=True))
            await asyncio.sleep(0.2)
    raise AssertionError(f"no finished run of pipe {pipe}")


async def _load_as_owner(stage: str, table: str) -> str:
    """The same load as alice under sales_etl, in her own session: a failed
    run records only its error code, and this names what was refused."""
    from app.modules.access_control.security_context import SecurityContext

    alice = m._gateway(SecurityContext("alice", "SALES_ETL", session_id="pipe-diagnosis"))
    try:
        await alice(f"COPY INTO {table} FROM @{stage}/orders FORMAT = (TYPE = JSON)")
    except Exception as refused:  # the message is the diagnosis
        return str(refused)
    return "the same load as alice under sales_etl succeeded"


async def test_a_migrated_pipe_runs_as_its_owner_and_loads_each_file_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    stack_dir = os.environ.get("LAKESPACE_INSPECT_TEST_CATALOG")
    if not stack_dir:
        pytest.skip("requires the disposable catalog stack")
    stack = Path(stack_dir)
    values = _stack_values(stack)
    secret = tmp_path / "stage-vendor-secret"
    secret.touch(mode=0o600)
    secret.write_text(values["LAKESPACE_STAGE_VENDOR_SECRET_KEY"])

    database = "pipes_" + uuid4().hex[:12]
    schema = f"{database}.public"
    orders = f"orders_{uuid4().hex[:12]}"
    app_table = f"{database}.{orders}"
    table, stage, pipe_name = f"{schema}.{orders}", f"{schema}.landing", "orders_pipe"
    iceberg = catalog_config(stack)
    iceberg["stage_vendor"] = {
        "sts_endpoint": values["LAKESPACE_CATALOG_S3_ENDPOINT"],
        "s3_endpoint": values["LAKESPACE_CATALOG_S3_ENDPOINT"],
        "access_key_id": values["LAKESPACE_STAGE_VENDOR_ACCESS_KEY"],
        "secret_key": {"file": str(secret)},
    }

    async with disposable_environment() as env:
        await env.bootstrap()
        await migrate(env.role_config("lakespace_meta_migrator"), app_version="e" * 40)
        epoch = str(uuid4())
        await env.admin.execute(
            "UPDATE lakespace_meta.deployment_state SET metadata_epoch=%s, maintenance=false",
            (epoch,),
        )
        # The policy store is the gateway's only source of grants: the
        # cutover operator holds accountadmin, alice the owner role
        # sales_etl, which may read the stage and read and load the tables
        # of the schema and nothing to create. accountadmin operates the
        # schema's pipes after it gives them away.
        store = Store(env, epoch)
        cleanup_store = store.close
        await seed.roles(store, "sales_etl")
        await seed.user(store, "cutover", ["accountadmin"])
        await seed.user(store, "alice", ["sales_etl"])
        for role in ("accountadmin", "sales_etl"):
            await seed.on_database(store, database, role, "USAGE")
        await seed.on_database(store, database, "accountadmin", "CREATE SCHEMA")
        for privilege in ("SELECT", "INSERT"):
            await seed.on_all(store, "table", privilege, "sales_etl", database, "public")
        await seed.on_all(store, "stage", "READ", "sales_etl", database, "public")
        await seed.on_all(store, "pipe", "OPERATE", "accountadmin", database, "public")
        config = {
            "listen": "127.0.0.1:0",
            "assertion_keys": {KEY.kid: base64.b64encode(
                KEY.private_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
            ).decode()},
            "coordinator": {"name": database.replace("_", "-"), "db": iceberg["engine_db"]},
            "policy_store": {"db": env.role_config("lakespace_meta_engine").dsn,
                             "epoch": epoch, "reconcile_secs": 5},
            "databases": [{"name": database, "iceberg": iceberg}],
            # Identities only: users and their roles are in the store.
            "users": [],
        }
        async with AsyncExitStack() as cleanup:
            cleanup.push_async_callback(cleanup_store)
            address = cleanup.enter_context(
                running_gateway(config, tmp_path, tmp_path / "audit.log")
            )
            engine = LakeSpaceEngine(GatewayClient("grpc://" + address, timeout_seconds=30), KEY)
            monkeypatch.setattr(selection, "_ENGINE", engine)  # what current_engine() returns
            run = m._gateway(m._actor("cutover"))

            async def rows(sql: str) -> list[dict[str, Any]]:
                return await run(sql)

            # The lake as the import leaves it: the table and the stage on
            # the app stage's location (here an internal stage), with the
            # app's files in it.
            await seed.own_schema(run, schema)
            for privilege in ("CREATE STAGE", "CREATE PIPE"):
                await seed.until_accepted(
                    run, f"GRANT {privilege} ON SCHEMA {schema} TO ROLE accountadmin")
            await seed.until_accepted(run, f"GRANT USAGE ON SCHEMA {schema} TO ROLE sales_etl")
            await rows(f"CREATE TABLE {table} (id BIGINT NOT NULL, name VARCHAR)")
            cleanup.push_async_callback(rows, f"DROP TABLE {table}")
            # The CREATE STAGE grant reaches the gateway at its next reconcile.
            await seed.until_accepted(rows, f"CREATE STAGE {stage}")
            cleanup.push_async_callback(rows, f"DROP STAGE {stage}")

            async def put(row_id: int, name: str) -> str:
                """Unload one row to a new file below orders/; its path."""
                before = {r["name"] for r in await rows(f"LIST @{stage}/orders")}
                await rows(
                    f"COPY INTO @{stage}/orders FROM (SELECT CAST({row_id} AS BIGINT) AS id, "
                    f"'{name}' AS name) FORMAT = (TYPE = JSON)"
                )
                [path] = {r["name"] for r in await rows(f"LIST @{stage}/orders")} - before
                return str(path)

            kept, changed = await put(1, "ann"), await put(2, "bo")
            listed = {r["name"]: r for r in await rows(f"LIST @{stage}/orders")}
            assert set(listed) == {kept, changed}

            # The app loaded both; it saw `changed` at another version.
            app_pipe = {
                "id": str(uuid4()), "database_name": database, "name": pipe_name,
                "target_table": app_table,
                "definition": f"INSERT INTO {app_table} SELECT * FROM @landing/orders/*.json",
                "source": {"form": "stage", "stage_name": "landing", "format": "json",
                           "options": [], "stage_label": f"@{database}.raw.landing",
                           "segments": ["orders", "*.json"]},
                "state": "RUNNING", "owner_role": "SALES_ETL", "created_by": "alice",
                "task_id": "app-task",
                "finished_files": [
                    {"file_name": kept, "file_size": listed[kept]["size"],
                     "file_version": str(listed[kept]["etag"])},
                    {"file_name": changed, "file_size": listed[changed]["size"],
                     "file_version": "an-older-version"},
                ],
            }
            stages = {f"{database}.raw.landing": {"stage": stage}}
            # The import records the key of each unchanged file; a COPY of
            # that file records the same key.
            file_rows, keyed = await m.files_step([app_pipe], stages, {}, run)
            assert file_rows[0]["status"] == "needs_decision"
            assert file_rows[0]["needs_decision"] == [{"file": changed, "reason": "changed"}]
            [key] = keyed[app_table]
            described = {r["property"]: r["value"] for r in await rows(f"DESCRIBE STAGE {stage}")}
            assert key == {"stage": described["object_id"], "path": kept,
                           "size": listed[kept]["size"], "etag": listed[kept]["etag"]}
            await rows(f"COPY INTO {table} FROM @{stage} "
                       f"PATTERN = '{m.pattern_regex(kept.split('/'))}' FORMAT = (TYPE = JSON)")

            # Create, give to the owner, verify. The policy store records
            # the new pipe's owner on its next pass; until then the transfer
            # is refused and apply runs again.
            suspended: list[str] = []

            async def suspend(pipe: dict[str, Any]) -> None:
                suspended.append(pipe["name"])

            deadline = time.monotonic() + 60
            while True:
                applied = await m.apply_step([app_pipe], stages, run, suspend)
                if applied[0]["status"] != "failed" or time.monotonic() > deadline:
                    break
                await asyncio.sleep(1)
            assert applied[0]["status"] == "verified", applied
            assert (applied[0]["owner_role"], applied[0]["run_as_user"]) == ("sales_etl", "alice")
            assert suspended == [pipe_name]
            again = await m.apply_step([app_pipe], stages, run, suspend)
            assert again[0]["status"] == "verified" and again[0]["already_created"] is True

            # Held while a loaded file is undecided or the table unverified.
            held = await m.resume_step([app_pipe], stages, {}, {app_table}, run)
            assert held[0]["status"] == "held"
            assert held[0]["reasons"] == ["1 loaded files need a decision"]
            shown = await rows(f"SHOW PIPES LIKE '{pipe_name}' IN SCHEMA {schema}")
            assert str(shown[0]["state"]).lower() == "suspended"
            decided = {f"{database}.{pipe_name}": {"skip": set(), "force": {changed}}}
            resumed = await m.resume_step([app_pipe], stages, decided,
                                          {app_table}, run)
            assert resumed[0]["status"] == "resumed", resumed

            # A new file arrives. Each load runs as alice under sales_etl
            # and loads only what the table does not hold.
            await put(3, "cy")
            last = ""
            for expected in ("3", "3"):
                await rows(f"ALTER PIPE {schema}.{pipe_name} REFRESH")
                result = await _await_run(iceberg["engine_db"], database, pipe_name, last)
                last = result["run_id"]
                if result["state"] != "succeeded":
                    result["refusal"] = await _load_as_owner(stage, table)
                    # What the gateway holds for the owner role, and what it
                    # logged, so a refusal names its cause.
                    try:
                        grants = await rows("SHOW GRANTS TO ROLE sales_etl")
                    except Exception as e:  # noqa: BLE001 - part of the diagnosis
                        grants = [{"error": str(e)}]
                    logged = (tmp_path / "audit.log").read_text(errors="replace")
                    # The store's object grants to the role and the
                    # database's schema records: a grant whose object is
                    # no live record is left out of SHOW GRANTS.
                    stored = await (await env.admin.execute(
                        "SELECT object_id::text, object_kind, privilege "
                        "FROM lakespace_meta.lakespace_object_privileges WHERE grantee_role = %s",
                        ("sales_etl",))).fetchall()
                    async with await psycopg.AsyncConnection.connect(
                            iceberg["engine_db"], autocommit=True) as pg:
                        records = await (await pg.execute(
                            "SELECT object_id::text, schema_name, kind, created_at::text, "
                            "dropped_at::text FROM lakespace_engine.engine_objects "
                            "WHERE database_name = %s AND kind = 'schema' ORDER BY created_at",
                            (database,))).fetchall()
                    result["refusal"] += (f"; stored object grants {stored!r}; "
                                          f"schema records {records!r}")
                    result["refusal"] += (f"; grants to sales_etl {grants!r}; "
                                          f"gateway stderr {logged.splitlines()[-15:]!r}")
                assert (result["state"], result["owner"], result["role"]) == (
                    "succeeded", "alice", "sales_etl"), (
                    f"run {result['state']} ({result.get('error_code')}) as "
                    f"{result['owner']} under {result['role']}; the same load in alice's "
                    f"session: {result.get('refusal')}")
                count = await rows(f"SELECT count(*) AS n FROM {table}")
                assert str(count[0]["n"]) == expected
            ids = await rows(f"SELECT id FROM {table} ORDER BY id")
            assert [int(r["id"]) for r in ids] == [1, 2, 3]
