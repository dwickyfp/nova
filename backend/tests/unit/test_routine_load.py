"""Routine Load through LakeSpace Kafka connections: planning, refusals, the service's
owner and connection checks, secret handling, and the reconciler's pause.

The PostgreSQL store, the gateway and the engine are faked here; the PG rules are in
``tests/integration/test_metadata_routine_loads.py`` and the live run is in
``docs/reports/starrocks-compat/w8-routine-load-live.json``.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta

import pytest

from app.core.exceptions import StarRocksError
from app.modules.access_control.security_context import SecurityContext
from app.modules.routine_load import reconciler, service
from app.modules.routine_load.service import (
    CreateRequest,
    EngineReply,
    RoutineLoadError,
    routine_load_service,
)
from tests.unit.single_engine import starrocks_path

SASL_SECRET = "k@fka-S3cret"
CREATE = (
    'CREATE ROUTINE LOAD shop.orders_job ON orders COLUMNS TERMINATED BY ",", '
    'COLUMNS (id, customer, amount) PROPERTIES ("format" = "csv", "max_batch_interval" = "5") '
    'FROM KAFKA ("kafka_connection" = "events", "kafka_topic" = "orders", '
    '"property.kafka_default_offsets" = "OFFSET_BEGINNING")'
)


# ── Service ───────────────────────────────────────────────────────────────

ALICE = SecurityContext("alice", "marketing", security_context_version=4, session_id="s1")
BOB = SecurityContext("bob", "finance", security_context_version=2, session_id="s2")
ADMIN = SecurityContext("nova_admin", "ACCOUNTADMIN", session_id="s3")


class FakeRepo:
    def __init__(self, store):
        self.store = store
        self.connection = None
        self.actor = None

    async def connection_roles(self, name):
        return list(self.store.roles.get(name, []))

    async def live_job(self, database, name):
        for job in self.store.jobs.values():
            if (job["database_name"], job["job_name"]) == (database, name) and job[
                    "state"] in {"CREATING", "UNKNOWN", "ACTIVE", "PAUSED_BY_NOVA"}:
                return dict(job)
        return None

    async def latest_job(self, database, name):
        rows = [job for job in self.store.jobs.values()
                if (job["database_name"], job["job_name"]) == (database, name)]
        return dict(rows[-1]) if rows else None

    async def live_jobs(self):
        return [dict(job) for job in self.store.jobs.values()
                if job["state"] in {"CREATING", "UNKNOWN", "ACTIVE", "PAUSED_BY_NOVA"}]

    async def create_job(self, data):
        job = {**data, "state": "CREATING", "revision": 1, "engine_job_id": None,
               "pause_reason": None, "last_check_error": None,
               "created_at": datetime.now(UTC)}
        self.store.jobs[job["id"]] = job
        return dict(job)

    async def update_job(self, job_id, changes, *, expected_revision):
        job = self.store.jobs[job_id]
        assert job["revision"] == expected_revision
        job.update({k: v for k, v in changes.items() if k != "last_checked_at"})
        job["revision"] += 1
        self.store.updates.append((job_id, dict(changes)))
        return dict(job)


class Store:
    def __init__(self):
        self.connections = {"events": {"name": "events", "connector_type": "kafka",
                                       "host": "kafka:9094", "port": 9094,
                                       "options": {"security_protocol": "SASL_PLAINTEXT",
                                                   "sasl_mechanism": "PLAIN"},
                                       "secret_ref": "nova://events"}}
        self.roles = {"events": ["marketing"]}
        self.jobs: dict[str, dict] = {}
        self.updates: list = []
        self.writers = {("alice", "marketing")}
        self.members = {("alice", "marketing"), ("nova_admin", "ACCOUNTADMIN")}
        self.audits: list[dict] = []


@pytest.fixture
def store(monkeypatch):
    store = Store()

    @asynccontextmanager
    async def transaction(actor, *, read_only=False):
        yield FakeRepo(store)

    async def grant_state(repo, name):
        return store.connections.get(name), list(store.roles.get(name, []))

    async def write_access(principal, role, database, table):
        return (principal, role) in store.writers

    async def holds(principal, role):
        return (principal, role) in store.members

    async def audit(**kwargs):
        store.audits.append(kwargs)

    async def stored(connection, repo):
        return ("loader", SASL_SECRET)

    from app.modules.catalog.connections import connection_service

    for module in (service, reconciler):
        monkeypatch.setattr(module, "routine_load_transaction", transaction)
        monkeypatch.setattr(module, "grant_state", grant_state)
    monkeypatch.setattr(service, "table_write_access", write_access)
    monkeypatch.setattr(service, "holds_role", holds)
    monkeypatch.setattr(service, "write_audit_log", audit)
    monkeypatch.setattr(connection_service, "stored_credentials", stored)
    return store


def request(**changes):
    values = dict(
        database="shop", job_name="orders_job", table_name="orders", connection_name="events",
        topic="orders", data_format="csv",
        sql_before="CREATE ROUTINE LOAD shop.orders_job ON orders FROM KAFKA ",
        source_properties=('"kafka_topic" = "orders"',), sql_after="",
    )
    values.update(changes)
    return CreateRequest(**values)


class Engine:
    def __init__(self, fail=None, jobs=None):
        self.statements: list[str] = []
        self.fail = fail
        self.jobs = jobs if jobs is not None else [{"Id": "77", "State": "NEED_SCHEDULE"}]

    async def __call__(self, sql):
        self.statements.append(sql)
        if sql.startswith("SHOW ALL ROUTINE LOAD"):
            return EngineReply(["Id", "State"], [[j["Id"], j["State"]] for j in self.jobs])
        if self.fail is not None:
            raise self.fail
        return EngineReply([], [])


@starrocks_path
@pytest.mark.parametrize(
    ("actor", "prepare", "message"),
    [
        (BOB, None, "may not load from Kafka connection"),
        (ALICE, lambda s: s.writers.clear(), "may not write to shop.orders"),
        (ALICE, lambda s: s.connections.clear(), "does not exist"),
        (ALICE, lambda s: s.connections["events"].update(connector_type="postgres"),
         "does not exist"),
    ],
)
async def test_create_refusals_happen_before_any_secret_or_engine_call(
        store, monkeypatch, actor, prepare, message):
    if prepare:
        prepare(store)
    engine = Engine()

    async def forbidden(*args):
        raise AssertionError("credential resolved before authorization")

    from app.modules.catalog.connections import connection_service

    monkeypatch.setattr(connection_service, "stored_credentials", forbidden)
    with pytest.raises(RoutineLoadError, match=message):
        await routine_load_service.create(request(), actor, engine)
    assert engine.statements == [] and store.jobs == {}
    assert store.audits[-1]["status"] == "DENIED"


@starrocks_path
async def test_engine_refusal_marks_the_job_failed_and_redacts(store):
    engine = Engine(
        fail=StarRocksError(f"Access denied 'property.sasl.password' = '{SASL_SECRET}'")
    )
    with pytest.raises(RoutineLoadError) as caught:
        await routine_load_service.create(request(), ALICE, engine)
    assert SASL_SECRET not in str(caught.value)
    assert next(iter(store.jobs.values()))["state"] == "FAILED"


@starrocks_path
async def test_an_unobserved_outcome_is_recorded_unknown_not_replayed(store):
    engine = Engine(fail=ConnectionResetError("lost"))
    with pytest.raises(RoutineLoadError, match="LakeSpace will check"):
        await routine_load_service.create(request(), ALICE, engine)
    assert next(iter(store.jobs.values()))["state"] == "UNKNOWN"
    assert len([s for s in engine.statements if s.startswith("CREATE")]) == 1


@starrocks_path
async def test_resume_and_alter_need_a_job_created_through_nova(store):
    for operation in ("resume", "alter"):
        with pytest.raises(RoutineLoadError, match="not created through LakeSpace"):
            await routine_load_service.control(operation, "shop", "other", "x", ALICE, Engine())
    # Pausing or stopping a job made outside LakeSpace is left to the engine.
    engine = Engine()
    await routine_load_service.control("pause", "shop", "other",
                                       "PAUSE ROUTINE LOAD FOR shop.other", ALICE, engine)
    assert engine.statements == ["PAUSE ROUTINE LOAD FOR shop.other"]


async def test_a_fresh_create_is_left_to_its_statement(store):
    job = await (FakeRepo(store)).create_job({
        "id": "x", "database_name": "shop", "job_name": "j", "table_name": "t",
        "connection_name": "events", "topic": "t", "data_format": "csv",
        "owner_principal": "alice", "owner_role": "marketing", "security_context_version": 1,
    })
    assert await reconciler.reconcile_job(job, run=Engine(jobs=[])) == "creating"
    store.jobs["x"]["created_at"] = datetime.now(UTC) - timedelta(minutes=5)
    assert await reconciler.reconcile_job(dict(store.jobs["x"]), run=Engine(jobs=[])) == "failed"


async def test_on_lakespace_routine_load_is_retired_and_audited(store, monkeypatch):
    """W5 R8: no routine load is created or changed on the LakeSpace engine."""
    from app.modules.routine_load.service import RETIRED

    monkeypatch.setattr(service, "retired", lambda: True)
    engine = Engine()
    with pytest.raises(RoutineLoadError, match="retired on the LakeSpace engine"):
        await routine_load_service.create(request(), ALICE, engine)
    for operation in ("pause", "resume", "stop", "alter"):
        with pytest.raises(RoutineLoadError) as refused:
            await routine_load_service.control(
                operation, "shop", "orders_job", "x", ALICE, engine)
        assert str(refused.value) == RETIRED
    assert engine.statements == [] and store.jobs == {}
    assert [(a["action"], a["status"]) for a in store.audits] == [
        ("CREATE_ROUTINE_LOAD", "DENIED"), ("PAUSE_ROUTINE_LOAD", "DENIED"),
        ("RESUME_ROUTINE_LOAD", "DENIED"), ("STOP_ROUTINE_LOAD", "DENIED"),
        ("ALTER_ROUTINE_LOAD", "DENIED"),
    ]


async def test_on_lakespace_the_reconciler_checks_nothing_until_stopped(monkeypatch):
    import asyncio

    monkeypatch.setattr(reconciler, "retired", lambda: True)

    async def forbidden():
        raise AssertionError("a reconciler pass ran on LakeSpace")

    monkeypatch.setattr(reconciler, "run_once_if_leader", forbidden)
    stop = asyncio.Event()
    loop = asyncio.create_task(reconciler.run(stop))
    await asyncio.sleep(0.05)
    assert not loop.done()
    stop.set()
    await asyncio.wait_for(loop, timeout=1)
