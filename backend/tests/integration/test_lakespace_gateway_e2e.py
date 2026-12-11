"""W2 exit: the first SELECT from Studio and Dataviz runs end to end on LakeSpace.

Starts the ``lakespace-gateway`` binary (engine/crates/lakespace-gateway) on loopback
with one Parquet table under a static policy, configures the engine the way a
deployment does (the gateway location and the assertion key, read by
``current_engine()``), and drives:

* Studio's query path: ``QueryService.execute`` (parse, bind through the
  engine's catalog, plan, execute on the caller's own engine session);
* Dataviz's query path: one held engine session per request
  (``held_engine_session``), the query service, and the engine's output
  schema.

StarRocks stays the default engine until the W5 cutover. No Docker and no
StarRocks: audit and metadata writes are recorded in memory, because they are
not user data and stay with ``LAKESPACE_SYSTEM``.

Sessions open by identity assertion (IDENTITY_ASSERTION.md), signed with a
key generated for this test and verified by the gateway with its public key.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import subprocess
import time
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import pyarrow as pa
import pyarrow.flight as flight
import pyarrow.parquet as pq
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import (
    Encoding,
    NoEncryption,
    PrivateFormat,
    PublicFormat,
)
from pydantic import SecretStr

from app.core.exceptions import StarRocksError
from app.core.metadata_scope import acting_as
from app.core.security import encrypt_password
from app.modules.access_control.security_context import SecurityContext
from app.sql_frontend.engine import current_engine, selection
from app.sql_frontend.engine.assertion import AssertionKey, authorization_header, sign_assertion
from app.sql_frontend.engine.lakespace import LakeSpaceEngine, LakeSpaceSession

pytestmark = pytest.mark.gateway

ROOT = Path(__file__).resolve().parents[3]
KEY = AssertionKey("e2e-test", Ed25519PrivateKey.generate())  # test-only, per run


def _binary() -> Path:
    """The gateway binary; CI names it in ``LAKESPACE_GATEWAY_BIN`` and never skips."""
    prefix = "NOVA_GATEWAY_"  # rebrand-r1: keep, rebrand-r8a: keep, rebrand-r8: keep
    old = sorted(name for name in os.environ if name.startswith(prefix))
    if old:  # renamed in rebrand R1, without a fallback
        pytest.fail(f"{', '.join(old)} renamed to LAKESPACE_GATEWAY_*")
    configured = os.environ.get("LAKESPACE_GATEWAY_BIN")
    if configured:
        path = Path(configured)
        if not (path.is_file() and os.access(path, os.X_OK)):
            pytest.fail(f"LAKESPACE_GATEWAY_BIN is not an executable: {path}")
        return path
    for candidate in (
        ROOT / "engine/target/release/lakespace-gateway",
        ROOT / "engine/target/debug/lakespace-gateway",
    ):
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return candidate
    pytest.skip(
        "the gateway is not built (cargo build -p lakespace-gateway, or LAKESPACE_GATEWAY_BIN)"
    )


@pytest.fixture
def gateway_audit(tmp_path: Path) -> Path:
    return tmp_path / "gateway-audit.log"


@pytest.fixture
def gateway_ttl() -> int:
    """Gateway session lifetime in seconds; a test parametrizes it to expire sessions."""
    return 3600


@pytest.fixture
def ai_app(monkeypatch) -> Iterator[dict]:
    """The app's internal AI function API (``llm_functions/engine_api.py``)
    served on loopback, with the internal token the gateway presents. The
    provider behind it is replaced: no model is called, and each prompt it
    would have sent is kept in ``prompts``. Audit events go to ``audits``."""
    import socket
    import threading
    from types import SimpleNamespace

    import uvicorn
    from fastapi import FastAPI

    from app.core.config import settings
    from app.modules.llm_functions import engine_api

    state: dict = {"token": "e2e-internal-token", "prompts": [], "audits": [],
                   "refusal": None}
    monkeypatch.setattr(settings, "LAKESPACE_INTERNAL_TOKEN", state["token"])

    async def selected(function_type: str):
        if state["refusal"]:
            return None, state["refusal"]
        return {"id": "alias-1", "provider_id": "provider-1", "system_prompt": None,
                "default_params": None}, None

    async def resolve(alias_id: str):
        return SimpleNamespace(model_name="e2e-model")

    async def send(resolved, payload: dict) -> dict:
        prompt = payload["messages"][0]["content"]
        state["prompts"].append(prompt)
        answer = "eng" if prompt.endswith("ana") or prompt.endswith("bo") else "ops"
        return {"choices": [{"message": {"content": answer}}], "usage": {"total_tokens": 3}}

    async def audit(**event) -> None:
        state["audits"].append(event)

    monkeypatch.setattr(engine_api, "selected_function_alias", selected)
    monkeypatch.setattr(engine_api.llm_gateway, "resolve", resolve)
    monkeypatch.setattr(engine_api.llm_gateway, "send", send)
    monkeypatch.setattr(engine_api, "write_audit_log", audit)
    app = FastAPI()
    app.include_router(engine_api.router, prefix="/api/v1/internal/llm")
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    state["endpoint"] = f"http://127.0.0.1:{listener.getsockname()[1]}"
    server = uvicorn.Server(uvicorn.Config(app, log_level="warning", lifespan="off"))
    thread = threading.Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
    thread.start()
    deadline = time.monotonic() + 10
    while not server.started:
        if time.monotonic() > deadline or not thread.is_alive():
            raise AssertionError("the internal AI function API did not start")
        time.sleep(0.02)
    try:
        yield state
    finally:
        server.should_exit = True
        thread.join(timeout=10)


@pytest.fixture
def gateway_extra(tmp_path: Path, request: pytest.FixtureRequest) -> dict:
    """Extra gateway settings: ``ai_functions`` pointing at ``ai_app`` for a
    test that uses it, with the token in a private file."""
    if "ai_app" not in request.fixturenames:
        return {}
    app = request.getfixturevalue("ai_app")
    token = tmp_path / "internal-token"
    token.touch(mode=0o600)
    token.write_text(app["token"])
    return {"ai_functions": {"endpoint": app["endpoint"], "token": {"file": str(token)},
                             "batch_rows": 16, "timeout_secs": 10}}


@pytest.fixture
def events(tmp_path: Path) -> dict:
    """A second table for a test that asks for it: ``lakespace.public.events``, with
    a ``TIMESTAMPTZ`` column, granted to alice's analyst role unfiltered."""
    path = tmp_path / "events.parquet"
    pq.write_table(
        pa.table({
            "name": ["ana", "ana", "bo"],
            "amount": pa.array([10, 20, 30], pa.int64()),
            "ts": pa.array([1_719_792_000_000_000, 1_719_878_400_000_000, 1_719_964_800_000_000],
                           pa.timestamp("us", tz="UTC")),
        }),
        path,
    )
    return {"table": {"name": "lakespace.public.events", "parquet": str(path)},
            "grant": {"table": "lakespace.public.events"}}


