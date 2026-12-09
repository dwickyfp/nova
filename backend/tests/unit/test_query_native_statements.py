"""Statements on the LakeSpace engine (W5 R11): the worksheet path asks the
gateway's analysis on the caller's session and runs there, the app grammar is
never used, and the app keeps only user DDL, app tasks and ML."""

from __future__ import annotations

import copy
import json
from contextlib import asynccontextmanager
from pathlib import Path

import pytest

from app.modules.query import native
from app.modules.query.repository import QueryResult
from app.modules.query.service import QueryService
from app.sql_frontend.engine.analysis import parse_analysis
from app.sql_frontend.errors import ConfirmationRequiredError

GOLDEN = (
    Path(__file__).resolve().parents[3]
    / "engine/crates/lakespace-gateway/tests/fixtures/lakespace-analysis-1.json"
)
_PAYLOAD = json.loads(
    json.dumps(json.loads(GOLDEN.read_text())["analysis"])
    .replace("<database>", "lake").replace("<schema>", "public")
)
SELECT, DELETE = _PAYLOAD["statements"]


def _analysis(*statements: dict, error: dict | None = None) -> object:
    payload = copy.deepcopy(_PAYLOAD)
    payload["statements"] = [copy.deepcopy(s) for s in statements]
    if error is not None:
        payload["statements"] = []
        payload["error"] = error
    return parse_analysis(payload)


def _kind(statement: dict, kind: str, **changes) -> dict:
    s = copy.deepcopy(statement)
    s.update(kind=kind, **changes)
    return s


class _Session:
    def __init__(self, answers: dict[str, object]) -> None:
        self.answers = answers
        self.analyzed: list[tuple[str, bool]] = []
        self.executed: list[str] = []

    async def analyze(self, sql, *, bind=False, names=None):
        self.analyzed.append((sql, bind))
        return self.answers[sql]

    async def execute(self, sql, *, role, database, max_rows, row_sink=None, parameters=None):
        self.executed.append(sql)
        return QueryResult(columns=["v"], rows=[[1]], row_count=1)


class _Engine:
    analyzes_statements = True
    analyzes_autopilot = False
    binds_dataset_queries = False

    def __init__(self, session: _Session) -> None:
        self.session = session
        self.opened = 0

    def connect_as_caller(self, principal, password, *, identity=None, database=None, **_):
        engine = self

        @asynccontextmanager
        async def opened():
            engine.opened += 1
            yield engine.session

        return opened()


@pytest.fixture
def audits(monkeypatch):
    rows: list[dict] = []

    async def audit(**kwargs):
        rows.append(kwargs)
        return "id"

    monkeypatch.setattr(native, "write_audit_log", audit)
    monkeypatch.setattr("app.modules.query.service.write_audit_log", audit)
    return rows


@pytest.fixture
def no_app_grammar(monkeypatch):
    def refuse(*args, **kwargs):
        raise AssertionError("the app grammar parsed a statement on the LakeSpace engine")

    # The app has no grammar (W5 R11); the service's async parse entry must
    # not come back either.
    monkeypatch.setattr("app.modules.query.service.parse_statement_async", refuse,
                        raising=False)


def _service(monkeypatch, session: _Session) -> tuple[QueryService, _Engine]:
    engine = _Engine(session)
    monkeypatch.setattr("app.sql_frontend.engine.current_engine", lambda: engine)
    monkeypatch.setattr("app.sql_frontend.engine.selection.current_engine", lambda: engine)
    service = QueryService()
    service._frontend = lambda *a, **k: (_ for _ in ()).throw(AssertionError("app parse"))
    return service, engine


def _run(service: QueryService, sql: str, **kwargs):
    return service.execute(
        sql, "alice", "", database="lake", role="analyst", session_id="s1",
        max_rows=100, **kwargs,
    )


async def test_a_query_runs_on_the_callers_session_after_bound_analysis(
    monkeypatch, audits, no_app_grammar,
) -> None:
    sql = "select v from t where v > 1"
    session = _Session({sql: _analysis(SELECT)})
    service, engine = _service(monkeypatch, session)
    result = await _run(service, sql)
    assert result.error is None and result.rows == [[1]]
    assert (result.statement_kind, result.destructive) == ("query", False)
    assert session.analyzed == [(sql, True)] and session.executed == [sql]
    assert [a["status"] for a in audits] == ["SUCCESS"]


