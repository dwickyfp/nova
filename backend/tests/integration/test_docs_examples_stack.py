"""The ``/docs`` SQL examples of the SQL guides, tasks, streams and stages, run
on the engine built from this commit.

Project rule: a docs example ships only after a live run proves it. Each
section's pages are run in reading order, every runnable ``sql`` fence as one
SQL worksheet script, as a reader would run them under one role in the
``lake`` database. A fence that queues work (``EXECUTE TASK``,
``ALTER PIPE ... REFRESH``) is followed by a wait for its runs, and at the end
every task and pipe run of the section has finished without failing.

The gateway runs on the disposable catalog stack with its stage vendor, so
stage files are real objects and tasks run on the gateway's own scheduler.
Its static policy gives the reader's role what the pages say it needs:
``CREATE DATABASE`` on the account, ``CREATE`` on ``lake`` and the create
privileges and ownership of the section schema and of each database, schema
and object the examples create. An internal catalog on the stack's Polaris
serves the databases ``CREATE DATABASE`` makes, as a deployment's does.
"""

from __future__ import annotations

import asyncio
import base64
import os
from pathlib import Path

import pytest
from cryptography.fernet import Fernet
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from app.core import security
from app.core.config import settings
from app.modules.access_control.security_context import SecurityContext
from app.sql_frontend.engine import selection
from app.sql_frontend.engine.lakespace import LakeSpaceEngine

from .docs_examples import (
    SECTIONS,
    created_objects,
    queues_work,
    section_examples,
    section_scope,
)
from .test_lakespace_dataset_inspection import catalog_config
from .test_lakespace_gateway_e2e import KEY, _studio_user, running_gateway

pytestmark = pytest.mark.gateway

#: Run states of a run that has not finished.
_OPEN = {"pending", "running"}
#: Run states of a finished run that did what the page says.
_FINE = {"succeeded", "skipped"}


def _stack_values(stack: Path, name: str = ".env") -> dict[str, str]:
    return dict(
        line.split("=", 1) for line in (stack / name).read_text().splitlines() if "=" in line
    )


#: What the reader role holds on each schema it creates or selects.
_SCHEMA_PRIVILEGES = (
    "create", "ownership", "create task", "create stage", "create pipe",
    "create dynamic table", "create function",
)


def _created(section: str) -> list[tuple[str, str]]:
    """``(kind, name)`` of everything the section's runnable examples create,
    in page order, without repeats."""
    database, schema = section_scope(section)
    found: dict[tuple[str, str], None] = {}
    for example in section_examples(section):
        if example.run:
            found.update(dict.fromkeys(created_objects(example.sql, database, schema)))
    return list(found)


def _schemas(section: str) -> list[str]:
    """The section's schema and every schema its examples create."""
    database, schema = section_scope(section)
    names = [f"{database}.{schema}"]
    names += [name for kind, name in _created(section) if kind == "schema"]
    return list(dict.fromkeys(names))


def _privileges(section: str) -> tuple[list[dict], list[dict]]:
    """The reader role's table grants and privileges for one section."""
    privileges = [
        {"privilege": "create database", "on": "account"},
        {"privilege": "create", "on": "lake"},
    ]
    privileges += [
        {"privilege": privilege, "on": name}
        for name in _schemas(section)
        for privilege in _SCHEMA_PRIVILEGES
    ]
    grants = []
    for kind, name in _created(section):
        if kind == "database":
            privileges += [{"privilege": p, "on": name} for p in ("create", "usage")]
        elif kind == "schema":
            continue
        elif kind in ("table", "view", "stream"):
            grants.append({"table": name})
            privileges.append({"privilege": "ownership", "on": name})
        elif kind == "dynamic_table":
            privileges += [{"kind": kind, "privilege": p, "on": name}
                           for p in ("ownership", "select")]
        elif kind == "function":
            privileges += [{"kind": kind, "privilege": p, "on": name}
                           for p in ("ownership", "usage")]
        else:
            privileges.append({"kind": kind, "privilege": "ownership", "on": name})
    return grants, privileges


def _internal_catalog(values: dict[str, str]) -> dict:
    """An internal catalog on the stack's Polaris, as the gateway's
    ``internal_databases`` binary test configures it: new databases get
    their own Polaris catalog under ``databases/`` and the principals of
    ``lake``."""
    listing = ["NAMESPACE_LIST", "TABLE_LIST", "NAMESPACE_READ_PROPERTIES",
               "TABLE_READ_PROPERTIES"]
    management = values["LAKESPACE_CATALOG_POLARIS_URI"].removesuffix("/api/catalog")
    return {
        "template": "lake",
        "management_uri": management + "/api/management/v1",
        "admin_credential": "root:" + values["POLARIS_ROOT_SECRET"],
        "realm": values["LAKESPACE_POLARIS_REALM"],
        "lake_root": f"s3://{values['LAKE_BUCKET']}/databases",
        "storage_config": {
            "storageType": "S3",
            "endpoint": values["LAKESPACE_CATALOG_S3_ENDPOINT"],
            "endpointInternal": "http://object-store:9000",
            "stsEndpoint": "http://object-store:9000",
            "stsUnavailable": False,
            "pathStyleAccess": True,
            "roleArn": "arn:aws:iam::000000000000:role/lakespace-lake",
            "kmsUnavailable": True,
            "region": "us-east-1",
        },
        "catalog_roles": [
            {"catalog_role": "engine_plan", "principal_role": "lakespace_planner",
             "privileges": ["TABLE_READ_DATA", *listing]},
            {"catalog_role": "engine_write", "principal_role": "lakespace_writer",
             "privileges": [
                 "TABLE_WRITE_DATA", "TABLE_CREATE", "TABLE_DROP", "TABLE_MANAGE_STRUCTURE",
                 "TABLE_WRITE_PROPERTIES", "NAMESPACE_CREATE", "NAMESPACE_DROP",
                 "NAMESPACE_WRITE_PROPERTIES", *listing,
             ]},
            {"catalog_role": "engine_maintain", "principal_role": "lakespace_maintenance",
             "privileges": ["TABLE_WRITE_DATA", "TABLE_REMOVE_SNAPSHOTS", *listing]},
        ],
    }


