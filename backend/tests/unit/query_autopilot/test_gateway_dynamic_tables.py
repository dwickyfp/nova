"""Materialized-view candidates as dynamic tables on the LakeSpace gateway (W5 R11).

The experiment creates and refreshes a ``nova_ap_*`` dynamic table in the
enrolled sandbox as the sandbox principal and role, replays the family against
the base tables and reads the dynamic table, records both measurements and
drops it. The table owner gets the reviewed ``CREATE DYNAMIC TABLE``; Autopilot
refuses to apply it in production because LakeSpace has no transparent rewrite.
"""

from __future__ import annotations

import random
from contextlib import asynccontextmanager
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.modules.query.repository import QueryResult
from app.modules.query_autopilot import actions, dynamic_tables, engine_state
from app.modules.query_autopilot import service as module
from app.modules.query_autopilot.dynamic_tables import NO_TRANSPARENT_REWRITE
from app.modules.query_autopilot.models import (
    ActionKind,
    Availability,
    Candidate,
    Evidence,
    Scope,
    State,
    utcnow,
)
from app.sql_frontend.engine.autopilot import AutopilotStructure
from tests.unit.query_autopilot.test_gateway_autopilot import HEALTH_COLUMNS, gateway  # noqa: F401
from tests.unit.query_autopilot.test_policy_experiments import fixtures
from tests.unit.query_autopilot.test_service import MemoryRepository, Payloads

SAMPLE = "SELECT region, SUM(amount) AS total FROM retail.public.orders GROUP BY region"
REPLAY = "SELECT region, SUM(amount) AS total FROM snapshot.public.orders GROUP BY region"
CONTROL = "SELECT COUNT(*) FROM snapshot.public.customers"
ROWS = [["north", 30], ["south", 12], ["east", 7]]
DT_COLUMNS = [
    "name", "database_name", "schema_name", "state", "suspended", "requested_mode",
    "refresh_mode", "target_lag_seconds", "visible_snapshot", "effective_lag_seconds",
    "sla_breach_count", "last_state", "refresh_reason", "last_refresh_mode",
]


def candidate(**update) -> Candidate:
    base, _, _ = fixtures()
    return base.model_copy(update={
        "kind": ActionKind.MATERIALIZED_VIEW, "targets": ("public.orders",), "parameters": {},
        "state": State.PROPOSED, "experiment_id": None, "experiment_digest": None, **update,
    })


def enrollment():
    _, value, _ = fixtures()
    return value.model_copy(update={"table_mapping": {
        "public.orders": "public.orders", "public.customers": "public.customers"}})


def test_the_recommendation_is_a_dynamic_table_the_owner_runs(gateway):  # noqa: F811
    statement, = actions.action_sql(candidate(), sample_sql=SAMPLE + ";")
    assert statement == (
        'CREATE DYNAMIC TABLE "retail"."public"."nova_ap_c" TARGET_LAG = 1 HOUR AS ' + SAMPLE)
    named, = actions.action_sql(candidate(parameters={"name": "nova_ap_daily"}),
                                sample_sql=SAMPLE)
    assert named.startswith('CREATE DYNAMIC TABLE "retail"."public"."nova_ap_daily" ')
    with pytest.raises(ValueError, match="replay_sample_required"):
        actions.action_sql(candidate())
    with pytest.raises(ValueError, match="autopilot_owned_object_required"):
        actions.action_sql(candidate(parameters={"name": "orders_daily"}), sample_sql=SAMPLE)
    with pytest.raises(ValueError, match="unsupported_materialized_view_parameters"):
        actions.action_sql(candidate(parameters={"lag": "1"}), sample_sql=SAMPLE)


def test_production_apply_is_refused_without_a_transparent_rewrite(gateway):  # noqa: F811
    actions.require_native_action(ActionKind.MATERIALIZED_VIEW)
    with pytest.raises(ValueError, match="no transparent rewrite"):
        actions.require_native_apply(ActionKind.MATERIALIZED_VIEW)
    # A refresh-policy change still has no LakeSpace statement.
    with pytest.raises(ValueError, match="REFRESH ASYNC"):
        actions.require_native_action(ActionKind.REFRESH_POLICY)
    actions.require_native_apply(ActionKind.TABLE_OPTIMIZE)


def test_starrocks_still_applies_a_materialized_view(monkeypatch):
    monkeypatch.setattr(actions, "native_structure", lambda: False)
    actions.require_native_apply(ActionKind.MATERIALIZED_VIEW)