async def test_explain_runs_on_the_callers_session_without_the_app_grammar(
    monkeypatch, audits, no_app_grammar,
) -> None:
    sql = "EXPLAIN delete from t"
    session = _Session({sql: _analysis(_kind(SELECT, "explain"))})
    service, _ = _service(monkeypatch, session)
    result = await service.explain(
        "delete from t", "alice", "", database="lake", role="analyst",
    )
    assert result.error is None and session.executed == [sql]
    assert result.original_sql == "delete from t"


async def test_a_destructive_statement_asks_first_and_runs_when_confirmed(
    monkeypatch, audits, no_app_grammar,
) -> None:
    sql = "delete from t"
    session = _Session({sql: _analysis(DELETE)})
    service, _ = _service(monkeypatch, session)
    with pytest.raises(ConfirmationRequiredError):
        await _run(service, sql)
    assert session.executed == []
    assert audits[-1]["status"] == "CONFIRMATION_REQUIRED"
    result = await _run(service, sql, confirm_destructive=True)
    assert result.destructive and session.executed == [sql]


async def test_an_engine_refusal_is_a_failed_result_that_never_runs(
    monkeypatch, audits, no_app_grammar,
) -> None:
    sql = "selec 1"
    session = _Session({sql: _analysis(error={
        "code": "LAKESPACE_SYNTAX_ERROR", "sqlstate": "42601", "message": "expected a statement",
    })})
    service, _ = _service(monkeypatch, session)
    result = await _run(service, sql)
    assert result.error == "expected a statement"
    assert result.error_code == "lakespace_syntax_error"
    assert session.executed == [] and audits[-1]["status"] == "ERROR"


#: The gateway's binding refusal (NSQL-VAL-008): a table the role may not use
#: reads exactly as a missing one, so the refusal does not reveal it exists.
_NOT_FOUND = {
    "code": "LAKESPACE_OBJECT_NOT_FOUND", "sqlstate": "42S02",
    "message": "an object the statement names does not exist or the active role may not use it",
}


async def test_a_role_without_a_grant_is_refused_at_binding_and_audited(
    monkeypatch, audits, no_app_grammar,
) -> None:
    sql = "SELECT name FROM lake.public.emp"
    session = _Session({sql: _analysis(dict(SELECT, error=_NOT_FOUND))})
    service, engine = _service(monkeypatch, session)
    result = await service.execute(
        sql, "bob", "", database="lake", role="reader", session_id="s1", max_rows=100,
    )
    # Refused before anything runs: no rows, the bound analysis was asked as bob.
    assert result.error == _NOT_FOUND["message"]
    assert result.error_code == "lakespace_object_not_found"
    assert (result.columns, result.rows) == ([], [])
    assert session.analyzed == [(sql, True)] and session.executed == []
    assert engine.opened == 1
    # One failed audit row under the caller and the role, with the refusal.
    assert len(audits) == 1
    row = audits[0]
    assert (row["user_name"], row["active_role"], row["status"]) == ("bob", "reader", "ERROR")
    assert row["error_message"] == _NOT_FOUND["message"]
    assert row["sql_text"] == sql and row["rows_affected"] is None


async def test_writing_to_a_stage_needs_the_export_context(
    monkeypatch, audits, no_app_grammar,
) -> None:
    sql = "insert into landing select * from t"
    unload = _kind(SELECT, "copy into", objects=[
        {"kind": "stage", "written": "out", "name": ["lake", "public", "out"], "access": "write"},
    ])
    session = _Session({sql: _analysis(unload)})
    service, _ = _service(monkeypatch, session)
    with pytest.raises(Exception, match="Writing to a stage"):
        await _run(service, sql)
    assert session.executed == []


async def test_user_ddl_goes_to_the_user_store(monkeypatch, audits, no_app_grammar) -> None:
    sql = "CREATE USER bob DEFAULT_ROLE = analyst"
    create = _kind(SELECT, "create user", detail={"user": {
        "action": "create", "name": "bob", "or_replace": False, "if_not_exists": False,
        "properties": {"DEFAULT_ROLE": "analyst"},
    }})
    session = _Session({sql: _analysis(create)})
    service, _ = _service(monkeypatch, session)
    applied = []

    async def apply(statement, actor):
        applied.append((statement.name, actor.principal, actor.active_role))
        return "User bob created; set a password on the Users page"

    monkeypatch.setattr("app.modules.auth.user_ddl.apply_user_statement", apply)
    result = await _run(service, sql)
    assert applied == [("bob", "alice", "analyst")]
    assert result.rows == [["User bob created; set a password on the Users page"]]
    assert session.executed == []
    assert audits[-1]["event_type"] == "USER"