@pytest.fixture
def gateway(
    tmp_path: Path, gateway_audit: Path, gateway_ttl: int, gateway_extra: dict,
    request: pytest.FixtureRequest,
) -> Iterator[str]:
    """The gateway on loopback: alice's analyst role reads eng rows, salary
    masked, and may create models in ``lakespace.public``; bob's reader may not.
    With the ``events`` fixture, analyst also reads ``lakespace.public.events``."""
    emp = tmp_path / "emp.parquet"
    pq.write_table(
        pa.table({
            "dept": ["eng", "eng", "ops"],
            "name": ["ana", "bo", "cy"],
            "salary": pa.array([300, 200, 100], pa.int32()),
        }),
        emp,
    )
    settings = {
        "listen": "127.0.0.1:0",
        "session_ttl_secs": gateway_ttl,
        "tables": [{"name": "lakespace.public.emp", "parquet": str(emp)}],
        "assertion_keys": {KEY.kid: base64.b64encode(
            KEY.private_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        ).decode()},
        "users": [
            {"name": "alice", "roles": ["analyst"]}, {"name": "bob", "roles": ["reader"]},
            {"name": "dana", "roles": ["analyst", "reader"]},  # switches roles
            {"name": "ada", "roles": ["accountadmin"]},  # reads gateway metrics
            # Service principals (W5 R7). No role holds IMPERSONATE here.
            {"name": "lakespace_stream_writer", "kind": "service",
             "purposes": ["stream_writer"], "roles": ["reader"]},
            {"name": "task_worker", "kind": "service",
             "purposes": ["task_worker_impersonation"], "roles": ["reader"]},
        ],
        "roles": [
            {"name": "analyst", "grants": [{"table": "lakespace.public.emp",
             "row_filter": "dept = 'eng'", "masks": {"salary": "NULL"}}],
             "privileges": [{"privilege": "create model", "on": "lakespace.public"}]},
            {"name": "reader", "grants": []},
            {"name": "accountadmin", "grants": []},
        ],
        **gateway_extra,
    }
    if "events" in request.fixturenames:
        extra = request.getfixturevalue("events")
        settings["tables"].append(extra["table"])
        settings["roles"][0]["grants"].append(extra["grant"])
    try:
        with running_gateway(settings, tmp_path, gateway_audit) as address:
            yield address
    finally:
        kept = os.environ.get("LAKESPACE_GATEWAY_LOG_DIR")
        if kept and gateway_audit.exists():
            Path(kept).mkdir(parents=True, exist_ok=True)
            (Path(kept) / f"{request.node.name}.log").write_text(gateway_audit.read_text())


@contextmanager
def running_gateway(settings: dict, tmp_path: Path, gateway_audit: Path) -> Iterator[str]:
    config = tmp_path / "gateway.json"
    config.touch(mode=0o600)
    config.write_text(json.dumps(settings))
    binary = _binary()
    audit = gateway_audit.open("w")  # its audit lines go to stderr
    process = subprocess.Popen(
        [str(binary), "--config", str(config)],
        stdout=subprocess.PIPE, stderr=audit, text=True,
    )
    try:
        startup = []
        while True:
            line = process.stdout.readline() if process.stdout else ""
            startup.append(line)
            if line.startswith("lakespace-gateway listening on "):
                yield line.strip().rsplit(" ", 1)[-1]
                break
            if not line:
                # Why it stopped is on stderr, which goes to the audit file:
                # a refused setting is named there, never its value.
                audit.flush()
                stderr = gateway_audit.read_text().strip().splitlines()[-5:]
                details = "\n".join(["".join(startup).strip(), *stderr]).strip()
                raise AssertionError(details or "lakespace-gateway exited before listening")
    finally:
        process.terminate()
        process.wait(timeout=10)
        audit.close()
        config.unlink(missing_ok=True)


@pytest.fixture
def lakespace(gateway: str, monkeypatch) -> Iterator[LakeSpaceEngine]:
    """The engine ``current_engine()`` builds from LakeSpace settings, recording
    each identity it signs an assertion for in ``opened``."""
    from app.core.config import settings

    raw = KEY.private_key.private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption())
    monkeypatch.setattr(settings, "LAKESPACE_GATEWAY_LOCATION", f"grpc://{gateway}")
    monkeypatch.setattr(settings, "LAKESPACE_GATEWAY_TIMEOUT_SECONDS", 10.0)
    monkeypatch.setattr(settings, "LAKESPACE_ASSERTION_KEY_ID", KEY.kid)
    monkeypatch.setattr(
        settings, "LAKESPACE_ASSERTION_SIGNING_KEY", SecretStr(base64.b64encode(raw).decode())
    )
    monkeypatch.setattr(selection, "_ENGINE", None)  # built from the settings above
    engine = current_engine()
    assert isinstance(engine, LakeSpaceEngine)
    opened: list[tuple[str, str, int]] = []
    open_identity = engine._open

    def recording(identity: SecurityContext) -> LakeSpaceSession:
        opened.append(
            (identity.principal, identity.active_role, identity.security_context_version)
        )
        return open_identity(identity)

    monkeypatch.setattr(engine, "_open", recording)
    monkeypatch.setattr(engine, "opened", opened, raising=False)
    try:
        yield engine
    finally:
        engine._client.close()


@pytest.fixture(autouse=True)
def session_key(monkeypatch) -> None:
    """A test-only key for the session password the caller's session stores."""
    from cryptography.fernet import Fernet

    from app.core import security
    from app.core.config import settings

    monkeypatch.setattr(settings, "FERNET_KEY", Fernet.generate_key().decode())
    monkeypatch.setattr(security, "_fernet", None)


@pytest.fixture
def audited(monkeypatch) -> list:
    """Audit events, kept at the storage boundary instead of LAKESPACE_SYSTEM."""
    from app.common import audit

    events: list = []

    async def persist(actor, identity, event, *, success: bool) -> None:
        events.append((actor, event, success))

    monkeypatch.setattr(audit, "_persist", persist)
    return events


def _studio_user(name: str = "alice", role: str = "analyst") -> dict:
    return {
        "username": name,
        "session_id": f"sid-{name}",
        "roles": [role],
        "assigned_roles": [role],
        "default_role": role,
        "active_role": role,
        "security_context_version": 3,
        "encrypted_password": encrypt_password("never-sent-to-lakespace"),
    }


async def _run(user: dict, sql: str, **extra):
    from app.modules.query.service import query_service

    actor = SecurityContext.from_session(user)
    async with acting_as(actor):
        return await query_service.execute(
            sql=sql,
            username=user["username"],
            encrypted_password=user["encrypted_password"],
            role=user["active_role"],
            session_id=user["session_id"],
            security_context_version=user["security_context_version"],
            **extra,
        )


async def test_studio_runs_the_first_select_on_lakespace(lakespace, audited) -> None:
    result = await _run(
        _studio_user(), "SELECT name, salary FROM lakespace.public.emp ORDER BY name"
    )
    assert result.error is None, result.error
    assert result.columns == ["name", "salary"]
    assert result.rows == [["ana", None], ["bo", None]]  # eng rows only, salary masked
    assert result.engine_query_ids and result.correlation_status == "available"
    assert lakespace.opened and set(lakespace.opened) == {("alice", "analyst", 3)}
    actor, event, success = audited[-1]
    assert (actor.principal, actor.active_role, actor.security_context_version) == (
        "alice", "analyst", 3
    )
    assert success and event.engine_query_ids == tuple(result.engine_query_ids)


async def test_dataviz_reads_through_one_held_session_on_lakespace(lakespace, audited) -> None:
    from app.modules.viz.dataset_service import held_engine_session

    user = _studio_user()
    async with acting_as(SecurityContext.from_session(user)), held_engine_session(user):
        opened_for_request = len(lakespace.opened)
        first = await _run(user, "SELECT dept, name FROM lakespace.public.emp ORDER BY name")
        second = await _run(
            user, "SELECT count(*) AS n FROM lakespace.public.emp", max_rows=512
        )
        assert len(lakespace.opened) == opened_for_request  # both ran on the held session
    assert first.rows == [["eng", "ana"], ["eng", "bo"]]
    assert second.rows == [[2]]
    # The gateway names the output columns and their LakeSpace types.
    assert list(zip(first.columns, first.column_types, strict=True)) == [
        ("dept", "VARCHAR"), ("name", "VARCHAR")
    ]


