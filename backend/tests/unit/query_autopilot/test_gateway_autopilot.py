"""Query Autopilot on the LakeSpace gateway (W5 R1).

On the gateway Autopilot reads plans with ``EXPLAIN``, executed statements
from the query history with ``DESCRIBE QUERY`` and enrolled tables with
``SHOW TABLE HEALTH``, and sends no StarRocks statement for evidence the
gateway does not have. Its recommendations are LakeSpace statements
(``ALTER TABLE ... OPTIMIZE`` and ``ALTER TABLE ... CLUSTER BY``) that the
gateway analyzes in the caller's session or, for a background job, in the
Autopilot service session acting as the enrollment's owner.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.modules.query.repository import QueryResult
from app.modules.query_autopilot import actions, gateway_evidence, runtime
from app.modules.query_autopilot.detection import Detector, Facts, detect
from app.modules.query_autopilot.evidence import EvidenceCollector
from app.modules.query_autopilot.models import (
    ActionKind,
    Availability,
    Candidate,
    Policy,
    Risk,
    Scope,
    State,
)
from app.modules.query_autopilot.policy import classify
from app.modules.task_orchestration.execution import DelegateExecutor
from app.sql_frontend.engine.port import ActingAs
from tests.unit.query_autopilot.test_algorithms import baseline, distribution
from tests.unit.query_autopilot.test_policy_experiments import fixtures
from tests.unit.query_autopilot.test_service import MemoryRepository, Payloads

QUERY = "0f8fad5b-d9cb-469f-a165-70867728950e"
PLAN = (
    "Projection: orders.region, sum(orders.amount)\n"
    "  Aggregate: groupBy=[[orders.region]], aggr=[[sum(orders.amount)]]\n"
    "    TableScan: retail.public.orders projection=[region, amount]"
)
QUERY_COLUMNS = [
    "query_id", "user_name", "role_name", "pool", "kind", "state", "error_code", "reason",
    "started_at", "finished_at", "rows_scanned", "bytes_read", "estimated_rows",
    "peak_memory_bytes", "cpu_time_ms", "rows_produced", "function_calls",
]
HEALTH_COLUMNS = [
    "name", "database_name", "schema_name", "snapshot_count", "data_file_count",
    "small_file_ratio", "delete_vector_ratio", "oldest_snapshot_at", "last_optimize_at",
    "recommended_action",
]


class _Engine:
    """The LakeSpace gateway as Autopilot sees it."""

    name = "nova"
    signs_in_by_identity = True
    analyzes_autopilot = True
    analyzes_statements = True

    def __init__(self, session=None) -> None:
        self.session = session
        self.services: list[tuple] = []

    def connect_as_service_principal(self, principal, password, *, purpose, role=None,
                                     acting_as=None):
        @asynccontextmanager
        async def opened():
            self.services.append((principal, purpose, role, acting_as))
            yield self.session

        return opened()

    def connect_as_caller(self, *args, **kwargs):
        raise AssertionError("a background job never signs in as the caller")

    def admin(self, purpose):
        raise AssertionError(f"Autopilot used the administrative connection ({purpose})")


class _SQL:
    """Autopilot's authorized SQL: records each statement it is given."""

    def __init__(self, answers: dict[str, QueryResult]) -> None:
        self.answers = answers
        self.statements: list[str] = []

    async def capabilities(self):
        from app.sql_frontend.capabilities.starrocks import EngineCapabilities

        # LakeSpace turns every optional StarRocks feature off.
        return EngineCapabilities()

    async def execute(self, sql, scope, *, connection, category, max_rows=2000):
        self.statements.append(sql)
        return next(
            (result for prefix, result in self.answers.items() if sql.startswith(prefix)),
            QueryResult(columns=[], rows=[]),
        )


@pytest.fixture
def gateway(monkeypatch):
    engine = _Engine()
    monkeypatch.setattr("app.sql_frontend.engine.current_engine", lambda: engine)
    monkeypatch.setattr("app.modules.task_orchestration.execution.current_engine",
                        lambda: engine)
    return engine


def scope() -> Scope:
    return Scope(principal="analyst", active_role="finance", security_context_version=1,
                 database="retail")


