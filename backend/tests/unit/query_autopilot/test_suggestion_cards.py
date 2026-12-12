"""The Autopilot tab's suggestion cards (frame 51c): state filter and counts,
figures from the family record, and sending a suggestion to its owner."""

from __future__ import annotations

from contextlib import contextmanager
from datetime import UTC, datetime
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from psycopg.pq import TransactionStatus

from app.core.deps import get_current_user
from app.modules.access_control.security_context import SecurityContext
from app.modules.query_autopilot import router as routes
from app.modules.query_autopilot import service as service_module
from app.modules.query_autopilot.guidance import suggestion_title
from app.modules.query_autopilot.metadata_repository import AutopilotMetadataRepository
from app.modules.query_autopilot.models import Scope, digest
from app.modules.query_autopilot.service import (
    AutopilotService,
    Conflict,
    NotFound,
    experiment_summary,
    family_key,
    family_summary,
    public_record,
)
from app.modules.query_autopilot.statistics import Distribution, Window, compare_baseline

ADMIN = {"username": "root-admin", "active_role": "accountadmin", "roles": ["accountadmin"],
         "security_context_version": 4, "session_id": "s-1"}
OPS = {**ADMIN, "username": "ops", "active_role": "OPS_ADMIN", "roles": ["OPS_ADMIN"]}
SCOPE = {"principal": "priya", "active_role": "ANALYST", "security_context_version": 3,
         "catalog": "default_catalog", "database": "sales", "policy_revision": None,
         "settings_hash": ""}
SENT_AT = datetime(2026, 12, 12, 9, 30, tzinfo=UTC)


def suggestion(identifier="cand-1", **changes):
    return {"id": identifier, "version": 2, "family_id": "fam-1", "scope": SCOPE,
            "kind": "APPLICATION_SQL", "targets": ["sales.orders"], "state": "BLOCKED",
            "experiment_id": None, **changes}


# ── Store: one state or several, and counts per state ─────────────────────


class _Cursor:
    def __init__(self, rows):
        self.rows = rows

    async def fetchall(self):
        return self.rows

    async def fetchone(self):
        return self.rows[0] if self.rows else None


class _Info:
    transaction_status = TransactionStatus.INTRANS


class _Connection:
    info = _Info()

    def __init__(self, rows=()):
        self.statements: list[tuple[str, tuple]] = []
        self.rows = list(rows)

    async def execute(self, query, params=()):
        self.statements.append((query, params))
        if "current_setting('lakespace.principal'" in query:
            return _Cursor([{"valid": True}])
        return _Cursor(self.rows)


def store(rows=()):
    connection = _Connection(rows)
    actor = SecurityContext("root-admin", "accountadmin", security_context_version=4)
    return AutopilotMetadataRepository(connection, actor), connection  # type: ignore[arg-type]


async def test_the_store_filters_one_state_or_any_of_several():
    repo, connection = store()
    await repo.page("opportunities", state="BLOCKED", limit=10)
    await repo.page("opportunities", state=["REJECTED"], limit=10)
    await repo.page("opportunities", state=("APPLIED", "SUCCESS"), limit=10)
    pages = [item for item in connection.statements if "query_autopilot_opportunities" in item[0]]
    assert "state=%s" in pages[0][0] and pages[0][1] == ("", "BLOCKED", 10)
    assert "state=ANY(%s)" in pages[1][0] and pages[1][1] == ("", ["REJECTED"], 10)
    assert pages[2][1] == ("", ["APPLIED", "SUCCESS"], 10)


async def test_the_store_counts_per_state_and_reads_many():
    repo, connection = store([{"state": "BLOCKED", "n": 2}, {"state": "REJECTED", "n": 1}])
    assert await repo.count_by_state("opportunities") == {"BLOCKED": 2, "REJECTED": 1}
    assert "GROUP BY state" in connection.statements[-1][0]
    assert await repo.get_many("families", []) == []
    await repo.get_many("families", ["a", "b", "a"])
    assert connection.statements[-1][1] == (["a", "b"],)
    with pytest.raises(ValueError):
        await repo.count_by_state("not_a_collection")