async def test_dataviz_holds_a_session_without_a_stored_password(lakespace, audited) -> None:
    from app.modules.viz.dataset_service import held_engine_session

    user = _studio_user()
    # The gateway signs the held session in by identity; no password needed.
    signed_in = {key: value for key, value in user.items() if key != "encrypted_password"}
    async with acting_as(SecurityContext.from_session(user)), held_engine_session(signed_in):
        assert lakespace.opened == [("alice", "analyst", 3)]
        result = await _run(user, "SELECT name FROM lakespace.public.emp ORDER BY name")
        assert lakespace.opened == [("alice", "analyst", 3)]  # ran on the held session
    assert result.error is None and result.rows == [["ana"], ["bo"]]


async def test_a_role_without_a_grant_is_refused_and_audited(lakespace, audited) -> None:
    # The gateway's bound analysis refuses before anything runs (W5 R11), with
    # the wording of a missing table so the refusal does not reveal the table
    # exists (NSQL-VAL-008).
    refused = await _run(_studio_user("bob", "reader"), "SELECT name FROM lakespace.public.emp")
    assert refused.error_code == "lakespace_object_not_found"
    assert "the active role may not use it" in (refused.error or "")
    assert (refused.columns, refused.rows) == ([], [])
    actor, event, success = audited[-1]
    assert (actor.principal, actor.active_role, success, event.status) == (
        "bob", "reader", False, "ERROR"
    )
    assert event.error_message == refused.error
    missing = await _run(_studio_user("bob", "reader"), "SELECT name FROM lakespace.public.ghost")
    assert (missing.error, missing.error_code) == (refused.error, refused.error_code)
    # The table exists and alice's role reads it.
    assert (await _run(_studio_user(), "SELECT count(*) AS n FROM lakespace.public.emp")).rows == [
        [2]
    ]


async def test_a_role_the_principal_lacks_never_opens_a_session(
    lakespace, audited, gateway_audit
) -> None:
    # alice's session claims a role she is not granted: the gateway refuses
    # the assertion itself, before any statement.
    with pytest.raises(StarRocksError, match="refused the caller's identity"):
        await _run(_studio_user("alice", "reader"), "SELECT name FROM lakespace.public.emp")
    assert lakespace.opened == [("alice", "reader", 3)]
    logged = gateway_audit.read_text()
    assert "role_not_granted" in logged
    assert "eyJ" not in logged and "Bearer" not in logged  # no assertion, no token


async def test_the_binder_sees_only_what_the_role_may_read(lakespace) -> None:
    from app.sql_frontend.binding.models import TableName
    from app.sql_frontend.context import ExecutionContext

    emp = TableName("emp", database="public", catalog="lakespace")
    alice, bob = _studio_user(), _studio_user("bob", "reader")
    async with acting_as(SecurityContext.from_session(alice)):
        catalog = lakespace.catalog(ExecutionContext(username="alice"), lambda: "")
        table = await catalog.resolve_table(emp)
    assert table is not None and table.table_type == "BASE TABLE"
    assert [(c.name, c.data_type) for c in table.columns] == [
        ("dept", "VARCHAR"), ("name", "VARCHAR"), ("salary", "INT")
    ]
    assert table.columns[2].nullable  # masked to NULL under analyst's policy
    async with acting_as(SecurityContext.from_session(bob)):
        hidden = await lakespace.catalog(
            ExecutionContext(username="bob"), lambda: ""
        ).resolve_table(emp)
    assert hidden is None  # no grant: not listed, so not found


@pytest.mark.parametrize("gateway_ttl", [1])
async def test_an_expired_gateway_session_is_renewed_by_a_new_assertion(
    lakespace, audited, gateway_audit, monkeypatch
) -> None:
    from app.modules.viz.dataset_service import held_engine_session

    renewed: list[str] = []
    renew = LakeSpaceSession._renew

    def recording(self: LakeSpaceSession) -> None:
        renewed.append(self.principal)
        renew(self)

    monkeypatch.setattr(LakeSpaceSession, "_renew", recording)
    user = _studio_user()
    async with acting_as(SecurityContext.from_session(user)), held_engine_session(user):
        first = await _run(user, "SELECT name FROM lakespace.public.emp ORDER BY name")
        await asyncio.sleep(1.5)  # the gateway expires the held session
        second = await _run(user, "SELECT name FROM lakespace.public.emp ORDER BY name")
    assert first.rows == second.rows == [["ana"], ["bo"]]
    assert second.error is None
    assert renewed == ["alice"]  # the held session, once
    assert "eyJ" not in gateway_audit.read_text()  # no assertion in its audit


class _LateWriter(flight.ClientAuthHandler):
    """Writes its handshake message only after a pause, like a loaded client."""

    def __init__(self) -> None:
        super().__init__()
        self.token = b""

    def authenticate(self, outgoing, incoming) -> None:
        time.sleep(0.5)
        outgoing.write(b"")
        self.token = incoming.read() or b""

    def get_token(self) -> bytes:
        return b""


def test_sign_in_waits_for_a_client_that_writes_late(gateway: str) -> None:
    # The gateway once ended the handshake before the client wrote. pyarrow's
    # client then waited out its whole deadline (apache/arrow#54685): the
    # Deadline Exceeded seen at random in this suite under CI load.
    client = flight.FlightClient(f"grpc://{gateway}")
    name, value = authorization_header(sign_assertion(
        KEY, principal="alice", role="analyst", security_context_version=1, session="late",
    ))
    options = flight.FlightCallOptions(timeout=5, headers=[(name.encode(), value.encode())])
    started = time.monotonic()
    try:
        client.authenticate(_LateWriter(), options)
    finally:
        client.close()
    assert time.monotonic() - started < 3


async def _run_script(user: dict, sql: str, **extra):
    from app.modules.query.service import query_service

    async with acting_as(SecurityContext.from_session(user)):
        return await query_service.execute_statements(
            sql=sql,
            username=user["username"],
            encrypted_password=user["encrypted_password"],
            role=user["active_role"],
            session_id=user["session_id"],
            security_context_version=user["security_context_version"],
            file_id="worksheet-1",
            **extra,
        )


async def test_a_worksheet_script_runs_each_statement_on_lakespace(lakespace, audited) -> None:
    results = await _run_script(
        _studio_user(),
        "SELECT count(*) AS n FROM lakespace.public.emp;\n"
        "SELECT name, salary FROM lakespace.public.emp ORDER BY name",
    )
    assert [result.error for result in results] == [None, None]
    assert results[0].rows == [[2]]
    assert results[1].rows == [["ana", None], ["bo", None]]
    assert set(lakespace.opened) == {("alice", "analyst", 3)}


async def test_a_worksheet_session_statement_is_refused_before_anything_runs(
    lakespace, audited
) -> None:
    results = await _run_script(
        _studio_user(), "SELECT name FROM lakespace.public.emp; SET @limit = 1"
    )
    # The gateway's analysis of the whole script, in the caller's session,
    # refuses it before any statement runs (W5 R11).
    assert len(results) == 1 and results[0].error
    assert "SET @limit" in results[0].original_sql
    assert set(lakespace.opened) == {("alice", "analyst", 3)}
    assert [success for _, _, success in audited] == [False]


