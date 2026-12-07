"""The engine's record of a worksheet statement on ``POST /query/execute`` (#503).

On the LakeSpace engine the router reads ``DESCRIBE QUERY '<id>'`` after the
statements ran, in the caller's own gateway session under the active role, and
returns it as ``statistics``. On StarRocks, or whenever the record cannot be
read, ``statistics`` is None and the statement's own result is unchanged.
"""

import asyncio
import sys
from contextlib import asynccontextmanager
from datetime import UTC, datetime

import pytest

from app.core.exceptions import StarRocksError
from app.modules.query.repository import QueryResult

QUERY_ID = "0193a3c0-0000-7000-8000-000000000001"
OTHER_ID = "0193a3c0-0000-7000-8000-000000000002"
STARTED = datetime(2026, 12, 5, 5, 30, tzinfo=UTC)
FINISHED = datetime(2026, 12, 5, 5, 30, 2, tzinfo=UTC)
COLUMNS = [
    "query_id", "user_name", "role_name", "pool", "kind", "state", "error_code", "reason",
    "started_at", "finished_at", "rows_scanned", "bytes_read", "estimated_rows",
    "peak_memory_bytes",
]


def _row(query_id):
    return [query_id, "analyst", "analyst", "interactive", "read", "succeeded", None, None,
            STARTED, FINISHED, 4_900_000, 312_000_000, 5_000_000, 64_000_000]


class FakeGateway:
    """A gateway session that shows the caller's statements only."""

    def __init__(self, *, visible=(QUERY_ID,), fail=None, delay=0.0):
        self.visible = set(visible)
        self.fail = fail
        self.delay = delay
        self.calls: list[tuple[str, str, str | None]] = []
        self.name = "nova"

    def connect_as_caller(self, principal, password, *, identity=None):
        gateway = self

        @asynccontextmanager
        async def opened():
            if gateway.fail is not None:
                raise gateway.fail

            class Session:
                async def execute(self, sql, role=None):
                    gateway.calls.append((principal, sql, role))
                    if gateway.delay:
                        await asyncio.sleep(gateway.delay)
                    query_id = sql.split("'")[1]
                    if query_id not in gateway.visible:
                        raise StarRocksError("query not found")
                    return QueryResult(columns=COLUMNS, rows=[_row(query_id)], row_count=1)

            yield Session()

        return opened()


USER = {
    "username": "analyst", "session_id": "s", "roles": ["analyst"], "assigned_roles": ["analyst"],
    "active_role": "analyst", "encrypted_password": "enc", "security_context_version": 3,
}


def _use_gateway(monkeypatch, engine):
    """The gateway module sees ``engine``; the statement itself runs as before."""
    from app.modules.monitoring import gateway as gateway_module

    monkeypatch.setattr(gateway_module, "on_nova", lambda: engine.name == "nova")
    monkeypatch.setattr(
        gateway_module,
        "_session",
        lambda actor: engine.connect_as_caller(actor.principal, "", identity=actor),
    )


@pytest.fixture
def run(monkeypatch):
    def _run(*, engine, query_ids=(QUERY_ID,), sql="SELECT 1"):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient

        import app.modules.query.service as service_module
        from app.core import deps as deps_module
        from app.core.exceptions import register_exception_handlers
        from app.modules.query.router import router as query_router
        from app.modules.query.service import query_service
        from app.modules.query_autopilot.telemetry import EXECUTION

        class Repo:
            async def execute_as_user(self, sql, **kwargs):
                EXECUTION.get().query_ids.extend(query_ids)
                return QueryResult(columns=["X"], rows=[[1]], row_count=1, executed_sql=sql)

        async def stage_refs(parsed, **kwargs):
            return parsed, {}

        async def csv_params(parsed, stage_configs):
            return {}, None

        async def no_audit(**kwargs):
            return None

        async def current_user():
            return dict(USER)

        _use_gateway(monkeypatch, engine)
        monkeypatch.setattr(query_service, "_repo", Repo())
        monkeypatch.setattr(query_service, "_resolve_stage_refs", stage_refs)
        monkeypatch.setattr(query_service, "_detect_csv_params", csv_params)
        monkeypatch.setattr(service_module, "session_password", lambda value: "pw")
        monkeypatch.setattr(service_module, "write_audit_log", no_audit)
        app = FastAPI()
        register_exception_handlers(app)
        app.include_router(query_router, prefix="/api/v1/query")
        app.dependency_overrides[deps_module.get_current_user] = current_user
        with TestClient(app) as client:
            response = client.post("/api/v1/query/execute", json={"sql": sql})
        assert response.status_code == 200
        return response.json()

    return _run