async def test_a_send_names_only_the_suggestion_and_returns_a_recorded_one():
    row = {"id": "h1", "opportunity_id": "cand-1", "operation_id": "op-1"}
    repo, connection = store([row])
    assert await repo.send("cand-1", version=2, operation_id="op-1") == (row, True)
    insert = connection.statements[-1]
    assert "(operation_id,opportunity_id,candidate_version)" in insert[0]
    assert insert[1] == ("op-1", "cand-1", 2)
    other = {**row, "opportunity_id": "cand-2"}

    class Replay(_Connection):
        async def execute(self, query, params=()):
            if query.startswith("INSERT"):
                self.statements.append((query, params))
                return _Cursor([])
            return await super().execute(query, params)

    replay = Replay([other])
    repo = AutopilotMetadataRepository(replay, repo.actor)  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="idempotency_key_reused"):
        await repo.send("cand-1", version=2, operation_id="op-1")
    replay.rows = [row]
    assert await repo.send("cand-1", version=2, operation_id="op-1") == (row, False)
    with pytest.raises(ValueError):
        await repo.send("cand-1", version=0, operation_id="op-1")


# ── Figures from the family record ────────────────────────────────────────


def test_the_family_key_is_the_one_aggregation_writes():
    cohort = Scope.model_validate(SCOPE).cohort_id
    assert family_key(suggestion()) == digest(["fam-1", cohort])
    assert family_key({"id": "x"}) is None
    assert family_key({"family_id": "f", "scope": {"principal": ""}}) is None


def test_the_baseline_keeps_the_median_of_the_same_runs():
    start = datetime(2026, 12, 1, tzinfo=UTC)
    history = []
    for day in range(4):
        distribution = Distribution()
        for value in (100, 120, 140, 900) * 10:
            distribution.add(value)
        history.append(Window(start.replace(day=1 + day), distribution))
    current = Window(start.replace(day=6), Distribution())
    baseline = compare_baseline(current, history)
    assert baseline.historical_count == 160
    assert baseline.historical_p50 is not None
    assert baseline.historical_p50 <= baseline.historical_p95  # type: ignore[operator]


def test_a_card_shows_only_measured_figures():
    record = {
        "canonical": "SELECT region, sum(amount) FROM sales.orders GROUP BY region",
        "classified": True,
        "tables": ["sales.orders"],
        "last_observed_at": "2026-12-12T08:00:00+00:00",
        "baseline": {"historical_count": 1284, "historical_p50": 240.0, "historical_p95": 1900.5,
                     "seasonal": False, "current_count": 12},
        "priority": {"estimated_gain": 0.4},
    }
    assert family_summary(record) == {
        "canonical": record["canonical"],
        "classified": True,
        "tables": ["sales.orders"],
        "runs": 1284,
        "median_ms": 240.0,
        "p95_ms": 1900.5,
        "baseline_window": "14_days",
        "last_observed_at": "2026-12-12T08:00:00+00:00",
    }
    # A family aggregated before the median existed, or without a baseline.
    bare = family_summary({"canonical": None, "baseline": {"historical_count": True}})
    assert (bare["canonical"], bare["runs"], bare["median_ms"], bare["p95_ms"]) == (
        None, None, None, None)
    assert experiment_summary({"result": {"status": "SUCCESS", "improvement": 0.42,
                                          "repetitions": 30}}) == {
        "status": "SUCCESS", "improvement": 0.42, "repetitions": 30}
    assert experiment_summary({"result": {"status": "INCONCLUSIVE", "improvement": None}}) is None


class _Repo:
    def __init__(self, records=None, sends=None):
        self.records = records or {}
        self.sent = sends or {}
        self.send = AsyncMock()
        self.reads: list[tuple[str, list[str]]] = []

    async def get(self, kind, identifier):
        return self.records.get((kind, identifier))

    async def get_many(self, kind, identifiers):
        self.reads.append((kind, list(identifiers)))
        return {key: self.records[kind, key] for key in identifiers
                if (kind, key) in self.records}

    async def sends(self, identifiers):
        return {key: self.sent[key] for key in identifiers if key in self.sent}