async def test_worksheet_state_left_from_starrocks_does_not_break_a_lakespace_run(
    lakespace, audited, monkeypatch
) -> None:
    """Redis sessions outlive a restart that switches the engine. A worksheet
    that remembers StarRocks settings runs on LakeSpace: the held session keeps
    its fixed role (no ``SET ROLE``), and the remembered settings and
    variables, which a LakeSpace script never applies, are cleared with a
    notice instead of failing the run."""
    from app.modules.query import worksheet_session
    from app.modules.query.worksheet_session import WorksheetState

    user = _studio_user()
    remembered = WorksheetState("alice", "analyst", 3)
    remembered.settings["query_timeout"] = "query_timeout = 60"
    remembered.variables["v1"] = "1"

    class Store:
        def __init__(self) -> None:
            self.states = {(user["session_id"], "worksheet-1"): worksheet_session._encode(
                remembered
            )}

        async def get_worksheet_state(self, session_id, file_id):
            return self.states.get((session_id, file_id))

        async def set_worksheet_state(self, session_id, file_id, value):
            self.states[(session_id, file_id)] = value
            return True

        async def clear_worksheet_state(self, session_id, file_id):
            self.states.pop((session_id, file_id), None)

    store = Store()
    monkeypatch.setattr(worksheet_session, "_store", lambda: store)

    results = await _run_script(user, "SELECT name FROM lakespace.public.emp ORDER BY name")
    assert [result.error for result in results] == [None]
    assert results[0].rows == [["ana"], ["bo"]]
    notices = " ".join(results[0].warnings)
    assert "query_timeout" in notices and "@v1" in notices
    assert store.states == {}  # nothing LakeSpace refused is kept for the next run


async def test_the_explorer_lists_what_the_role_may_read_from_the_gateway(lakespace) -> None:
    from app.modules.explorer.service import explorer_service

    alice = _studio_user()
    catalogs = (await explorer_service.get_catalogs(alice)).catalogs
    assert [(c.name, c.databases) for c in catalogs] == [("lakespace", ["public"])]
    objects = await explorer_service.get_database_objects("public", catalog="lakespace", user=alice)
    assert objects is not None and [t.name for t in objects.tables] == ["emp"]
    detail = await explorer_service.get_table_detail(
        "public", "emp", user=alice, catalog="lakespace"
    )
    assert detail is not None
    assert [(c.name, c.data_type) for c in detail.columns] == [
        ("dept", "VARCHAR"), ("name", "VARCHAR"), ("salary", "INT")
    ]

    bob = _studio_user("bob", "reader")  # no grant: nothing to list
    assert (await explorer_service.get_catalogs(bob)).catalogs == []
    assert await explorer_service.get_table_detail("public", "emp", user=bob,
                                                   catalog="lakespace") is None


async def test_the_explorer_describes_a_lakespace_schema_in_the_callers_session(lakespace) -> None:
    """B2: a gateway database is a LakeSpace catalog. Its schema's objects are
    the caller's listing and ``SHOW`` statements, all in their own session;
    nothing is read on a service connection."""
    from fastapi import HTTPException

    from app.modules.explorer import router

    alice = _studio_user()
    # Without ?catalog= the one catalog holding "public" answers.
    objects = await router.list_database_objects("public", alice)
    assert [t.name for t in objects.tables] == ["emp"]
    assert objects.views == objects.materialized_views == []
    # This gateway keeps no function, stage, task or pipe: each SHOW lists
    # nothing or is refused, and the tree still shows the table.
    assert (objects.functions, objects.pipes, objects.stages, objects.tasks) == ([], [], [], [])
    assert "routine_loads" not in objects.summary
    detail = await router.get_table_detail("public", "emp", alice, catalog="lakespace")
    assert (detail.catalog, [c.name for c in detail.columns]) == (
        "lakespace", ["dept", "name", "salary"]
    )
    assert not hasattr(detail, "partitions")
    # The gateway serves no snapshot log: the history says so.
    history = await router.get_table_history("public", "emp", alice, catalog="lakespace")
    assert history.available is False
    for call in (
        router.get_view_detail("public", "emp", alice, catalog="lakespace"),
        router.get_function_detail("public", "net_price", alice, catalog="lakespace"),
        router.get_pipe_detail("public", "emp_pipe", alice, catalog="lakespace"),
    ):
        with pytest.raises(HTTPException) as missing:
            await call
        assert missing.value.status_code == 404
    assert set(lakespace.opened) == {("alice", "analyst", 3)}

    bob = _studio_user("bob", "reader")  # no grant: the schema is not found
    with pytest.raises(HTTPException) as hidden:
        await router.list_database_objects("public", bob, catalog="lakespace")
    assert hidden.value.status_code == 404
    assert ("bob", "reader", 3) in lakespace.opened
    assert not any(principal not in ("alice", "bob") for principal, _, _ in lakespace.opened)


async def test_the_workspace_picker_lists_the_callers_databases_and_schemas(lakespace) -> None:
    """Smoke (a): the Workspace database and schema pickers are the gateway's
    ``SHOW DATABASES`` and ``SHOW SCHEMAS`` in the caller's own session."""
    from app.modules.query.service import query_service

    alice = _studio_user()
    async with acting_as(SecurityContext.from_session(alice)):
        databases = await query_service._list_user_databases("alice", "", "analyst")
        schemas = await query_service.list_schemas(
            "lakespace", username="alice", password="", role="analyst"
        )
    assert "lakespace" in databases and "information_schema" not in databases
    assert "public" in schemas and "information_schema" not in schemas

    bob = _studio_user("bob", "reader")  # no grant: no database to pick
    async with acting_as(SecurityContext.from_session(bob)):
        assert "lakespace" not in await query_service._list_user_databases("bob", "", "reader")
        assert await query_service.list_schemas(
            "lakespace", username="bob", password="", role="reader"
        ) == []
    assert {principal for principal, _, _ in lakespace.opened} == {"alice", "bob"}


async def test_a_request_session_is_the_callers_own_gateway_session(lakespace) -> None:
    from app.core.deps import get_starrocks_user_connection, get_user_connection
    from app.core.exceptions import LakeSpaceException

    alice = {**_studio_user(), "encrypted_password": ""}  # nothing to decrypt
    async for session in get_user_connection(alice):
        async with session.cursor() as cursor:
            await cursor.execute("SELECT name, salary FROM lakespace.public.emp ORDER BY name")
            assert await cursor.fetchall() == [("ana", None), ("bo", None)]
    bob = _studio_user("bob", "reader")
    with pytest.raises(StarRocksError) as refused:
        async for session in get_user_connection(bob):
            async with session.cursor() as cursor:
                await cursor.execute("SELECT name FROM lakespace.public.emp")
    assert "LAKESPACE_PERMISSION_DENIED" in str(refused.value)
    assert lakespace.opened == [("alice", "analyst", 3), ("bob", "reader", 3)]
    # Routes whose SQL is StarRocks syntax refuse before a session opens.
    with pytest.raises(LakeSpaceException) as unsupported:
        await get_starrocks_user_connection(alice)
    assert unsupported.value.status_code == 501


async def test_the_worksheet_database_list_comes_from_the_callers_gateway_session(
    lakespace,
) -> None:
    from app.core.exceptions import InsufficientRoleError, LakeSpaceException
    from app.modules.objects.repository import object_repo
    from app.modules.objects.service import object_service

    alice = _studio_user()
    assert await object_service.browse_tree(
        username="alice", encrypted_password="", user=alice
    ) == [{"name": "lakespace", "table_count": 1, "view_count": 0, "mv_count": 0,
           "total_objects": 1}]
    bob = _studio_user("bob", "reader")  # no grant: no database to pick
    assert await object_service.browse_tree(
        username="bob", encrypted_password="", user=bob
    ) == []
    assert lakespace.opened == [("alice", "analyst", 3), ("bob", "reader", 3)]
    with pytest.raises(InsufficientRoleError):
        await object_service.browse_tree(
            username="alice", encrypted_password="", role="reader", user=alice
        )
    # StarRocks metadata statements are refused before any session opens.
    with pytest.raises(LakeSpaceException) as refused:
        await object_repo.get_table_detail(
            "public", "emp", username="alice", encrypted_password=""
        )
    assert refused.value.status_code == 501
    assert len(lakespace.opened) == 2