def _row(**update):
    row = dict(zip(DT_COLUMNS, ["nova_ap_x", "snapshot", "public", "active", False, "auto",
                                "full", None, 4, 0, 0, "succeeded", None, "full"], strict=True))
    return {**row, **update}


def test_the_trial_table_is_ready_once_published():
    trial = candidate(parameters={"name": "nova_ap_x"})

    def state(*rows):
        return dynamic_tables.state(
            QueryResult(columns=DT_COLUMNS, rows=[list(r.values()) for r in rows]), trial)

    published = state(_row(name="nova_ap_xy"), _row())
    assert published.exists and published.ready
    assert published.identity == "snapshot.public.nova_ap_x"
    # A refresh changes the published snapshot, not the table's identity.
    assert state(_row(visible_snapshot=9)).binding == published.binding
    assert not state(_row(visible_snapshot=None)).ready
    assert not state(_row(suspended=True)).ready
    assert not state().exists
    with pytest.raises(ValueError, match="ambiguous"):
        state(_row(), _row())


def test_the_sandbox_object_is_listed_and_dropped_in_its_own_database(gateway):  # noqa: F811
    trial = candidate(parameters={"name": "nova_ap_x"})
    assert dynamic_tables.inventory(trial, "snapshot") == (
        "SHOW DYNAMIC TABLES LIKE 'nova_ap_x' IN SCHEMA \"snapshot\".\"public\"")
    assert engine_state.compensation_sql(trial, database="snapshot") == (
        'DROP DYNAMIC TABLE "snapshot"."public"."nova_ap_x"')


class _Sandbox:
    """The gateway as the trial sees it: a base query, a dynamic table, a control."""

    def __init__(self, *, published_rows=None, replay_ms=120.0, table_ms=8.0):
        self.statements: list[tuple[str, str, str]] = []
        self.table: str | None = None
        self.published: bool = False
        self.published_rows = ROWS if published_rows is None else published_rows
        self.replay_ms, self.table_ms = replay_ms, table_ms
        self.health = 7

    @asynccontextmanager
    async def connection(self, scope, *, session_id=None, sandbox=False):
        yield SimpleNamespace(sandbox=sandbox, scope=scope)

    async def execute(self, sql, scope, *, connection, category, max_rows=2000, confirm=False):
        self.statements.append((sql, scope.principal, scope.active_role))
        jitter = random.uniform(0, 1)
        if sql.startswith("CREATE DYNAMIC TABLE"):
            self.table = sql.split()[3]
            return QueryResult()
        if sql.startswith("ALTER DYNAMIC TABLE"):
            self.published = True
            return QueryResult()
        if sql.startswith("DROP DYNAMIC TABLE"):
            self.table, self.published = None, False
            return QueryResult()
        if sql.startswith("SHOW DYNAMIC TABLES"):
            rows = [] if self.table is None else [list(_row(
                name=self.table.split(".")[-1].strip('"'),
                visible_snapshot=4 if self.published else None).values())]
            return QueryResult(columns=DT_COLUMNS, rows=rows)
        if sql.startswith("SHOW TABLE HEALTH"):
            return QueryResult(columns=HEALTH_COLUMNS, rows=[
                ["customers", "snapshot", "public", 2, 3, 0.0, 0.0, None, None, "NONE"],
                ["orders", "snapshot", "public", self.health, 40, 0.1, 0.0, None, None, "NONE"]])
        if sql.startswith("EXPLAIN"):
            return QueryResult(columns=["plan_type", "plan"], rows=[["logical_plan", "x"]])
        if sql == REPLAY:
            return self._rows(ROWS, self.replay_ms + jitter)
        if self.table and sql == f"SELECT * FROM {self.table}":
            if not self.published:
                raise AssertionError("read before the first publication")
            return self._rows(self.published_rows, self.table_ms + jitter)
        if sql == CONTROL:
            return self._rows([[3]], 5 + jitter)
        raise AssertionError(f"unexpected statement {sql}")

    @staticmethod
    def _rows(rows, ms):
        shuffled = random.sample(rows, len(rows))
        return QueryResult(columns=["region", "total"][: len(rows[0])], rows=shuffled,
                           column_types=("VARCHAR", "BIGINT")[: len(rows[0])],
                           elapsed_ms=ms, engine_query_ids=["q"])


class _Evidence:
    def __init__(self, *args):
        pass

    async def plan(self, family_id, scope, sql, connection):
        return SimpleNamespace(summary={"operators": [sql.split()[0], sql[-20:]]})

    async def profile(self, family_id, scope, query_id, connection):
        return SimpleNamespace(availability=Availability.AVAILABLE,
                               summary={"facts": {"cpu_ms": 3}})