def answers() -> dict[str, QueryResult]:
    return {
        "EXPLAIN ": QueryResult(
            columns=["plan_type", "plan"],
            rows=[["logical_plan", PLAN],
                  ["lakespace_policy", "the active role's access policy applies to orders"]],
        ),
        "DESCRIBE QUERY": QueryResult(
            columns=QUERY_COLUMNS,
            rows=[[QUERY, "analyst", "finance", "default", "query", "finished", None, None,
                   "2026-12-07", "2026-12-07", 2_500_000, 80_000_000, 1000, 64_000_000,
                   4200, 12, None]],
        ),
        "SHOW TABLE HEALTH": QueryResult(
            columns=HEALTH_COLUMNS,
            rows=[["customers", "retail", "public", 3, 4, 0.0, 0.0, None, None, "NONE"],
                  ["orders", "retail", "public", 40, 900, 0.85, 0.1, None, None, "OPTIMIZE"]],
        ),
    }


async def test_evidence_is_read_with_gateway_statements_only(gateway):
    sql = _SQL(answers())
    repo = MemoryRepository()
    collector = EvidenceCollector(sql, repo, Payloads())
    connection = object()

    plan = await collector.plan("f", scope(), "SELECT region, SUM(amount) FROM orders "
                                "GROUP BY region", connection, parameter_digest="p")
    profile = await collector.profile("f", scope(), QUERY, connection)
    analyzed = await collector.analyze_profile("f", scope(), QUERY, connection)
    logs = await collector.logs("f", scope(), QUERY, connection)
    resource = await collector.resource("f", scope(), "default_wg", connection)
    statistics, table = await collector.statistics("f", scope(), "public.orders", connection)

    assert sql.statements == [
        "EXPLAIN SELECT region, SUM(amount) FROM orders GROUP BY region",
        f"DESCRIBE QUERY '{QUERY}'",
        'SHOW TABLE HEALTH IN SCHEMA "retail"."public"',
    ]
    assert plan.availability == Availability.AVAILABLE and plan.source == "lakespace"
    assert [op["operator"] for op in plan.summary["operators"]] == [
        "Projection", "Aggregate", "TableScan"]
    assert plan.summary["operators"][2]["attributes"] == {"table": "retail.public.orders"}
    assert plan.summary["governed_tables"] == 1 and plan.summary["parameter_digest"] == "p"
    # The profile is the statement's record in the query history: numbers only.
    assert profile.availability == Availability.AVAILABLE
    assert profile.summary["facts"] == {
        "cpu_ms": 4200, "scanned_rows": 2_500_000, "output_rows": 12}
    assert profile.summary["measured"]["peak_memory_bytes"] == 64_000_000
    assert table.availability == Availability.AVAILABLE
    assert table.summary["facts"] == {"compaction_recommended": True}
    assert table.summary["table"] == "retail.public.orders"
    for record in (analyzed, logs, resource, statistics):
        assert record.availability == Availability.UNSUPPORTED
        assert record.reason == "engine_capability_unavailable"


async def test_a_plan_change_shows_in_the_gateway_plan_hash():
    before = gateway_evidence.plan_summary(
        ["plan_type", "plan"], [["logical_plan", PLAN]])
    reworded = gateway_evidence.plan_summary(
        ["plan_type", "plan"], [["logical_plan", PLAN.replace("sum(", "SUM(")]])
    changed = gateway_evidence.plan_summary(
        ["plan_type", "plan"],
        [["logical_plan", PLAN.replace("    TableScan", "    Filter: x\n      TableScan")]])
    assert before["hash"] == reworded["hash"] != changed["hash"]


def test_query_history_and_health_reject_other_rows():
    other = "1b4e28ba-2fa1-11d2-883f-0016d3cca427"
    row = [other] + [None] * (len(QUERY_COLUMNS) - 1)
    with pytest.raises(ValueError, match="mismatch"):
        gateway_evidence.query_summary(QUERY_COLUMNS, [row], QUERY)
    with pytest.raises(ValueError, match="not_retained"):
        gateway_evidence.health_summary(HEALTH_COLUMNS, [], "public.orders", "retail")
    with pytest.raises(ValueError, match="schema"):
        gateway_evidence.table_health("orders", "retail")
    with pytest.raises(ValueError):
        gateway_evidence.describe_query("x'; DROP TABLE t; --")


