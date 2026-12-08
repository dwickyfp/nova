"""Tasks made with plain CREATE TASK on the Tasks page (W5 R19 B2).

A task created in a worksheet is the gateway's, not the app scheduler's. The
Tasks page lists it next to the app's graphs, read with ``SHOW TASKS`` and
``SHOW TASK RUNS`` in the caller's own gateway session; Run, Suspend, Resume
and Delete are statements on the governed SQL path. These tests run against
the disposable catalog stack, with no StarRocks and no administrative
identity. The app scheduler's store holds nothing here.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import os
from pathlib import Path
from uuid import uuid4

import pytest
from cryptography.fernet import Fernet
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from fastapi import HTTPException

from app.core import security
from app.core.config import settings
from app.core.metadata_scope import acting_as
from app.modules.access_control.security_context import SecurityContext
from app.modules.task_orchestration import router, schemas
from app.modules.task_orchestration.repository import task_orchestration_repository
from app.sql_frontend.engine import selection
from app.sql_frontend.engine.assertion import sign_assertion
from app.sql_frontend.engine.gateway import GatewayClient
from app.sql_frontend.engine.lakespace import LakeSpaceEngine

from .test_lakespace_dataset_inspection import catalog_config
from .test_lakespace_gateway_e2e import KEY, _studio_user, running_gateway

pytestmark = pytest.mark.gateway


def _builder() -> dict:
    return _studio_user("cy", "builder")


def _reader() -> dict:
    return _studio_user("bob", "reader")


@pytest.fixture
def graph(tmp_path, monkeypatch):
    """``builder`` owns ``nightly`` (every day) and ``publish`` after it, both
    made with plain CREATE TASK; ``reader`` holds no grant on either."""
    stack = os.environ.get("LAKESPACE_INSPECT_TEST_CATALOG")
    if not stack:
        pytest.skip("requires the disposable catalog stack")
    monkeypatch.setattr(settings, "FERNET_KEY", Fernet.generate_key().decode())
    monkeypatch.setattr(security, "_fernet", None)
    run_id = uuid4().hex[:12]
    database = "tasks_" + run_id
    schema = f"{database}.etl_{run_id}"
    root, child = f"{schema}.nightly", f"{schema}.publish"
    config = {
        "coordinator": {
            "db": catalog_config(Path(stack))["engine_db"],
            "name": database.replace("_", "-"),
        },
        "listen": "127.0.0.1:0",
        "assertion_keys": {
            KEY.kid: base64.b64encode(
                KEY.private_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
            ).decode()
        },
        "databases": [{"name": database, "iceberg": catalog_config(Path(stack))}],
        "users": [
            {"name": "cy", "roles": ["builder"]},
            {"name": "bob", "roles": ["reader"]},
        ],
        "roles": [
            {
                "name": "builder",
                "grants": [],
                "privileges": [
                    {"privilege": "create", "on": database},
                    {"privilege": "create", "on": schema},
                    {"privilege": "ownership", "on": schema},
                    {"privilege": "create task", "on": schema},
                    {"kind": "task", "privilege": "ownership", "on": root},
                    {"kind": "task", "privilege": "ownership", "on": child},
                ],
            },
            {"name": "reader", "grants": []},
        ],
    }

    # The app scheduler's store is empty: every graph here is the gateway's.
    async def nothing(*_args, **_kwargs):
        return []

    async def no_tallies(*_args, **_kwargs):
        return {}

    async def no_row(*_args, **_kwargs):
        return None

    for name in ("list_all_edges", "list_tasks"):
        monkeypatch.setattr(task_orchestration_repository, name, nothing)
    for name in ("count_graph_runs_by_graph", "latest_graph_runs"):
        monkeypatch.setattr(task_orchestration_repository, name, no_tallies)
    for name in ("find_task", "get_graph_run"):
        monkeypatch.setattr(task_orchestration_repository, name, no_row)

    async def persist(*_args, **_kwargs) -> None:
        return None

    from app.common import audit

    monkeypatch.setattr(audit, "_persist", persist)

    with running_gateway(config, tmp_path, tmp_path / "audit.log") as address:
        client = GatewayClient("grpc://" + address)
        engine = LakeSpaceEngine(GatewayClient("grpc://" + address, timeout_seconds=30), KEY)
        monkeypatch.setattr(selection, "_ENGINE", engine)  # what current_engine() returns
        monkeypatch.setattr(settings, "LAKESPACE_ENGINE_DATABASE", database)
        try:
            assertion = sign_assertion(
                KEY, principal="cy", role="builder", security_context_version=1, session="setup"
            )
            with client.open_session(assertion) as builder:

                def run(sql: str) -> list:
                    return list(builder.query(sql).batches)

                run(f"CREATE SCHEMA {schema}")
                run(f"CREATE TASK {root} SCHEDULE = EVERY 1 DAY AS SELECT 1")
                run(f"CREATE TASK {child} AFTER {root} AS SELECT 2")
                try:
                    yield {"graph_id": root, "root": root, "child": child, "run": run}
                finally:
                    for task in (child, root):
                        # The delete test dropped them already.
                        with contextlib.suppress(Exception):
                            run(f"DROP TASK IF EXISTS {task}")
                    run(f"DROP SCHEMA {schema}")
        finally:
            client.close()
            engine._client.close()


async def _runs(graph_id: str) -> schemas.GraphRunListResponse:
    return await router.list_graph_runs(graph_id, limit=10, offset=0, user=_builder())


async def test_a_task_made_in_a_worksheet_is_listed_with_its_graph(graph) -> None:
    # The caller's identity, as a signed-in request carries it.
    async with acting_as(SecurityContext.from_session(_builder())):
        listed = await router.list_graphs(_builder())
        summary = next(g for g in listed.graphs if g.graph_id == graph["graph_id"])
        assert (summary.root_task, summary.node_count, summary.owner_role, summary.can_run) == (
            "nightly", 2, "builder", True
        )
        # A gateway task is created suspended.
        assert (summary.schedule_kind, summary.lifecycle_state) == ("interval", "SUSPENDED")
        # The task after the root is a node of its graph, not a graph of its own.
        assert not any(g.graph_id == graph["child"] for g in listed.graphs)

        detail = await router.get_graph(graph["graph_id"], _builder())
        assert [node.name for node in detail.nodes] == ["nightly", "publish"]
        assert [(e.parent_task, e.child_task, e.edge_kind) for e in detail.edges] == [
            ("nightly", "publish", "after")
        ]
        sql = await router.get_task_sql(graph["graph_id"], graph["child"], _builder())
        assert "SELECT 2" in (sql.sql or "")


async def test_a_role_without_a_grant_sees_no_gateway_task(graph) -> None:
    # The caller's identity, as a signed-in request carries it.
    async with acting_as(SecurityContext.from_session(_reader())):
        listed = await router.list_graphs(_reader())
        assert all(g.graph_id != graph["graph_id"] for g in listed.graphs)
        with pytest.raises(HTTPException) as refused:
            await router.get_graph(graph["graph_id"], _reader())
        assert refused.value.status_code == 404


async def test_run_now_runs_the_graph_on_the_gateway_and_lists_the_run(graph) -> None:
    # The caller's identity, as a signed-in request carries it.
    async with acting_as(SecurityContext.from_session(_builder())):
        started = await router.run_graph(graph["graph_id"], _builder())
        assert started.id and started.trigger_type == "manual"
        for _ in range(60):
            runs = await _runs(graph["graph_id"])
            finished = [run for run in runs.runs if run.id == started.id and run.state == "success"]
            if finished:
                break
            await asyncio.sleep(1)
        else:
            raise AssertionError(f"the run did not succeed: {runs}")
        detail = await router.get_graph_run(started.id, _builder())
        assert (detail.run.graph_id, detail.run.state) == (graph["graph_id"], "success")


async def test_resume_suspend_and_delete_go_through_the_gateway(graph) -> None:
    # The caller's identity, as a signed-in request carries it.
    async with acting_as(SecurityContext.from_session(_builder())):
        async def listed_state() -> str:
            listed = await router.list_graphs(_builder())
            return next(
                g for g in listed.graphs if g.graph_id == graph["graph_id"]
            ).lifecycle_state

        resumed = await router.set_graph_lifecycle(
            graph["graph_id"], schemas.LifecycleRequest(state="STARTED"), _builder()
        )
        assert resumed.lifecycle_state == "STARTED"
        assert await listed_state() == "STARTED"
        suspended = await router.set_graph_lifecycle(
            graph["graph_id"], schemas.LifecycleRequest(state="SUSPENDED"), _builder()
        )
        assert suspended.lifecycle_state == "SUSPENDED"
        assert await listed_state() == "SUSPENDED"

        dropped = await router.drop_graph(graph["graph_id"], _builder())
        assert dropped.dropped == ["publish", "nightly"]
        listed = await router.list_graphs(_builder())
        assert all(g.graph_id != graph["graph_id"] for g in listed.graphs)