async def test_suggestions_carry_their_family_gain_and_send():
    key = family_key(suggestion())
    repo = _Repo(
        {("families", key): {"canonical": "SELECT 1", "baseline": {"historical_count": 9}},
         ("experiments", "exp-1"): {"result": {"status": "SUCCESS", "improvement": 0.3}}},
        {"cand-1": {"recipient": "priya", "sender": "root-admin", "sent_at": SENT_AT,
                    "candidate_version": 2}},
    )
    service = AutopilotService(repo)
    rows = await service.suggestions(
        [suggestion(experiment_id="exp-1"), suggestion("cand-2", family_id="fam-2")])
    assert rows[0]["family"]["canonical"] == "SELECT 1"
    assert rows[0]["family"]["runs"] == 9
    assert rows[0]["experiment_result"]["improvement"] == 0.3
    assert rows[0]["sent"] == {"recipient": "priya", "sent_by": "root-admin",
                               "sent_at": SENT_AT.isoformat(), "candidate_version": 2}
    assert (rows[1]["family"], rows[1]["experiment_result"], rows[1]["sent"]) == (
        None, None, None)
    assert [kind for kind, _ in repo.reads] == ["families", "experiments"]
    # The same redaction as every Autopilot record.
    assert "payload_ref" not in public_record({**rows[0], "family": {"payload_ref": "x"}})["family"]


# ── Sending a suggestion to its owner ─────────────────────────────────────


@pytest.fixture
def audited(monkeypatch):
    calls = []

    async def audit(self, user, action, identifier, *, status="SUCCESS", reason=None):
        calls.append((action, identifier, status, reason))

    @contextmanager
    def acting(_):
        yield

    monkeypatch.setattr(AutopilotService, "audit", audit)
    monkeypatch.setattr(service_module, "acting", acting)
    return calls


async def test_sending_refuses_and_audits_a_missing_changed_or_closed_suggestion(audited):
    repo = _Repo({("opportunities", "cand-1"): suggestion(),
                  ("opportunities", "cand-3"): suggestion("cand-3", state="REJECTED")})
    service = AutopilotService(repo)
    with pytest.raises(NotFound):
        await service.send_to_owner("cand-0", version=1, idempotency_key="k" * 8, user=ADMIN)
    with pytest.raises(Conflict, match="candidate_version_changed"):
        await service.send_to_owner("cand-1", version=1, idempotency_key="k" * 8, user=ADMIN)
    with pytest.raises(Conflict, match="candidate_not_open"):
        await service.send_to_owner("cand-3", version=2, idempotency_key="k" * 8, user=ADMIN)
    assert [(c[0], c[2], c[3]) for c in audited] == [
        ("SEND", "DENIED", "candidate_not_found"),
        ("SEND", "DENIED", "candidate_version_changed"),
        ("SEND", "DENIED", "candidate_not_open")]
    repo.send.assert_not_called()


async def test_sending_records_once_with_an_actor_bound_operation(audited):
    row = {"recipient": "priya", "sender": "root-admin", "sent_at": SENT_AT,
           "candidate_version": 2}
    repo = _Repo({("opportunities", "cand-1"): suggestion()})
    repo.send.return_value = (row, True)
    service = AutopilotService(repo)
    record, created = await service.send_to_owner(
        "cand-1", version=2, idempotency_key="key-12345", user=ADMIN)
    assert created and record["recipient"] == "priya"
    assert record["opportunity_id"] == "cand-1"
    operation = repo.send.call_args.kwargs["operation_id"]
    assert operation == digest(["root-admin", "accountadmin", 4, "send", "key-12345"])
    # Sent already: the recorded send, without a second write.
    repo.sent["cand-1"] = row
    repo.send.reset_mock()
    record, created = await service.send_to_owner(
        "cand-1", version=2, idempotency_key="other-key", user=ADMIN)
    assert not created and record["recipient"] == "priya"
    repo.send.assert_not_called()
    # A reused key for another suggestion is refused and audited.
    repo.sent.clear()
    repo.send.side_effect = ValueError("idempotency_key_reused_with_different_request")
    with pytest.raises(Conflict):
        await service.send_to_owner("cand-1", version=2, idempotency_key="key-12345", user=ADMIN)
    assert audited[-1][2:] == ("DENIED", "idempotency_key_reused_with_different_request")


def test_suggestion_titles_match_the_tab():
    assert suggestion_title("APPLICATION_SQL", ["sales.orders"]) == (
        "Change the query that reads sales.orders")
    assert suggestion_title("MATERIALIZED_VIEW", ["a.b", "c.d", "e.f"]) == (
        "Add a materialized view over a.b and 2 more")
    assert suggestion_title("SOMETHING_NEW", []) == "Something new on its tables"