def test_scan_amplification_is_detected_from_the_query_history():
    columns = QUERY_COLUMNS
    record = [QUERY, "analyst", "finance", "default", "read", "succeeded", None, None,
              "2026-12-07", "2026-12-07", 2_500_000, 80_000_000, None, 64_000_000, 900, 12,
              None]
    summary = gateway_evidence.query_summary(columns, [record], QUERY)
    facts = Facts(distribution(10, 25), baseline(10, 25), evidence_ids=("profile",),
                  scanned_rows=summary["facts"]["scanned_rows"],
                  output_rows=summary["facts"]["output_rows"])
    assert Detector.SCAN_AMPLIFICATION in {f.detector for f in detect(facts, Policy())}
    # A record from before rows produced were counted: no ratio, no finding.
    older = gateway_evidence.query_summary(columns, [record[:15] + [None, None]], QUERY)
    assert older["facts"] == {"cpu_ms": 900}


def test_compaction_finding_on_a_frequent_family():
    facts = Facts(distribution(10, 25), baseline(10, 25),
                  evidence_ids=("table",), compaction_recommended=True)
    assert Detector.TABLE_COMPACTION in {f.detector for f in detect(facts, Policy())}
    rare = Facts(distribution(10, 3), baseline(10, 3),
                 evidence_ids=("table",), compaction_recommended=True)
    assert Detector.TABLE_COMPACTION not in {f.detector for f in detect(rare, Policy())}


def recommendation(kind: ActionKind, **parameters) -> Candidate:
    candidate, _, _ = fixtures()
    return candidate.model_copy(update={
        "kind": kind, "targets": ("public.orders",), "parameters": parameters,
        "state": State.PROPOSED, "experiment_id": None, "experiment_digest": None,
    })


def test_recommendations_are_lakespace_statements(gateway):
    assert actions.action_sql(recommendation(ActionKind.TABLE_OPTIMIZE)) == (
        'ALTER TABLE "retail"."public"."orders" OPTIMIZE',)
    assert actions.action_sql(recommendation(ActionKind.TABLE_OPTIMIZE, strategy="sort")) == (
        'ALTER TABLE "retail"."public"."orders" OPTIMIZE STRATEGY = SORT',)
    assert actions.action_sql(recommendation(ActionKind.SORT_KEY, columns=["Region", "day"])) == (
        'ALTER TABLE "retail"."public"."orders" CLUSTER BY ("region", "day")',)
    with pytest.raises(ValueError):
        actions.action_sql(recommendation(ActionKind.SORT_KEY, columns=["a;b"]))
    with pytest.raises(ValueError):
        actions.action_sql(recommendation(ActionKind.TABLE_OPTIMIZE, strategy="zorder"))
    _, enrollment, policy = fixtures()
    assert classify(recommendation(ActionKind.TABLE_OPTIMIZE), enrollment.model_copy(
        update={"table_mapping": {"public.orders": "snapshot.orders"}}), policy
    ) == Risk.RECOMMEND_ONLY


@pytest.mark.parametrize(("kind", "statement"), [
    (ActionKind.STATISTICS, "ANALYZE TABLE"),
    (ActionKind.HISTOGRAM, "HISTOGRAM"),
    (ActionKind.ADD_INDEX, "CREATE INDEX"),
    (ActionKind.RESOURCE_GROUP, "RESOURCE GROUP"),
    (ActionKind.PLAN_BASELINE, "BASELINE"),
    (ActionKind.NATIVE_FEEDBACK, "PLAN ADVISOR"),
])
def test_starrocks_only_actions_are_refused_on_the_gateway(gateway, kind, statement):
    with pytest.raises(ValueError, match=statement):
        actions.action_sql(recommendation(kind))


def test_optimize_is_not_written_for_starrocks(monkeypatch):
    monkeypatch.setattr(actions, "native_structure", lambda: False)
    with pytest.raises(ValueError, match="LakeSpace statement"):
        actions.action_sql(recommendation(ActionKind.TABLE_OPTIMIZE))