async def test_monitoring_reads_the_gateway_as_the_caller(lakespace, audited) -> None:
    from app.modules.monitoring.service import monitoring_service

    alice = SecurityContext.from_session(_studio_user())
    ada = SecurityContext.from_session(_studio_user("ada", "ACCOUNTADMIN"))
    first = await _run(_studio_user(), "SELECT count(*) AS n FROM lakespace.public.emp")
    assert first.error is None, first.error

    # Running statements come from SHOW QUERIES on the caller's own session.
    # This gateway keeps no query records, so it answers that itself.
    with pytest.raises(StarRocksError, match="keeps no query records"):
        await monitoring_service.get_active_queries(actor=alice)
    assert lakespace.opened[-1] == ("alice", "analyst", 3)
    # A malformed query ID is refused before any session opens.
    opened = len(lakespace.opened)
    assert await monitoring_service.kill_query("1; DROP", actor=alice) is False
    assert len(lakespace.opened) == opened

    # Only ACCOUNTADMIN reads the gateway's metrics; anyone else gets nothing.
    assert await monitoring_service.get_fe_metrics_summary(actor=alice) == {}
    summary = await monitoring_service.get_fe_metrics_summary(actor=ada)
    assert summary["query_total"] >= 1 and summary["query_success"] >= 1
    assert summary["connection_total"] >= 1
    assert ("ada", "ACCOUNTADMIN", 3) in lakespace.opened


async def test_alerts_on_lakespace_are_the_gateways_own_rules(lakespace, audited) -> None:
    from app.modules.monitoring.service import monitoring_service

    alice = SecurityContext.from_session(_studio_user())
    ada = SecurityContext.from_session(_studio_user("ada", "ACCOUNTADMIN"))
    done = await _run(_studio_user(), "SELECT count(*) AS n FROM lakespace.public.emp")
    assert done.error is None, done.error

    report = await monitoring_service.get_alerts(actor=ada)
    by_id = {alert["id"]: alert for alert in report["alerts"]}
    assert list(by_id) == [
        "lakespace_gateway_unreachable",
        "lakespace_query_error_rate_high",
        "lakespace_query_latency_high",
    ]
    assert by_id["lakespace_gateway_unreachable"]["status"] == "ok"
    # ada reads the metrics: the error rate is known (the select succeeded).
    assert by_id["lakespace_query_error_rate_high"]["status"] in {"ok", "firing"}
    assert by_id["lakespace_query_error_rate_high"]["value"] is not None
    # alice may not read metrics: those rules are unknown, never ok.
    statuses = {a["id"]: a["status"] for a in
                (await monitoring_service.get_alerts(actor=alice))["alerts"]}
    assert statuses["lakespace_query_error_rate_high"] == "unknown"
    assert statuses["lakespace_gateway_unreachable"] == "ok"


async def test_create_model_is_decided_by_the_gateway_for_the_callers_role(
    lakespace, gateway_audit
) -> None:
    from app.modules.ml_engine.service import ml_engine_service
    from app.sql_frontend.engine.lakespace import ModelCreationRefused

    async def authorize(user: dict, schema: str | None) -> None:
        await ml_engine_service._authorize_create_model(
            username=user["username"],
            role=user["active_role"],
            session_id=user["session_id"],
            security_context_version=user["security_context_version"],
            database="lakespace",
            schema=schema,
        )

    await authorize(_studio_user("alice", "analyst"), "public")
    await authorize(_studio_user("alice", "analyst"), None)  # the session's current schema
    with pytest.raises(ModelCreationRefused) as refused:
        await authorize(_studio_user("bob", "reader"), "public")
    assert "LAKESPACE_PERMISSION_DENIED" in refused.value.message
    assert refused.value.status_code == 403
    # Each answer is the caller's own session, never a service principal's.
    assert lakespace.opened == [
        ("alice", "analyst", 3),
        ("alice", "analyst", 3),
        ("bob", "reader", 3),
    ]
    records = [
        json.loads(line.removeprefix("lakespace-gateway audit: "))
        for line in gateway_audit.read_text().splitlines()
        if line.startswith("lakespace-gateway audit: ")
    ]
    decisions = [r for r in records if r.get("event") == "authorize_create_model"]
    assert [(d.get("principal"), d.get("role"), d.get("outcome")) for d in decisions] == [
        ("alice", "analyst", "ok"), ("alice", "analyst", "ok"), ("bob", "reader", "denied"),
    ]


async def test_a_refused_role_trains_nothing(lakespace, monkeypatch) -> None:
    from unittest.mock import AsyncMock

    from app.modules.ml_engine.service import ml_engine_service
    from app.sql_frontend.engine.lakespace import ModelCreationRefused

    columns = AsyncMock()
    local = AsyncMock()
    monkeypatch.setattr(ml_engine_service, "_check_named_columns", columns)
    monkeypatch.setattr(ml_engine_service, "train_model_locally", local)
    with pytest.raises(ModelCreationRefused):
        await ml_engine_service.train_model(
            model_name="pay", model_type="regression", algorithm="linear",
            training_sql="SELECT dept, salary FROM lakespace.public.emp",
            target_column="salary", feature_columns=["dept"], hyperparameters=None,
            test_size=0.2, database_name="lakespace", schema_name="public", created_by="bob",
            username="bob", password="", role="reader",
            security_context_version=3, session_id="sid-bob",
        )
    columns.assert_not_awaited()
    local.assert_not_awaited()


def _ml_caller(name: str, role: str, **scope):
    from app.modules.ml_engine.spec import MLSecurityContext

    return MLSecurityContext(
        username=name, password="", role=role, security_context_version=3,
        session_id=f"sid-{name}", **scope,
    )


async def _ml_rows(sql: str, security) -> pa.Table:
    from app.modules.ml_engine.data.mysql_fallback import PreferredDataSource

    batches = [batch async for batch in PreferredDataSource().stream(sql, security)]
    return pa.Table.from_batches(batches) if batches else pa.table({})


async def test_ml_reads_the_callers_rows_on_the_gateway(lakespace) -> None:
    from app.modules.ml_engine.data.mysql_fallback import PreferredDataSource

    alice = _ml_caller("alice", "analyst")
    sql = "SELECT name, salary FROM lakespace.public.emp ORDER BY name"
    assert await PreferredDataSource().columns(sql, alice) == ["name", "salary"]
    rows = await _ml_rows(sql, alice)
    # Training sees what the role may read: eng rows only, salary masked.
    assert rows.column("name").to_pylist() == ["ana", "bo"]
    assert rows.column("salary").to_pylist() == [None, None]
    # The selected database and schema complete an unqualified name.
    scoped = _ml_caller("alice", "analyst", database="lakespace", schema="public")
    assert (await _ml_rows("SELECT count(*) AS n FROM emp", scoped)).column(
        "n"
    ).to_pylist() == [2]
    assert set(lakespace.opened) == {("alice", "analyst", 3)}


async def test_an_ml_read_without_a_grant_is_refused_on_the_gateway(lakespace) -> None:
    with pytest.raises(StarRocksError) as refused:
        await _ml_rows("SELECT name FROM lakespace.public.emp", _ml_caller("bob", "reader"))
    assert "LAKESPACE_PERMISSION_DENIED" in str(refused.value)
    # A role the principal lacks is refused at sign-in, before any statement.
    with pytest.raises(StarRocksError, match="refused the caller's identity"):
        await _ml_rows("SELECT name FROM lakespace.public.emp", _ml_caller("alice", "reader"))
    assert lakespace.opened == [("bob", "reader", 3), ("alice", "reader", 3)]


async def test_the_stream_writer_signs_in_as_itself_under_its_role(
    lakespace, gateway_audit
) -> None:
    async with lakespace.connect_as_service_principal(
        "lakespace_stream_writer", "never-sent", purpose="stream_writer", role="reader"
    ) as session:
        assert (session.principal, session._role) == ("lakespace_stream_writer", "reader")
        assert (await session.execute("SELECT 1 AS one", role="reader")).row_count == 1
    logged = gateway_audit.read_text()
    assert "lakespace_stream_writer" in logged
    assert "never-sent" not in logged and "eyJ" not in logged