def test_on_nova_the_statement_carries_its_engine_record_read_as_the_caller(run):
    gateway = FakeGateway()
    body = run(engine=gateway)[0]
    assert body["success"] is True
    assert body["engine_query_ids"] == [QUERY_ID]
    assert body["statistics"] == {
        "rows_scanned": 4_900_000, "bytes_read": 312_000_000, "estimated_rows": 5_000_000,
        "peak_memory_bytes": 64_000_000, "pool": "interactive", "kind": "read",
        "state": "succeeded", "started_at": STARTED.isoformat(),
        "finished_at": FINISHED.isoformat(),
        # Today's engine reports no evaluations: not reported, not zero.
        "function_calls": None,
    }
    # The caller's own session and active role; never another identity.
    assert gateway.calls == [("analyst", f"DESCRIBE QUERY '{QUERY_ID}'", "analyst")]


def test_function_calls_pass_through_when_the_engine_reports_them(run, monkeypatch):
    # The optional engine contract: a `function_calls` column on DESCRIBE QUERY.
    monkeypatch.setattr(
        sys.modules[__name__], "COLUMNS", [*COLUMNS, "function_calls"], raising=True
    )
    original = _row

    def with_calls(query_id):
        return [*original(query_id), '{"sales_db.net_revenue": 4100}']

    monkeypatch.setattr(sys.modules[__name__], "_row", with_calls)
    body = run(engine=FakeGateway())[0]
    assert body["statistics"]["function_calls"] == {"sales_db.net_revenue": 4100}


def test_on_starrocks_no_record_is_read(run):
    class StarRocks(FakeGateway):
        def __init__(self):
            super().__init__()
            self.name = "starrocks"

    engine = StarRocks()
    body = run(engine=engine)[0]
    assert body["statistics"] is None
    assert engine.calls == []


@pytest.mark.parametrize(
    "gateway",
    [
        FakeGateway(visible=()),  # the gateway does not show the statement
        FakeGateway(fail=StarRocksError("gateway unavailable")),
        FakeGateway(fail=RuntimeError("connection reset")),
    ],
    ids=["not-visible", "refused", "broken"],
)
def test_a_record_that_cannot_be_read_leaves_the_statement_as_it_ran(run, gateway):
    body = run(engine=gateway)[0]
    assert body["success"] is True
    assert body["rows"] == [[1]]
    assert body["statistics"] is None


def test_without_an_engine_query_id_nothing_is_read(run):
    gateway = FakeGateway()
    body = run(engine=gateway, query_ids=())[0]
    assert body["statistics"] is None
    assert gateway.calls == []


async def test_malformed_ids_never_reach_sql_and_a_slow_read_gives_up(monkeypatch):
    from app.modules.access_control.security_context import SecurityContext
    from app.modules.monitoring import gateway as gateway_module

    actor = SecurityContext.from_session(dict(USER))
    engine = FakeGateway(visible=(QUERY_ID, OTHER_ID))
    _use_gateway(monkeypatch, engine)
    found = await gateway_module.statement_statistics(
        actor, ["x'; DROP TABLE t; --", QUERY_ID, QUERY_ID, OTHER_ID]
    )
    assert set(found) == {QUERY_ID, OTHER_ID}
    assert [sql for _, sql, _ in engine.calls] == [
        f"DESCRIBE QUERY '{QUERY_ID}'", f"DESCRIBE QUERY '{OTHER_ID}'"
    ]

    slow = FakeGateway(delay=5.0)
    _use_gateway(monkeypatch, slow)
    monkeypatch.setattr(gateway_module, "_STATISTICS_TIMEOUT_S", 0.05)
    assert await gateway_module.statement_statistics(actor, [QUERY_ID]) == {}
