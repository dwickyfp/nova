from contextlib import asynccontextmanager
from copy import deepcopy
from datetime import timedelta
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest

from app.modules.query.repository import QueryResult
from app.modules.query_autopilot.models import Evidence, State, utcnow
from app.modules.query_autopilot.service import AutopilotService
from tests.unit.query_autopilot.test_policy_experiments import fixtures


class MemoryRepository:
    def __init__(self):
        self.records = {}
        self.writes = []

    @asynccontextmanager
    async def transaction(self):
        records, writes = deepcopy(self.records), deepcopy(self.writes)
        try:
            yield
        except BaseException:
            self.records, self.writes = records, writes
            raise

    async def get(self, kind, identifier):
        return deepcopy(self.records.get((kind, identifier)))

    async def put(self, kind, identifier, payload, **metadata):
        existing = self.records.get((kind, identifier))
        if metadata.get("insert_only") and existing:
            return False
        expected = metadata.get("expected_version")
        if expected is not None and (not existing or existing["version"] != expected):
            return False
        self.records[kind, identifier] = deepcopy(payload)
        self.writes.append((kind, identifier, deepcopy(payload)))
        return True

    async def page(self, kind, *, after="", limit=100, **filters):
        rows = [
            v for (table, key), v in sorted(self.records.items()) if table == kind and key > after
        ]
        for key, value in filters.items():
            if value is not None and key in {"family_id", "cohort_id", "state"}:
                rows = [r for r in rows if r.get(key) == value]
        return deepcopy(rows[:limit])

    async def cleanup_before(self, kind, when):
        self.writes.append(("cleanup", kind, when))

    async def purge_finished_jobs(self, when):
        self.writes.append(("cleanup", "jobs", when))

    async def claim_job(self, identifier, *, expected_version):
        current = await self.get("jobs", identifier)
        if current is None or current["version"] != expected_version:
            return None
        generation = current.get("claim_generation", 0) + 1
        await self.put("jobs", identifier, {
            **current, "state": "RUNNING", "version": expected_version + 1,
            "claim_generation": generation,
        }, expected_version=expected_version)
        return generation

    async def heartbeat_job(self, identifier, generation):
        current = await self.get("jobs", identifier)
        return bool(current and current.get("claim_generation") == generation)


class Payloads:
    def __init__(self):
        self.values = {}
        self.deleted = []

    def reference(self, identifier):
        return identifier

    async def put(self, identifier, text):
        self.values[identifier] = text
        return identifier

    async def get(self, reference, **_):
        return self.values[reference]

    async def delete(self, reference):
        self.deleted.append(reference)
        self.values.pop(reference, None)


class SQL:
    def __init__(self, repo):
        self.repo = repo
        self.calls = []
        self.optimized = False
        self.fail_maintenance = False

    async def capabilities(self):
        from app.sql_frontend.engine.capabilities import EngineCapabilities

        return EngineCapabilities(query_profiles=True, be_logs=True)

    @asynccontextmanager
    async def connection(self, scope, **_):
        self.calls.append(("connection", scope.principal, scope.active_role))
        yield object()

    async def execute(self, statement, scope, **options):
        self.calls.append((statement, scope.database, options["category"]))
        if statement.startswith("ANALYZE"):
            # Intent must already be durable before either sandbox or production write.
            kind = "experiments" if options["category"] == "experiment" else "actions"
            assert any(
                t == kind and v.get("state") == "APPLYING"
                for (t, _), v in self.repo.records.items()
            )
            self.optimized = True
            if self.fail_maintenance and options["category"] == "maintenance":
                raise RuntimeError("uncertain network outcome")
        if statement.startswith("SELECT get_query_profile"):
            return QueryResult(
                columns=["profile"],
                rows=[["- QueryCumulativeCpuTime: 1ms\n- QueryExecutionWallTime: 2ms"]],
            )
        if statement.startswith("SHOW PARTITIONS"):
            return QueryResult(columns=["PartitionId", "VisibleVersion"], rows=[[1, 7]])
        if statement.startswith("EXPLAIN"):
            return QueryResult(columns=["plan"], rows=[["1:OlapScanNode"], ["cardinality: 10"]])
        latency = 100 if "COUNT" in statement or not self.optimized else 40
        return QueryResult(
            rows=[[1]],
            row_count=1,
            column_types=("INT",),
            engine_roundtrip_ms=latency,
            engine_query_ids=[str(uuid4())],
        )


@asynccontextmanager
async def unlocked(*_):
    yield


@pytest.fixture
async def setup(monkeypatch):
    from app.modules.query_autopilot import service as module

    monkeypatch.setattr(module, "exclusive", unlocked)
    monkeypatch.setattr(module.session_store, "get", AsyncMock(return_value=None))
    candidate, enrollment, policy = fixtures()
    scope = candidate.scope.model_copy(update={"policy_revision": "1:42:0"})
    candidate = candidate.model_copy(update={"scope": scope})
    enrollment = enrollment.model_copy(update={"scope": scope})
    revision = AsyncMock(return_value="1:42:0")
    monkeypatch.setattr("app.modules.query_autopilot.runtime.current_policy_revision", revision)
    monkeypatch.setattr(module, "current_policy_revision", revision)
    candidate = candidate.model_copy(
        update={"state": State.PROPOSED, "experiment_id": None, "experiment_digest": None}
    )
    enrollment = enrollment.model_copy(update={"control_families": ("control",)})
    repo, payloads = MemoryRepository(), Payloads()
    sql = SQL(repo)
    service = AutopilotService(repo, sql=sql, payloads=payloads, client=object())
    service.audit = AsyncMock()
    await repo.put("enrollments", enrollment.id, enrollment.model_dump(mode="json"))
    await repo.put("policies", "default", policy.model_dump(mode="json"))
    for family, identifier, statement in (
        ("f", "sample", "SELECT id FROM orders"),
        ("control", "control-sample", "SELECT COUNT(*) FROM orders"),
    ):
        await payloads.put(identifier, statement)
        item = Evidence(
            id=identifier,
            family_id=family,
            cohort_id=candidate.scope.cohort_id,
            kind="replay_sample",
            availability="available",
            source="opt_in_workload",
            expires_at=utcnow() + timedelta(hours=24),
            payload_ref=identifier,
        )
        await repo.put("evidence", identifier, item.model_dump(mode="json"))
    evidence = Evidence(
        id="ev",
        family_id="f",
        cohort_id=candidate.scope.cohort_id,
        kind="statistics",
        availability="available",
        source="starrocks",
        expires_at=utcnow() + timedelta(hours=24),
    )
    await repo.put("evidence", "ev", evidence.model_dump(mode="json"))
    user = {
        "username": "admin",
        "active_role": "ACCOUNTADMIN",
        "assigned_roles": ["ACCOUNTADMIN"],
        "security_context_version": 1,
        "session_id": "session",
    }
    candidate = await service.save_candidate(candidate, user)
    return service, repo, candidate, enrollment, policy, user