async def test_the_task_worker_without_impersonate_never_acts_as_the_owner(
    lakespace, gateway_audit
) -> None:
    from app.sql_frontend.engine.port import ActingAs

    with pytest.raises(StarRocksError, match="refused the caller's identity"):
        async with lakespace.connect_as_service_principal(
            "task_worker", "", purpose="task_worker_impersonation", role="reader",
            acting_as=ActingAs("alice", "analyst", "task:7"),
        ):
            pass
    logged = gateway_audit.read_text()
    assert "impersonation_not_granted" in logged and "task:7" in logged
    assert "eyJ" not in logged and "Bearer" not in logged


async def test_a_feature_view_build_reaches_the_owner_check_and_is_audited(
    lakespace, gateway_audit
) -> None:
    from app.sql_frontend.engine.port import ActingAs

    # The gateway accepts the scheduled build's work reference and checks
    # IMPERSONATE on the owner, which no role holds here; it names the view.
    view = "0f8e7d6c-5b4a-3928-1706-f5e4d3c2b1a0"
    with pytest.raises(StarRocksError, match="refused the caller's identity"):
        async with lakespace.connect_as_service_principal(
            "task_worker", "", purpose="task_worker_impersonation", role="reader",
            acting_as=ActingAs("alice", "analyst", f"feature_view:{view}"),
        ):
            pass
    prefix = "lakespace-gateway audit: "
    refusals = [json.loads(line.removeprefix(prefix))
                for line in gateway_audit.read_text().splitlines()
                if line.startswith(prefix) and '"feature_view"' in line]
    assert [(r["reason"], r["feature_view"], r["owner"]) for r in refusals] == [
        ("impersonation_not_granted", view, "alice")
    ]
    assert "eyJ" not in gateway_audit.read_text()


async def test_owner_work_without_a_recorded_role_and_reference_is_refused_on_lakespace(
    lakespace,
) -> None:
    from app.sql_frontend.engine.port import ActingAs, ServicePrincipalRefused

    # Autopilot, automations and delegation record neither yet (W5 R7).
    with pytest.raises(ServicePrincipalRefused, match="recorded role"):
        async with lakespace.connect_as_service_principal(
            "task_worker", "", purpose="task_worker_impersonation", role="reader",
            acting_as=ActingAs("alice"),
        ):
            pass


async def _validate(user: dict, sql: str):
    from types import SimpleNamespace

    from app.modules.assistant.tools import ToolInvocation
    from app.modules.assistant.tools.validate_sql import validate_sql_tool

    return await validate_sql_tool.run(
        ToolInvocation("v1", "validate_sql", {"sql": sql}),
        SimpleNamespace(user=user, database=None, schema_name=None),
    )


async def test_the_assistant_checks_sql_with_the_gateways_own_analysis(lakespace) -> None:
    # W5 R11: the gateway parses and binds as the caller; the app parses nothing.
    checked = await _validate(_studio_user(), "SELECT name, salary FROM lakespace.public.emp")
    assert checked.ok and checked.data["valid"] and checked.data["objects_verified"]
    assert checked.data["statements"][0]["dialect"] == "LakeSpace query"
    assert lakespace.opened == [("alice", "analyst", 3)]

    missing = await _validate(_studio_user(), "SELECT nope FROM lakespace.public.emp")
    assert not missing.data["valid"] and missing.data["statements"][0]["errors"]

    # bob's role may not read the table: the same wording as a missing one.
    refused = await _validate(
        _studio_user("bob", "reader"), "SELECT name FROM lakespace.public.emp"
    )
    unknown = await _validate(
        _studio_user("bob", "reader"), "SELECT name FROM lakespace.public.ghost"
    )
    assert not refused.data["valid"]
    assert refused.data["statements"][0]["errors"] == unknown.data["statements"][0]["errors"]

    script = await _validate(
        _studio_user(), "SELECT name FROM lakespace.public.emp; DELETE FROM lakespace.public.emp"
    )
    assert [s["dialect"] for s in script.data["statements"]] == [
        "LakeSpace query", "LakeSpace delete"]
    assert not script.data["objects_verified"]


async def _bound_functions(sql: str) -> tuple[str, ...] | None:
    """The canonical function names the gateway reports for alice's ``sql``."""
    identity = SecurityContext.from_session(_studio_user())
    async with current_engine().connect_as_caller(
        identity.principal, "", identity=identity
    ) as session:
        analysis = await session.analyze(sql, bind=True, references=True)
    (statement,) = analysis.statements
    assert statement.error is None, statement.error
    return statement.functions


async def test_table_query_checks_functions_by_the_gateways_canonical_names(
    lakespace, events, audited
) -> None:
    # W5 R11: an agent's table_query compares the functions the gateway reports
    # with the approved read-only built-ins, by the engine's own names.
    from types import SimpleNamespace

    from app.modules.agents.tools.table_query import TableQueryTool
    from app.modules.assistant.tools import ToolInvocation

    tool = TableQueryTool({"tables": [
        {"table": "lakespace.events", "columns": ["name", "amount", "ts"]}]})
    alice = {**_studio_user(), "encrypted_password": ""}

    async def ask(sql: str):
        return await tool.run(ToolInvocation("t1", "table_query", {"sql": sql}),
                              SimpleNamespace(user=alice))

    window = ("SELECT name, row_number() OVER (ORDER BY ts) AS n, "
              "lag(amount) OVER (ORDER BY ts) AS prev, "
              "sum(amount) OVER (PARTITION BY name) AS total "
              "FROM lakespace.public.events ORDER BY ts")
    dates = ("SELECT date_trunc(day, ts) AS d, date_part(year, ts) AS y, "
             "date_add(day, 1, ts) AS next_day, to_varchar(ts, '%Y-%m') AS m "
             "FROM lakespace.public.events ORDER BY ts")
    strings = ("SELECT upper(name) AS u, length(name) AS l, substring(name, 1, 2) AS s, "
               "trim(name) AS t, concat(name, '!') AS c, replace(name, 'a', 'o') AS r "
               "FROM lakespace.public.events ORDER BY ts")
    refused = "SELECT reverse(name) AS r FROM lakespace.public.events"

    # The names CI proves the mapping with.
    assert await _bound_functions(window) == ("lag", "row_number", "sum")
    reported_dates = await _bound_functions(dates)
    assert reported_dates is not None
    assert {"date_trunc", "date_part", "lakespace$date_add", "to_char"} <= set(reported_dates)
    # Any engine addition is only a session-zone helper.
    assert set(reported_dates) - {"date_trunc", "date_part", "lakespace$date_add",
                                  "to_char"} <= {"lakespace$to_local", "lakespace$from_local"}
    assert await _bound_functions(strings) == (
        "btrim", "character_length", "concat", "replace", "substr", "upper")
    assert await _bound_functions(refused) == ("reverse",)

    ran = await ask(window)
    assert ran.ok, ran.error
    assert ran.table["rows"] == [["ana", 1, None, 30], ["ana", 2, 10, 30], ["bo", 3, 20, 30]]
    ran = await ask(dates)
    assert ran.ok, ran.error
    assert [row[1] for row in ran.table["rows"]] == [2024, 2024, 2024]
    assert [row[3] for row in ran.table["rows"]] == ["2024-07", "2024-07", "2024-07"]
    ran = await ask(strings)
    assert ran.ok, ran.error
    assert ran.table["rows"][0] == ["ANA", 3, "an", "ana", "ana!", "ono"]

    denied = await ask(refused)
    assert not denied.ok
    assert denied.error == "Query function is not an approved read-only built-in: reverse"
    # The runs and the refusal are audited under alice.
    assert {(a.principal, ok) for a, _e, ok in audited} >= {("alice", True), ("alice", False)}


