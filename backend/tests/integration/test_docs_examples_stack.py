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
``CREATE`` on the database and the create privileges and ownership of the
section schema and of each object the examples create.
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

from .docs_examples import SECTIONS, created_objects, queues_work, section_examples
from .test_nova_dataset_inspection import catalog_config
from .test_nova_gateway_e2e import KEY, _studio_user, running_gateway

pytestmark = pytest.mark.gateway

#: Run states of a run that has not finished.
_OPEN = {"pending", "running"}
#: Run states of a finished run that did what the page says.
_FINE = {"succeeded", "skipped"}


def _stack_values(stack: Path) -> dict[str, str]:
    return dict(
        line.split("=", 1) for line in (stack / ".env").read_text().splitlines() if "=" in line
    )


def _privileges(section: str) -> tuple[list[dict], list[dict]]:
    """The reader role's table grants and privileges for one section."""
    schema, _ = SECTIONS[section]
    qualified = f"lake.{schema}"
    privileges = [{"privilege": "create", "on": "lake"}] + [
        {"privilege": privilege, "on": qualified}
        for privilege in (
            "create", "ownership", "create task", "create stage", "create pipe",
            "create dynamic table",
        )
    ]
    grants = []
    objects = {
        found
        for example in section_examples(section)
        if example.run
        for found in created_objects(example.sql, schema)
    }
    for kind, name in sorted(objects):
        if kind in ("table", "view", "stream"):
            grants.append({"table": name})
            privileges.append({"privilege": "ownership", "on": name})
        elif kind == "dynamic_table":
            privileges += [{"kind": kind, "privilege": p, "on": name}
                           for p in ("ownership", "select")]
        else:
            privileges.append({"kind": kind, "privilege": "ownership", "on": name})
    return grants, privileges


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


async def _run(sql: str, schema: str | None) -> list:
    from app.modules.query.worksheet import run_worksheet

    reader = SecurityContext.from_session(_studio_user("reader", "author"))
    entries = await run_worksheet(
        sql, reader, database="lake", schema=schema,
        max_rows=200, confirm=True, allow_stage_export=True,
    )
    assert isinstance(entries, list), "an example changed the role"
    return [entry.result for entry in entries]


async def _runs(schema: str) -> list[dict]:
    [result] = await _run(f"SHOW TASK RUNS IN SCHEMA lake.{schema} LIMIT 200", schema)
    assert result.success, result.error
    return [dict(zip(result.columns, row, strict=True)) for row in result.rows]


async def _wait_for_runs(schema: str) -> None:
    for _ in range(90):
        if not any(run["state"] in _OPEN for run in await _runs(schema)):
            return
        await asyncio.sleep(1)
    raise AssertionError(f"runs in lake.{schema} did not finish: {await _runs(schema)}")


@pytest.mark.parametrize("gateway", sorted(SECTIONS), indirect=True)
async def test_every_docs_example_runs_on_the_engine(gateway) -> None:
    section = gateway
    schema, _ = SECTIONS[section]
    failures = []
    # The section's first example creates its schema; the later ones start in it.
    current = None
    try:
        for example in section_examples(section):
            if not example.run:
                continue
            results = await _run(example.sql, current)
            current = schema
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
                await _wait_for_runs(schema)
        await _wait_for_runs(schema)
        failed = [run for run in await _runs(schema) if run["state"] not in _FINE]
        assert not failures, "\n".join(failures)
        assert not failed, failed
    finally:
        await _run(f"DROP SCHEMA IF EXISTS lake.{schema} CASCADE", None)