# ── HTTP: the routes and who may use them ─────────────────────────────────


@pytest.fixture
def api(monkeypatch):
    calls: dict[str, object] = {}

    @contextmanager
    def acting(_):
        yield

    async def page(kind, **filters):
        calls["page"] = (kind, filters)
        return [suggestion()]

    async def get(kind, identifier):
        return suggestion() if identifier == "cand-1" else None

    async def count(kind):
        return 1

    async def count_by_state(kind):
        calls["counts"] = kind
        return {"BLOCKED": 1, "REJECTED": 2}

    async def suggestions(rows):
        return [{**row, "family": {"runs": 3}} for row in rows]

    async def policy():
        return {"mode": "GOVERNED"}

    async def send_to_owner(identifier, **kwargs):
        calls["send"] = (identifier, kwargs)
        if identifier == "cand-0":
            raise NotFound("candidate_not_found")
        if identifier == "cand-closed":
            raise Conflict("candidate_not_open")
        return {"opportunity_id": identifier, "recipient": "priya"}, identifier == "cand-1"

    async def audit(*args, **kwargs):
        calls["audit"] = (args, kwargs)

    repository = type("R", (), {})()
    repository.page, repository.get = page, get
    repository.count, repository.count_by_state = count, count_by_state
    monkeypatch.setattr(routes, "repository", repository)
    monkeypatch.setattr(routes, "acting", acting)
    monkeypatch.setattr(routes, "request_actor", lambda user: user)
    monkeypatch.setattr(routes.service, "suggestions", suggestions)
    monkeypatch.setattr(routes.service, "policy", policy)
    monkeypatch.setattr(routes.service, "send_to_owner", send_to_owner)
    monkeypatch.setattr(routes.service, "audit", audit)
    app = FastAPI()
    app.include_router(routes.router, prefix="/query-autopilot")
    user = {"value": ADMIN}
    app.dependency_overrides[get_current_user] = lambda: user["value"]
    return TestClient(app), calls, user


def test_the_list_takes_repeated_states_and_enriches_suggestions(api):
    client, calls, _ = api
    response = client.get(
        "/query-autopilot/opportunities", params=[("state", "APPLIED"), ("state", "SUCCESS")])
    assert response.status_code == 200
    assert calls["page"][1]["state"] == ["APPLIED", "SUCCESS"]
    assert response.json()["items"][0]["family"] == {"runs": 3}
    assert client.get("/query-autopilot/opportunities").status_code == 200
    assert calls["page"][1]["state"] is None
    assert client.get("/query-autopilot/opportunities", params={"state": "OPEN"}).status_code == 422
    assert client.get("/query-autopilot/opportunities/cand-1").json()["family"] == {"runs": 3}
    assert client.get("/query-autopilot/opportunities/cand-9").status_code == 404


def test_the_overview_counts_suggestions_per_state(api):
    client, calls, _ = api
    body = client.get("/query-autopilot/overview").json()
    assert body["opportunity_states"] == {"BLOCKED": 1, "REJECTED": 2}
    assert calls["counts"] == "opportunities"


def test_send_is_its_own_route_and_needs_an_active_accountadmin(api):
    client, calls, user = api
    body = {"candidate_version": 2, "idempotency_key": "key-12345"}
    response = client.post("/query-autopilot/opportunities/cand-1/send", json=body)
    assert (response.status_code, response.json()["recipient"]) == (201, "priya")
    assert calls["send"] == ("cand-1", {"version": 2, "idempotency_key": "key-12345",
                                        "user": ADMIN})
    assert client.post("/query-autopilot/opportunities/cand-2/send", json=body).status_code == 200
    assert client.post("/query-autopilot/opportunities/cand-0/send", json=body).status_code == 404
    assert client.post(
        "/query-autopilot/opportunities/cand-closed/send", json=body).status_code == 409
    calls.pop("send")
    user["value"] = OPS
    assert client.post("/query-autopilot/opportunities/cand-1/send", json=body).status_code == 403
    assert "send" not in calls
    args, kwargs = calls["audit"]  # type: ignore[misc]
    assert kwargs["status"] == "DENIED"