async def test_a_python_task_goes_to_the_app_scheduler_without_the_app_grammar(
    monkeypatch, audits, no_app_grammar,
) -> None:
    sql = "CREATE TASK t LANGUAGE = PYTHON AS $$print(1)$$"
    task = _kind(SELECT, "create task", detail={"task": {
        "name": "t", "or_replace": False, "if_not_exists": False, "after": [], "when": None,
        "properties": {"LANGUAGE": "PYTHON"}, "language": "python", "body": ["print(1)"],
    }})
    session = _Session({sql: _analysis(task)})
    service, _ = _service(monkeypatch, session)
    applied = []

    async def apply(item, *, user, session_id, database, schema):
        applied.append((item.task.name, user["username"], user["active_role"], database))
        return "Task etl.default.t saved"

    async def pipeline(**kwargs):
        raise AssertionError("the app statement pipeline is not used")

    monkeypatch.setattr(
        "app.modules.task_orchestration.gateway_ddl.apply_task_statement", apply,
    )
    monkeypatch.setattr(service, "_execute_planned", pipeline, raising=False)
    result = await _run(service, sql)
    assert applied and applied[0][0] == "t"
    assert result.rows == [["Task etl.default.t saved"]] and result.error is None
    assert session.executed == []


async def test_a_sql_task_after_a_gateway_task_runs_on_the_gateway(
    monkeypatch, audits, no_app_grammar,
) -> None:
    sql = "CREATE TASK t2 AFTER t1 AS INSERT INTO a SELECT 1"
    task = _kind(SELECT, "create task", detail={"task": {
        "name": "t2", "or_replace": False, "if_not_exists": False, "after": ["t1"],
        "when": None, "properties": {}, "language": "sql", "body": ["INSERT INTO a SELECT 1"],
    }})
    session = _Session({sql: _analysis(task)})
    service, _ = _service(monkeypatch, session)

    async def find_task(name, database, schema):
        return None

    monkeypatch.setattr(
        "app.modules.task_orchestration.repository.task_orchestration_repository.find_task",
        find_task,
    )
    await _run(service, sql)
    assert session.executed == [sql]


async def test_create_model_trains_in_the_app_from_the_analysis(
    monkeypatch, audits, no_app_grammar,
) -> None:
    sql = "CREATE MODEL churn TYPE = CLASSIFICATION TARGET = churned AS SELECT * FROM c"
    create = _kind(SELECT, "create model", detail={"model": {
        "name": "churn", "or_replace": False, "if_not_exists": False,
        "properties": {"TYPE": "CLASSIFICATION", "TARGET": "churned"},
        "query": "SELECT * FROM c",
    }})
    session = _Session({sql: _analysis(create)})
    service, _ = _service(monkeypatch, session)
    trained = []

    async def train(model, *, security, session_id, database, schema, tenant):
        trained.append((model.name, model.query, security.principal, database))
        return ["model_name", "version"], [["churn", 1]], "trained"

    async def pipeline(**kwargs):
        raise AssertionError("the app statement pipeline is not used")

    monkeypatch.setattr("app.modules.ml_engine.gateway_models.train_from_analysis", train)
    monkeypatch.setattr(service, "_execute_planned", pipeline, raising=False)
    result = await _run(service, sql)
    assert trained and trained[0][:2] == ("churn", "SELECT * FROM c")
    assert result.rows == [["churn", 1]] and result.error is None
    assert result.statement_kind == "create model"
    assert session.executed == []


async def test_a_model_the_app_cannot_train_is_a_failed_result(
    monkeypatch, audits, no_app_grammar,
) -> None:
    sql = "CREATE MODEL m TYPE = REGRESSION AS SELECT 1"
    create = _kind(SELECT, "create model", detail={"model": {
        "name": "m", "properties": {"TYPE": "REGRESSION"}, "query": "SELECT 1",
    }})
    session = _Session({sql: _analysis(create)})
    service, _ = _service(monkeypatch, session)
    result = await _run(service, sql)
    assert result.error == "CREATE MODEL TYPE = REGRESSION needs TARGET"
    assert result.error_code == "model_statement_refused"
    assert session.executed == []