async def test_background_recommendation_is_analyzed_as_the_owner(gateway, monkeypatch):
    from app.modules.query_autopilot.service import AutopilotService

    analyzed: list[str] = []

    async def analyze(statement):
        analyzed.append(statement)
        return SimpleNamespace(error=None, statements=[SimpleNamespace(error=None)])

    session = SimpleNamespace(analyze=analyze, select_database=AsyncMock())
    gateway.session = session
    binding = ActingAs(owner="analyst", role="finance", work="autopilot:recommend-c",
                       enrollment_id="e", enrollment_revision=1, security_context_version=1)
    monkeypatch.setattr(runtime.AuthorizedSQL, "job_binding", AsyncMock(return_value=binding))
    monkeypatch.setattr(runtime, "validate_policy_revision", AsyncMock())
    executor = DelegateExecutor(None, impersonation_user="svc_task",
                                impersonation_password="worker-secret",
                                impersonation_role="task_worker")
    repo = MemoryRepository()
    service = AutopilotService(repo, sql=runtime.AuthorizedSQL(executor), payloads=Payloads(),
                               client=object())
    candidate = recommendation(ActionKind.TABLE_OPTIMIZE)

    outcome = await service.check_recommendation(candidate)

    assert outcome["state"] == "COMPLETED" and outcome["reason"] == "recommendation_analyzed"
    assert analyzed == ['ALTER TABLE "retail"."public"."orders" OPTIMIZE']
    # The worker's service principal under its own role, acting as the owner
    # for this job; never the caller's sign-in or an administrative session.
    assert gateway.services == [
        ("svc_task", "task_worker_impersonation", "task_worker", binding)]
    session.select_database.assert_awaited_once_with("retail")


async def test_a_refused_recommendation_is_blocked(gateway, monkeypatch):
    from app.modules.query_autopilot.service import AutopilotService

    async def analyze(statement):
        return SimpleNamespace(error=None, statements=[SimpleNamespace(error="not owner")])

    gateway.session = SimpleNamespace(analyze=analyze, select_database=AsyncMock())
    binding = ActingAs(owner="analyst", role="finance", work="autopilot:recommend-c",
                       enrollment_id="e", enrollment_revision=1, security_context_version=1)
    monkeypatch.setattr(runtime.AuthorizedSQL, "job_binding", AsyncMock(return_value=binding))
    monkeypatch.setattr(runtime, "validate_policy_revision", AsyncMock())
    executor = DelegateExecutor(None, impersonation_user="svc_task",
                                impersonation_password="worker-secret",
                                impersonation_role="task_worker")
    repo = MemoryRepository()
    service = AutopilotService(repo, sql=runtime.AuthorizedSQL(executor), payloads=Payloads(),
                               client=object())
    candidate = recommendation(ActionKind.SORT_KEY, columns=["region"])

    outcome = await service.check_recommendation(candidate)

    assert outcome == {"state": "BLOCKED", "reason": "action_unsupported_by_native_engine"}
    stored = await repo.get("opportunities", candidate.id)
    assert stored["state"] == "BLOCKED"


async def test_detected_compaction_is_proposed_and_queued_for_analysis(gateway, monkeypatch):
    from app.modules.query_autopilot import service as module
    from app.modules.query_autopilot.service import AutopilotService

    monkeypatch.setattr(module.session_store, "get", AsyncMock(return_value=None))
    _, enrollment, policy = fixtures()
    enrollment = enrollment.model_copy(
        update={"table_mapping": {"public.orders": "snapshot.orders"}})
    repo = MemoryRepository()
    await repo.put("enrollments", enrollment.id, enrollment.model_dump(mode="json"))
    await repo.put("policies", "default", policy.model_dump(mode="json"))
    await repo.put("evidence", "table", {"id": "table", "family_id": "f",
                                         "cohort_id": enrollment.scope.cohort_id})
    await repo.put("families", "family", {
        "id": "family", "family_id": "f", "cohort_id": enrollment.scope.cohort_id,
        "tables": ["public.orders"],
        "findings": [
            {"detector": "table_compaction", "evidence_ids": ["table"]},
            # Trialled as a sandbox dynamic table: an experiment is queued.
            {"detector": "materialized_view", "evidence_ids": ["table"]},
        ],
    }, cohort_id=enrollment.scope.cohort_id)
    service = AutopilotService(repo, sql=_SQL({}), payloads=Payloads(), client=object())

    await service.propose_detected()

    proposed = [v for (kind, _), v in repo.records.items() if kind == "opportunities"]
    assert [row["kind"] for row in proposed] == ["TABLE_OPTIMIZE", "MATERIALIZED_VIEW"]
    assert all(row["targets"] == ["public.orders"] for row in proposed)
    jobs = [v for (kind, _), v in repo.records.items() if kind == "jobs"]
    assert [(job["kind"], job["candidate_id"]) for job in jobs
            if job.get("kind") in {"recommend", "experiment"}] == [
        ("recommend", proposed[0]["id"]), ("experiment", proposed[1]["id"])]