async def test_task_runs_and_tasks_are_read_in_the_callers_gateway_session(lakespace) -> None:
    from app.modules.access_control.security_context import SecurityContext
    from app.modules.monitoring.service import monitoring_service

    alice = SecurityContext.from_session(_studio_user())
    # No task store in this gateway: the statements parse and run as alice,
    # and list nothing.
    assert await monitoring_service.get_task_runs(actor=alice, limit=50, offset=0) == {
        "items": [], "total": 0
    }
    assert await monitoring_service.get_task_runs(
        actor=alice, limit=50, offset=0, task_name="lakespace.public.nightly"
    ) == {"items": [], "total": 0}
    assert await monitoring_service.get_tasks(actor=alice) == []
    assert lakespace.opened == [("alice", "analyst", 3)] * 3


async def test_loads_are_read_in_the_callers_gateway_session(lakespace) -> None:
    from app.modules.access_control.security_context import SecurityContext
    from app.modules.monitoring.service import monitoring_service

    alice = SecurityContext.from_session(_studio_user())
    # No object store in this gateway: SHOW LOADS parses and runs as alice
    # in both scopes, and lists nothing.
    assert await monitoring_service.get_data_loads(actor=alice, limit=50, offset=0) == {
        "items": [], "total": 0
    }
    assert await monitoring_service.get_data_loads(
        actor=alice, limit=50, offset=0, db_name="lakespace"
    ) == {"items": [], "total": 0}
    assert await monitoring_service.get_load_stats(actor=alice) == {
        "total": 0, "finished": 0, "cancelled": 0, "loading": 0, "other": 0
    }
    # A database name that is not a plain name opens no session.
    assert await monitoring_service.get_data_loads(
        actor=alice, limit=50, offset=0, db_name='lakespace" OR 1=1'
    ) == {"items": [], "total": 0}
    assert lakespace.opened == [("alice", "analyst", 3)] * 3


async def test_user_functions_are_asked_of_the_gateway_as_the_caller(lakespace) -> None:
    from app.modules.access_control.security_context import SecurityContext
    from app.modules.functions import gateway as functions
    from app.modules.functions.schemas import UDFCreate

    alice = SecurityContext.from_session(_studio_user())
    # This gateway keeps no function store: it refuses the listing itself,
    # after alice signed in, and the app reports the refusal.
    with pytest.raises(functions.GatewayFunctionError, match="not served yet"):
        await functions.list_functions(alice, None)
    body = UDFCreate(
        name="net_price", database="lakespace", args=[{"name": "price", "type": "INT"}],
        return_type="INT", body="price * 2",
    )
    # The gateway decides who may create one: alice's role holds no CREATE
    # FUNCTION on the schema.
    with pytest.raises(functions.GatewayFunctionError, match="does not hold CREATE FUNCTION"):
        await functions.create_function(body, alice)
    # A Java function has no LakeSpace form: refused before any session.
    with pytest.raises(functions.GatewayFunctionError, match="SQL functions only"):
        await functions.create_function(body.model_copy(update={"function_type": "java"}), alice)
    assert lakespace.opened == [("alice", "analyst", 3)] * 2


async def test_the_worksheet_object_tree_comes_from_the_callers_gateway_session(lakespace) -> None:
    from app.modules.objects.service import object_service

    def ask(user: dict) -> dict:
        return {"username": user["username"], "encrypted_password": "", "user": user}

    alice, bob = _studio_user(), _studio_user("bob", "reader")
    assert await object_service.list_schemas("lakespace", **ask(alice)) == [{"name": "public"}]
    tree = await object_service.get_schema_tree("lakespace", "public", **ask(alice))
    assert tree["tables"] == [{"name": "emp", "database": "lakespace", "type": "TABLE"}]
    assert (tree["views"], tree["stages"], tree["tasks"]) == ([], [], [])
    columns = await object_service.get_columns("lakespace", "emp", schema="public", **ask(alice))
    # The columns a SELECT * returns under alice's policy; salary is masked.
    assert [(c["name"], c["type"]) for c in columns] == [
        ("dept", "VARCHAR"), ("name", "VARCHAR"), ("salary", "INT")
    ]
    # bob's role reads nothing: no schema, no table, no columns.
    assert await object_service.list_schemas("lakespace", **ask(bob)) == []
    assert await object_service.get_columns("lakespace", "emp", schema="public", **ask(bob)) == []
    assert lakespace.opened == [("alice", "analyst", 3)] * 3 + [("bob", "reader", 3)] * 2


async def _ask_studio(user: dict, sql: str):
    from types import SimpleNamespace

    from app.modules.assistant.tools import ToolInvocation
    from app.modules.assistant.tools.query_execute import QueryExecuteTool

    tool = QueryExecuteTool()
    context = SimpleNamespace(user=user, database=None, schema_name=None, agent_id=None)
    invocation = ToolInvocation("q1", "query_execute", {"sql": sql})
    return await tool.classify(invocation, context), await tool.run(invocation, context)


async def test_studios_query_tool_runs_as_the_caller_on_the_gateway(lakespace, audited) -> None:
    # The session holds no engine password on LakeSpace.
    alice = {**_studio_user(), "encrypted_password": ""}
    classification, read = await _ask_studio(
        alice, "SELECT name, salary FROM lakespace.public.emp ORDER BY name"
    )
    assert classification == "read_only" and read.ok, read.error
    assert read.table["columns"] == ["name", "salary"]
    assert read.table["rows"] == [["ana", None], ["bo", None]]  # eng rows only, salary masked

    # The discovery the tool's description tells the model to write runs there.
    for sql in ("SHOW VIEWS IN SCHEMA lakespace.public", "DESCRIBE TABLE lakespace.public.emp"):
        classification, shown = await _ask_studio(alice, sql)
        assert classification == "read_only" and shown.ok, (sql, shown.error)
    _, described = await _ask_studio(alice, "DESCRIBE TABLE lakespace.public.emp")
    assert [row[0] for row in described.table["rows"]] == ["dept", "name", "salary"]

    # The gateway's analysis refuses a write before anything runs.
    classification, deleted = await _ask_studio(alice, "DELETE FROM lakespace.public.emp")
    assert classification != "read_only" and not deleted.ok
    _, still = await _ask_studio(alice, "SELECT count(*) AS n FROM lakespace.public.emp")
    assert still.table["rows"] == [[2]]

    # bob's role reads nothing of the table: refused, with no other identity tried.
    bob = {**_studio_user("bob", "reader"), "encrypted_password": ""}
    _, refused = await _ask_studio(bob, "SELECT name FROM lakespace.public.emp")
    assert not refused.ok
    assert {who for who in lakespace.opened} == {("alice", "analyst", 3), ("bob", "reader", 3)}
    outcomes = [(actor.principal, success) for actor, _event, success in audited]
    assert ("alice", True) in outcomes and ("bob", False) in outcomes


async def test_ai_functions_are_answered_by_the_app_under_the_caller(
    lakespace, ai_app, audited
) -> None:
    """W5 R9: an AI function on the gateway binary is one request per batch
    to the app's internal API, with the caller and the statement's query ID,
    over rows the caller's role may read; the app audits the batch under the
    caller and the gateway counts the rows in ``function_calls``."""
    result = await _run(
        _studio_user(),
        "SELECT name, AI_CLASSIFY(name, 'eng,ops') AS topic "
        "FROM lakespace.public.emp ORDER BY name",
    )
    assert result.error is None, result.error
    # alice's row filter keeps eng's two rows; ops' row never reaches the app.
    assert [list(row) for row in result.rows] == [["ana", "eng"], ["bo", "eng"]]
    assert len(ai_app["prompts"]) == 2
    assert all("eng,ops" in prompt for prompt in ai_app["prompts"])
    assert not any(prompt.endswith("cy") for prompt in ai_app["prompts"])
    [event] = ai_app["audits"]
    assert (event["event_type"], event["object_name"], event["status"]) == (
        "AI_FUNCTION", "AI_CLASSIFY", "SUCCESS")
    assert (event["user_name"], event["active_role"].lower()) == ("alice", "analyst")
    assert event["rows_affected"] == 2
    assert event["engine_query_ids"] == list(result.engine_query_ids)
    assert lakespace.opened == [("alice", "analyst", 3)]