def _structure(columns, order):
    return AutopilotStructure(format="lakespace-autopilot/1", family="a" * 64,
                              tables=["retail.public.orders"], enrolled=[], columns=columns,
                              order=order, aggregate=True, replay=None)


async def _run(gateway_sandbox: _Sandbox, monkeypatch):
    monkeypatch.setattr(module, "EvidenceCollector", _Evidence)
    _, _, policy = fixtures()
    value = enrollment()
    repo = MemoryRepository()
    await repo.put("enrollments", value.id, value.model_dump(mode="json"))
    await repo.put("policies", "default", policy.model_dump(mode="json"))
    service = module.AutopilotService(repo, sql=gateway_sandbox, payloads=Payloads(),
                                      client=object())
    sandbox = Scope(principal=value.execution_principal, active_role=value.execution_role,
                    security_context_version=value.version, database=value.sandbox_database)
    trial = candidate(state=State.VALIDATING)
    outcome = await service.dynamic_table_experiment(
        trial, value, policy, {"id": "experiment:c"}, sandbox=sandbox,
        targets=("public.orders",), original=SAMPLE, replay=REPLAY, control=CONTROL,
        structures={False: _structure(["region", "total"], []),
                    True: _structure(["region"], [])},
        sample_id="sample", application_definition_digest="reviewed",
    )
    return outcome, repo


async def test_the_dynamic_table_is_measured_against_the_base_in_the_sandbox(
    gateway, monkeypatch,  # noqa: F811
):
    sandbox = _Sandbox()

    outcome, repo = await _run(sandbox, monkeypatch)

    assert outcome == {"state": "COMPLETED", "reason": None}
    record = await repo.get("experiments", "experiment:c")
    assert record["state"] == "SUCCESS"
    assert record["trial"] == "dynamic_table"
    assert record["cleanup"] == "verified_object_removed"
    assert record["application_definition_digest"] == "reviewed"
    result = record["result"]
    assert result["correctness"] == "EQUIVALENT"
    assert result["before"]["mean_ms"] > 100 > 10 > result["after"]["mean_ms"]
    assert result["result_comparison"]["target_equivalent"] is True
    stored = await repo.get("opportunities", "c")
    assert stored["state"] == "READY_APPROVAL"
    assert stored["experiment_id"] == "experiment:c"

    name = record["trial_candidate"]["parameters"]["name"]
    assert name.startswith("nova_ap_")
    path = f'"snapshot"."public"."{name}"'
    sent = [sql for sql, _, _ in sandbox.statements]
    create = sent.index(f"CREATE DYNAMIC TABLE {path} TARGET_LAG = DOWNSTREAM AS {REPLAY}")
    assert sent[create + 1] == f"ALTER DYNAMIC TABLE {path} REFRESH"
    # The base is measured before the table exists; the table after it is published.
    assert REPLAY in sent[:create]
    assert f"SELECT * FROM {path}" in sent[create:]
    assert sent[-1].startswith("SHOW DYNAMIC TABLES") and f"DROP DYNAMIC TABLE {path}" in sent
    # Every sandbox statement ran as the enrolled sandbox principal and role;
    # only the plan check of the original query ran as the owner.
    for sql, principal, role in sandbox.statements:
        if sql == "EXPLAIN " + SAMPLE:
            assert (principal, role) == ("analyst", "finance")
        else:
            assert (principal, role) == ("replay", "sandbox_reader"), sql
    # The cleanup intent was recorded before the drop.
    cleanup = await repo.get("actions", "trial-cleanup:experiment:c")
    assert cleanup["state"] == "APPLIED"


async def test_a_result_change_is_recorded_as_failed(gateway, monkeypatch):  # noqa: F811
    sandbox = _Sandbox(published_rows=ROWS[:2])

    outcome, repo = await _run(sandbox, monkeypatch)

    record = await repo.get("experiments", "experiment:c")
    assert record["state"] == "FAILED"
    assert record["cleanup"] == "verified_object_removed" and sandbox.table is None
    assert record["result"]["correctness"] == "DIFFERENT"
    assert outcome["reason"] == "result_changed"
    stored = await repo.get("opportunities", "c")
    assert stored["state"] == "INCONCLUSIVE"