async def test_the_apps_ml_syntax_is_refused_with_the_lakespace_forms(
    monkeypatch, audits,
) -> None:
    assert native.is_ml_statement("SELECT ML_PREDICT('m', a) FROM t")
    assert native.is_ml_statement("  create ml_model m TYPE = REGRESSION AS SELECT 1")
    assert not native.is_ml_statement("SELECT 'ML_PREDICT(' AS x -- ML_FORECAST(\n")
    assert not native.is_ml_statement("SELECT * FROM TABLE(PREDICT(MODEL => m, INPUT => (t)))")
    session = _Session({})
    service, _ = _service(monkeypatch, session)

    async def planned(**kwargs):
        raise AssertionError("the app statement pipeline is not used")

    monkeypatch.setattr(service, "_execute_planned", planned, raising=False)
    result = await _run(service, "SELECT ML_PREDICT('m', a) FROM t")
    assert result.error_code == "feature_unsupported"
    assert "TABLE(PREDICT(MODEL => name, INPUT => (query)))" in result.error
    assert "CREATE MODEL name TYPE" in result.error
    assert session.analyzed == [] and session.executed == []


async def test_a_script_is_checked_whole_then_runs_on_one_session(
    monkeypatch, audits, no_app_grammar,
) -> None:
    use, select, delete = "use database lake", "select v from t where v > 1", "delete from t"
    session = _Session({
        use: _analysis(_kind(SELECT, "use", effects={**SELECT["effects"], "reads_data": False},
                             read_only=False, objects=[], session_state=True)),
        select: _analysis(SELECT),
        delete: _analysis(DELETE),
    })
    service, engine = _service(monkeypatch, session)
    refused = await service.execute_statements(
        f"{use}; {select}; {delete}", "alice", "", database="lake", role="analyst",
        session_id="s1", max_rows=10,
    )
    assert refused[0].needs_confirmation or refused[0].error_code == "confirmation_required"
    assert session.executed == []
    ran = await service.execute_statements(
        f"{use}; {select}", "alice", "", database="lake", role="analyst",
        session_id="s1", max_rows=10,
    )
    assert [r.error for r in ran] == [None, None]
    assert session.executed == [use, select]
    assert engine.opened == 2, "one session per script"


async def test_a_system_procedure_is_answered_by_the_app_as_the_caller(
    monkeypatch, audits, no_app_grammar,
) -> None:
    sql = "CALL SYSTEM$READ_OSSIE_YAML_FROM_SEMANTIC_VIEW('sales.public.orders_model')"
    call = _kind(SELECT, "call", detail={"procedure": {
        "name": "SYSTEM$READ_OSSIE_YAML_FROM_SEMANTIC_VIEW",
        "arguments": ["sales.public.orders_model"],
    }})
    session = _Session({sql: _analysis(call)})
    service, _ = _service(monkeypatch, session)
    asked = []

    async def run(procedure, *, security, session_id):
        asked.append((procedure.name, procedure.arguments, security.principal))
        return ["ossie_yaml"], [["version: 0.1.1\n"]]

    monkeypatch.setattr("app.modules.intelligence.ossie_procedures.run_procedure", run)
    result = await _run(service, sql)
    assert asked and asked[0][:2] == (
        "SYSTEM$READ_OSSIE_YAML_FROM_SEMANTIC_VIEW", ("sales.public.orders_model",))
    assert result.columns == ["ossie_yaml"] and result.rows == [["version: 0.1.1\n"]]
    assert result.statement_kind == "call"
    assert session.executed == []


async def test_a_refused_procedure_is_a_failed_result_naming_the_yaml_path(
    monkeypatch, audits, no_app_grammar,
) -> None:
    from app.modules.intelligence.ossie_procedures import ProcedureRefused

    sql = "CALL SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML('sales.public', 'x')"
    call = _kind(SELECT, "call", detail={"procedure": {
        "name": "SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML",
        "arguments": ["sales.public", "x"],
    }})
    session = _Session({sql: _analysis(call)})
    service, _ = _service(monkeypatch, session)

    async def run(procedure, *, security, session_id):
        raise ProcedureRefused("version: 'version' is required")

    monkeypatch.setattr("app.modules.intelligence.ossie_procedures.run_procedure", run)
    result = await _run(service, sql)
    assert result.error == "version: 'version' is required"
    assert result.error_code == "procedure_refused"
    assert session.executed == []