async def test_an_ai_function_turned_off_is_refused_with_the_reason(
    lakespace, ai_app, audited
) -> None:
    from app.modules.llm_functions import engine_api

    ai_app["refusal"] = engine_api.PROVIDER_OFF
    # The gateway repeats the app's own reason; the SQL caller sees why.
    with pytest.raises(StarRocksError, match="provider is turned off"):
        await _run(_studio_user(), "SELECT AI_SENTIMENT(name) AS s FROM lakespace.public.emp")
    assert ai_app["prompts"] == []
    [event] = ai_app["audits"]
    assert (event["status"], event["user_name"]) == ("DENIED", "alice")


async def test_pipes_are_the_gateways_and_read_in_the_callers_session(lakespace) -> None:
    """W5 R8: the Pipes API is a control surface over the gateway's pipes,
    each request in the caller's own gateway session under the active role."""
    from app.modules.pipes import router

    user = _studio_user()
    listed = await router.list_pipes(user, database="lakespace", schema="public")
    assert (listed.count, listed.pipes) == (0, [])
    assert await router.list_pipes(user, database=None, schema=None) is not None
    assert lakespace.opened == [("alice", "analyst", 3)] * 2


async def test_a_pipe_create_is_decided_by_the_gateway_as_the_caller(lakespace) -> None:
    """A pipe created through the API reaches the gateway as ``CREATE PIPE ...
    AS COPY INTO``, without the StarRocks properties' defaults, and the
    gateway's own answer comes back. This gateway has no stage, so it refuses."""
    from app.modules.pipes import router
    from app.modules.pipes.gateway import GatewayPipeError
    from app.modules.pipes.schemas import PipeCreate

    body = PipeCreate(
        name="emp_pipe",
        database="lakespace",
        sql="COPY INTO lakespace.public.emp FROM @lakespace.public.landing",
    )
    with pytest.raises(GatewayPipeError) as refused:
        await router.create_pipe(body, _studio_user())
    assert "StarRocks pipe properties" not in str(refused.value)
    assert lakespace.opened == [("alice", "analyst", 3)]
    # A StarRocks property is refused by the app before any session opens.
    with pytest.raises(GatewayPipeError, match="StarRocks pipe properties"):
        await router.create_pipe(body.model_copy(update={"poll_interval": 30}), _studio_user())
    assert lakespace.opened == [("alice", "analyst", 3)]


async def test_the_stage_manager_asks_the_gateway_as_the_caller(lakespace) -> None:
    """W5 R8: the Stages API lists stages with ``SHOW STAGES`` and a stage's
    files with ``LIST`` in the caller's own gateway session, and the gateway's
    own answer comes back. This gateway has no stage catalog, so it answers
    that stages are not served here, to an upload as well."""
    from io import BytesIO

    from fastapi import HTTPException, UploadFile

    from app.modules.stages import router
    from app.modules.stages.gateway import GatewayStageError

    user = _studio_user()
    with pytest.raises(GatewayStageError, match="STAGE on this gateway is not served yet"):
        await router.list_stages(user)
    with pytest.raises(GatewayStageError, match="STAGE on this gateway is not served yet"):
        await router.list_files("stage-id", prefix="", user=user)
    assert lakespace.opened == [("alice", "analyst", 3)] * 2
    with pytest.raises(HTTPException) as upload:
        await router.upload_file(
            "stage-id", file=UploadFile(BytesIO(b"id\n1\n"), filename="a.csv"), user=user,
            path="", overwrite=False,
        )
    assert "STAGE on this gateway is not served yet" in upload.value.detail
    assert lakespace.opened == [("alice", "analyst", 3)] * 3


async def test_from_a_stage_asks_the_gateway_what_it_serves_as_the_caller(lakespace) -> None:
    """LakeStudio "From a stage" (frames F4, M3): the app asks the gateway's
    ``Capabilities`` action in the caller's own session whether ``GET
    @stage/path`` is served. This gateway has no stage storage, so it is not:
    the Attach row says so and a read is refused before any statement runs."""
    from fastapi import HTTPException

    from app.modules.stages import router
    from app.modules.stages.attachments import UNAVAILABLE

    user = _studio_user()
    assert await router.attach_availability(user) == {
        "available": False, "max_bytes": None, "reason": UNAVAILABLE,
    }
    assert lakespace.opened == [("alice", "analyst", 3)]
    with pytest.raises(HTTPException) as read:
        await router.read_attachment("stage-id", "terms/q4.pdf", user)
    assert (read.value.status_code, read.value.detail) == (501, UNAVAILABLE)
    # The read asked only for the capability: no SHOW STAGES, LIST or GET.
    assert lakespace.opened == [("alice", "analyst", 3)] * 2


async def test_an_app_scheduler_sql_node_runs_on_the_gateway_as_the_starter(
    lakespace, audited, monkeypatch
) -> None:
    """W5 R7: a SQL node of the app scheduler's graph (a task after a Python
    task) runs on the gateway, not as ``SUBMIT TASK``. A manual run signs the
    starter in by identity under the task's role; the gateway applies their
    row filter and mask. A task role other than the session's fails the node."""
    from app.modules.task_orchestration import execution
    from app.modules.task_orchestration.execution import (
        DelegateExecutor,
        NodeExecutionError,
        TaskSpec,
    )
    from app.modules.task_orchestration.script_task import run_sql_script

    user = _studio_user()

    async def stored(session_id):
        return user if session_id == user["session_id"] else None

    monkeypatch.setattr(execution.session_store, "get", stored)
    monkeypatch.setattr("app.core.redis.session_store.get", stored)
    executor = DelegateExecutor(
        None, impersonation_user="task_worker", impersonation_password="unused"
    )
    task = {"id": "7", "name": "score", "handler": "sql",
            "definition": "SELECT name, salary FROM emp"}
    spec = TaskSpec(
        "score", "", "lakespace", "analyst", execution_session_id=user["session_id"],
        schema="public", work="task:7",
    )
    summary = await run_sql_script(task, spec, "alice", executor)
    assert summary.startswith("1 statement ran")
    assert set(lakespace.opened) == {("alice", "analyst", 3)}
    actor, event, success = audited[-1]
    assert (actor.principal, actor.active_role, actor.security_context_version, success) == (
        "alice", "analyst", 3, True
    )
    assert (event.status, event.sql_text) == ("SUCCESS", "SELECT name, salary FROM emp")

    with pytest.raises(NodeExecutionError, match="not this run's active role"):
        await run_sql_script(
            task, TaskSpec("score", "", "lakespace", "reader",
                           execution_session_id=user["session_id"], schema="public",
                           work="task:7"),
            "alice", executor,
        )


async def test_routine_load_is_refused_as_retired_on_lakespace(lakespace, audited) -> None:
    """W5 R8: routine load is retired. The gateway refuses the statement at
    parsing, and the worksheet names the retirement and what to use."""
    from app.modules.query.native import ROUTINE_LOAD_RETIRED as RETIRED

    results = await _run_script(
        _studio_user(),
        'CREATE ROUTINE LOAD lakespace.emp_job ON emp PROPERTIES ("format" = "json") '
        'FROM KAFKA ("kafka_connection" = "events", "kafka_topic" = "emp")',
    )
    assert len(results) == 1 and results[0].error == RETIRED
    assert set(lakespace.opened) == {("alice", "analyst", 3)}