async def test_no_gain_is_not_ready_for_approval(gateway, monkeypatch):  # noqa: F811
    outcome, repo = await _run(_Sandbox(replay_ms=10.0, table_ms=10.0), monkeypatch)

    record = await repo.get("experiments", "experiment:c")
    assert record["state"] == "NO_IMPROVEMENT"
    assert record["cleanup"] == "verified_object_removed"
    assert (await repo.get("opportunities", "c"))["state"] == "INCONCLUSIVE"


async def test_an_existing_trial_name_is_left_for_reconciliation(gateway, monkeypatch):  # noqa: F811
    sandbox = _Sandbox()
    sandbox.table = '"snapshot"."public"."nova_ap_' + module.digest(
        ["c", "experiment:c"])[:24] + '"'

    with pytest.raises(ValueError, match="requires_reconciliation"):
        await _run(sandbox, monkeypatch)
    assert not any(sql.startswith(("CREATE", "DROP")) for sql, _, _ in sandbox.statements)


async def test_apply_is_refused_on_lakespace(gateway, monkeypatch):  # noqa: F811
    _, value, policy = fixtures()
    repo = MemoryRepository()
    service = module.AutopilotService(repo, sql=_Sandbox(), payloads=Payloads(),
                                      client=object())
    ready = candidate(state=State.APPROVED)

    outcome = await service.apply(ready, value, policy, {"id": "apply:c"})

    assert outcome == {"state": "BLOCKED", "reason": NO_TRANSPARENT_REWRITE}
    assert await repo.get("actions", "apply:c") is None


async def test_the_experiment_reviews_the_owner_statement_before_the_trial(
    gateway, monkeypatch,  # noqa: F811
):
    _, value, policy = fixtures()
    value = enrollment().model_copy(update={"control_families": ("control",)})
    repo, payloads = MemoryRepository(), Payloads()
    for family, identifier, statement, kind in (
        ("f", "sample", SAMPLE, "replay_sample"),
        ("control", "control-sample", "SELECT COUNT(*) FROM retail.public.customers",
         "replay_sample"),
        ("f", "ev", None, "aggregate_shape"),
    ):
        if statement:
            await payloads.put(identifier, statement)
        await repo.put("evidence", identifier, Evidence(
            id=identifier, family_id=family, cohort_id=value.scope.cohort_id, kind=kind,
            availability="available", source="opt_in_workload",
            expires_at=utcnow() + timedelta(hours=24),
            payload_ref=identifier if statement else None,
        ).model_dump(mode="json"))
    await repo.put("enrollments", value.id, value.model_dump(mode="json"))
    await repo.put("policies", "default", policy.model_dump(mode="json"))
    analyzed: list[tuple[str, str]] = []

    class _Owner:
        @asynccontextmanager
        async def connection(self, scope, *, session_id=None, sandbox=False):
            async def analyze(statement):
                analyzed.append((scope.principal, statement))
                return SimpleNamespace(error=None, statements=[SimpleNamespace(error=None)])

            async def autopilot_structure(statement, *, mapping, sandbox):
                replay = REPLAY if statement == SAMPLE else CONTROL
                return _structure(["region", "total"], []).model_copy(update={"replay": replay})

            yield SimpleNamespace(analyze=analyze, autopilot_structure=autopilot_structure)

    monkeypatch.setattr(module, "validate_policy_revision", AsyncMock())
    service = module.AutopilotService(repo, sql=_Owner(), payloads=payloads, client=object())
    trial = candidate(evidence_ids=("ev",))
    trial = trial.model_copy(update={"evidence_digest": await service.evidence_digest(trial)})
    await repo.put("opportunities", trial.id, trial.model_dump(mode="json"))
    seen = {}

    async def dynamic_table_experiment(*args, **kwargs):
        seen.update(kwargs, candidate=args[0])
        return {"state": "COMPLETED", "reason": None}

    monkeypatch.setattr(service, "dynamic_table_experiment", dynamic_table_experiment)

    assert await service.run_experiment(trial, value, policy, {"id": "experiment:c"}) == {
        "state": "COMPLETED", "reason": None}

    reviewed = f'CREATE DYNAMIC TABLE "retail"."public"."nova_ap_c" TARGET_LAG = 1 HOUR AS {SAMPLE}'
    assert analyzed == [("analyst", reviewed)]
    assert seen["application_definition_digest"] == module.digest((reviewed,))
    assert (seen["replay"], seen["control"]) == (REPLAY, CONTROL)
    assert seen["sandbox"].principal == "replay"
    assert seen["sandbox"].active_role == "sandbox_reader"
    assert seen["targets"] == ("public.orders",)
    assert seen["candidate"].state == State.VALIDATING