@pytest.fixture
def gateway(request, tmp_path, monkeypatch):
    directory = os.environ.get("LAKESPACE_INSPECT_TEST_CATALOG")
    if not directory:
        pytest.skip("requires the disposable catalog stack")
    stack = Path(directory)
    values = _stack_values(stack)
    # The signed-in session carries an encrypted session password.
    monkeypatch.setattr(settings, "FERNET_KEY", Fernet.generate_key().decode())
    monkeypatch.setattr(security, "_fernet", None)
    secret = tmp_path / "stage-vendor-secret"
    secret.touch(mode=0o600)
    secret.write_text(values["LAKESPACE_STAGE_VENDOR_SECRET_KEY"])
    iceberg = catalog_config(stack)
    # Table maintenance statements and SHOW TABLE HEALTH need a maintenance
    # principal; no worker runs here, so a maintenance job stays queued.
    principals = _stack_values(stack, "principals.env")
    iceberg["maintenance_credential"] = (
        principals["LAKESPACE_MAINTENANCE_CLIENT_ID"] + ":"
        + principals["LAKESPACE_MAINTENANCE_CLIENT_SECRET"]
    )
    iceberg["maintenance_workers"] = 0
    iceberg["stage_vendor"] = {
        "sts_endpoint": values["LAKESPACE_CATALOG_S3_ENDPOINT"],
        "s3_endpoint": values["LAKESPACE_CATALOG_S3_ENDPOINT"],
        "access_key_id": values["LAKESPACE_STAGE_VENDOR_ACCESS_KEY"],
        "secret_key": {"file": str(secret)},
    }
    section = request.param
    grants, privileges = _privileges(section)
    config = {
        "coordinator": {"db": iceberg["engine_db"], "name": f"docs-{section}"},
        "listen": "127.0.0.1:0",
        "assertion_keys": {KEY.kid: base64.b64encode(
            KEY.private_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        ).decode()},
        "databases": [{"name": "lake", "iceberg": iceberg}],
        "internal_catalog": _internal_catalog(values),
        "users": [{"name": "reader", "roles": ["author"]}],
        "roles": [{"name": "author", "grants": grants, "privileges": privileges}],
    }
    with running_gateway(config, tmp_path, tmp_path / "audit.log") as address:
        from app.sql_frontend.engine.gateway import GatewayClient

        engine = LakeSpaceEngine(GatewayClient("grpc://" + address, timeout_seconds=60), KEY)
        monkeypatch.setattr(selection, "_ENGINE", engine)  # what current_engine() returns
        try:
            yield section
        finally:
            engine._client.close()


async def _run(sql: str, scope: tuple[str, str] | None) -> list:
    """Run one worksheet script in ``scope`` (database, schema), or in
    ``lake`` with no schema selected."""
    from app.modules.query.worksheet import run_worksheet

    database, schema = scope or ("lake", None)
    reader = SecurityContext.from_session(_studio_user("reader", "author"))
    entries = await run_worksheet(
        sql, reader, database=database, schema=schema,
        max_rows=200, confirm=True, allow_stage_export=True,
    )
    assert isinstance(entries, list), "an example changed the role"
    return [entry.result for entry in entries]


async def _runs(scope: tuple[str, str]) -> list[dict]:
    database, schema = scope
    [result] = await _run(
        f"SHOW TASK RUNS IN SCHEMA {database}.{schema} LIMIT 200", scope
    )
    assert result.success, result.error
    return [dict(zip(result.columns, row, strict=True)) for row in result.rows]


async def _wait_for_runs(scope: tuple[str, str]) -> None:
    for _ in range(90):
        if not any(run["state"] in _OPEN for run in await _runs(scope)):
            return
        await asyncio.sleep(1)
    raise AssertionError(f"runs in {'.'.join(scope)} did not finish: {await _runs(scope)}")


@pytest.mark.parametrize("gateway", sorted(SECTIONS), indirect=True)
async def test_every_docs_example_runs_on_the_engine(gateway) -> None:
    section = gateway
    scope = section_scope(section)
    failures = []
    # The section's first example creates its schema; the later ones start in it.
    current = None
    try:
        for example in section_examples(section):
            if not example.run:
                continue
            results = await _run(example.sql, current)
            current = scope
            for _ in range(60 if example.waits else 0):
                if results[-1].success:
                    break
                await asyncio.sleep(1)
                results = await _run(example.sql, current)
            last = results[-1]
            if example.fails:
                if last.success or last.error_code != example.fails:
                    failures.append(f"{example.label}: expected {example.fails}, got "
                                    f"{last.error_code} {last.error}")
            else:
                failures += [f"{example.label}: {r.error_code} {r.error}"
                             for r in results if not r.success]
            if queues_work(example.sql):
                await _wait_for_runs(scope)
        await _wait_for_runs(scope)
        failed = [run for run in await _runs(scope) if run["state"] not in _FINE]
        assert not failures, "\n".join(failures)
        assert not failed, failed
    finally:
        # A database cannot be dropped (DDL grammar §2); its schemas can.
        for name in reversed(_schemas(section)):
            await _run(f"DROP SCHEMA IF EXISTS {name} CASCADE", None)
