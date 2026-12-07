"""Column references and literal-free audit text from the gateway (W5 R11).

An agent's ``table_query`` binding check reads the columns a query uses per
table, and the functions it calls by their canonical names, from
``AnalyzeStatements`` with ``bind`` and ``references``, and the
Audit screen's statement display reads ``AnalyzeAuditText`` as the syntax
analysis service. On the LakeSpace engine neither reaches the app's grammar.
"""

from __future__ import annotations

import json
from contextlib import asynccontextmanager
from types import SimpleNamespace

import pytest

from app.modules.agents.tools import table_query
from app.modules.monitoring import audit_projection
from app.sql_frontend.analysis.effects import PlanEffects
from app.sql_frontend.engine import syntax
from app.sql_frontend.engine.analysis import (
    FORMAT,
    AnalysisError,
    AnalysisFormatError,
    AnalyzedStatement,
    StatementAnalysis,
    TableReferences,
    analysis_request,
    parse_analysis,
)
from app.sql_frontend.engine.audit_text import (
    ACTION as AUDIT_TEXT_ACTION,
)
from app.sql_frontend.engine.audit_text import (
    FORMAT as AUDIT_TEXT_FORMAT,
)
from app.sql_frontend.engine.audit_text import (
    MAX_BODY_BYTES,
    MAX_STATEMENTS,
    audit_text_request,
    parse_audit_text,
)
from app.sql_frontend.engine.gateway import GatewaySession
from app.sql_frontend.errors import SemanticError
from app.sql_frontend.read_queries import (
    _ENGINE_NAMES,
    _READ_FUNCTIONS,
    ENGINE_DATE_FUNCTIONS,
    ENGINE_READ_FUNCTIONS,
    engine_functions_refused,
)

USER = {
    "username": "alice",
    "active_role": "analyst",
    "assigned_roles": ["analyst"],
    "roles": ["analyst"],
    "default_role": "analyst",
    "session_id": "s",
    "security_context_version": 1,
}
BINDINGS = {"sales.orders": frozenset({"id", "amount", "region"}),
            "sales.customers": frozenset({"id", "name"})}


# ── The client contract ──────────────────────────────────────────────


def test_references_are_asked_only_with_bind() -> None:
    assert "references" not in analysis_request("select 1", bind=True)
    assert analysis_request("select 1", bind=True, references=True)["references"] is True
    with pytest.raises(ValueError):
        analysis_request("select 1", references=True)


def _statement_json(**extra) -> dict:
    return {
        "index": 0, "span": {"start": 0, "end": 8, "line": 1, "column": 1}, "kind": "query",
        "effects": {name: name == "reads_data" for name in (
            "reads_data", "writes_data", "deletes_rows", "changes_schema", "changes_security",
            "external_io", "writes_metadata", "updates_rows", "replaces_data", "drops_objects",
            "exports_data")},
        "read_only": True, "transaction_control": False, "session_state": False,
        "allowed_in_transaction": True, "carries_secret": False, "objects": [],
        "parameters": {"positional": 0, "named": []}, **extra,
    }


def test_references_and_their_refusal_are_read() -> None:
    payload = {"format": FORMAT, "database": "sales", "schema": "public", "statements": [
        _statement_json(references=[
            {"table": "sales.public.orders", "columns": ["amount", "region"]}]),
        _statement_json(references_error={
            "code": "LAKESPACE_FEATURE_UNSUPPORTED", "sqlstate": "0A000",
            "message": "column references over a view"}),
    ]}
    first, second = parse_analysis(payload).statements
    assert first.references == (TableReferences("sales.public.orders", ("amount", "region")),)
    assert first.references_error is None
    assert second.references is None
    assert second.references_error.message == "column references over a view"
    with pytest.raises(AnalysisFormatError):
        parse_analysis({**payload, "statements": [_statement_json(references=[{"table": 1}])]})


def test_functions_and_their_refusal_are_read() -> None:
    payload = {"format": FORMAT, "database": "sales", "schema": "public", "statements": [
        _statement_json(references=[], functions=["character_length", "sum"]),
        _statement_json(references=[], functions_error={
            "code": "LAKESPACE_FEATURE_UNSUPPORTED", "sqlstate": "0A000",
            "message": "the functions are not reported for a query with a table function"}),
        _statement_json(references=[]),
    ]}
    first, second, third = parse_analysis(payload).statements
    assert first.functions == ("character_length", "sum")
    assert first.functions_error is None
    assert second.functions is None
    assert second.functions_error.message.endswith("with a table function")
    assert third.functions is None and third.functions_error is None
    with pytest.raises(AnalysisFormatError):
        parse_analysis({**payload, "statements": [_statement_json(functions=["sum", 1])]})
    with pytest.raises(AnalysisFormatError):
        parse_analysis({**payload, "statements": [_statement_json(functions="sum")]})


def test_the_approved_functions_are_mapped_to_the_engines_canonical_names() -> None:
    # Every renamed spelling is one the approved list holds.
    assert set(_ENGINE_NAMES) <= _READ_FUNCTIONS
    # An alias names the function it stands for; the alias itself is not reported.
    for written, canonical in [("length", "character_length"), ("char_length", "character_length"),
                               ("substring", "substr"), ("trim", "btrim"), ("ifnull", "coalesce"),
                               ("year", "date_part"), ("date_add", "lakespace$date_add"),
                               ("truncate", "trunc"), ("sign", "signum")]:
        assert canonical in ENGINE_READ_FUNCTIONS, written
    for alias in ("length", "char_length", "substring", "trim", "ifnull", "year", "truncate"):
        assert alias not in ENGINE_READ_FUNCTIONS
    # Names LakeSpace has no function for, and CAST syntax, approve nothing.
    for absent in ("cast", "date_sub", "monthname", "concat_ws"):
        assert absent not in ENGINE_READ_FUNCTIONS
    # Spellings the engine keeps approve themselves.
    assert {"abs", "sum", "count", "upper", "concat", "round"} <= ENGINE_READ_FUNCTIONS
    # Every date function the zone helpers may come with is itself approved.
    assert len(ENGINE_DATE_FUNCTIONS) == 8


def test_read_only_window_functions_are_approved_and_unnest_is_not() -> None:
    windows = ["row_number", "rank", "dense_rank", "percent_rank", "cume_dist", "ntile",
               "lag", "lead", "first_value", "last_value", "nth_value"]
    assert engine_functions_refused(windows) == ()
    # An approved aggregate used as a window reports its own name.
    assert engine_functions_refused(["sum", "avg", "row_number"]) == ()
    assert engine_functions_refused(["row_number", "unnest"]) == ("unnest",)


def test_zone_helpers_are_approved_only_with_an_approved_date_function() -> None:
    helpers = ["lakespace$from_local", "lakespace$to_local"]
    for date in ("date_trunc", "date_part", "to_char", "lakespace$date_add"):
        assert engine_functions_refused([date, *helpers]) == (), date
    # Without a date function, or with only an aggregate, they are refused.
    assert engine_functions_refused(helpers) == tuple(helpers)
    assert engine_functions_refused(["sum", "lakespace$to_local"]) == ("lakespace$to_local",)
    # Only the two named helpers: the TRY_ and nanosecond forms are not approved.
    assert engine_functions_refused(["date_part", "lakespace$try_from_local"]) == (
        "lakespace$try_from_local",)


def test_audit_text_request_and_answer() -> None:
    assert audit_text_request(["select 1"]) == {
        "format": "lakespace-audit-text-request/1", "statements": ["select 1"]}
    with pytest.raises(ValueError):
        audit_text_request(["x"] * (MAX_STATEMENTS + 1))
    assert parse_audit_text(
        {"format": AUDIT_TEXT_FORMAT, "statements": ["SELECT ?", None]}, 2
    ) == ("SELECT ?", None)
    for bad in ({"format": "other", "statements": []},
                {"format": AUDIT_TEXT_FORMAT, "statements": ["a"]},
                {"format": AUDIT_TEXT_FORMAT, "statements": [1, None]}):
        with pytest.raises(AnalysisFormatError):
            parse_audit_text(bad, 2)


def _session(asked: list[dict]) -> GatewaySession:
    def do_action(action, options):
        assert action.type == AUDIT_TEXT_ACTION
        body = action.body.to_pybytes()
        assert len(body) <= MAX_BODY_BYTES + 1024
        request = json.loads(body)
        asked.append(request)
        answer = {"format": AUDIT_TEXT_FORMAT,
                  "statements": [None if "hide" in s else s.upper() for s in request["statements"]]}
        return [SimpleNamespace(body=SimpleNamespace(to_pybytes=lambda: json.dumps(answer)))]

    session = object.__new__(GatewaySession)
    session._client = SimpleNamespace(
        _flight=SimpleNamespace(do_action=do_action), _call=lambda ask, first: ask(),
    )
    session._options = lambda: None
    return session


def test_the_session_batches_audit_text_by_count_and_size() -> None:
    asked: list[dict] = []
    many = [f"select {i}" for i in range(MAX_STATEMENTS + 2)] + ["hide me"]
    answered = _session(asked).analyze_audit_text(many)
    assert [len(r["statements"]) for r in asked] == [MAX_STATEMENTS, 3]
    assert answered[0] == "SELECT 0" and answered[-1] is None

    asked.clear()
    huge = "select '" + "x" * MAX_BODY_BYTES + "'"
    answered = _session(asked).analyze_audit_text(["select 1", huge, "select 2"])
    # The huge one is hidden here, unasked.
    assert [r["statements"] for r in asked] == [["select 1", "select 2"]]
    assert answered == ("SELECT 1", None, "SELECT 2")


# ── table_query on the engine ────────────────────────────────────────


READ = PlanEffects(reads_data=True)


SUM = ("sum",)


def _analysis(*, references=None, references_error=None, error=None, kind="query",
              effects=READ, count=1, carries_secret=False, functions=SUM,
              functions_error=None):
    statement = AnalyzedStatement(
        index=0, start=0, end=1, line=1, column=1, kind=kind, effects=effects,
        read_only=not effects.mutates, transaction_control=False, session_state=False,
        allowed_in_transaction=True, carries_secret=carries_secret, objects=(), target=None,
        positional_parameters=0, named_parameters=(), columns=None, error=error,
        references=None if references is None else tuple(
            TableReferences(t, tuple(c)) for t, c in references),
        references_error=references_error,
        functions=functions, functions_error=functions_error,
    )
    return StatementAnalysis("sales", "public", (statement,) * count, None)


class _Engine:
    analyzes_statements = True

    def __init__(self, answer) -> None:
        self.answer = answer
        self.asked: list[tuple] = []

    def connect_as_caller(self, username, password, *, database=None, identity=None):
        engine = self

        class _Session:
            async def analyze(self, sql, *, bind=False, names=None, references=False):
                engine.asked.append((sql, bind, references, identity.active_role))
                if isinstance(engine.answer, Exception):
                    raise engine.answer
                return engine.answer

        @asynccontextmanager
        async def opened():
            assert (username, password) == ("alice", "")
            yield _Session()

        return opened()


@pytest.fixture
def no_grammar(monkeypatch):
    def refuse(*_a, **_k):
        raise AssertionError("the app grammar checked a query on the LakeSpace engine")

    monkeypatch.setattr(table_query, "validate_bound_select", refuse)


def _use(monkeypatch, engine) -> None:
    monkeypatch.setattr("app.sql_frontend.engine.current_engine", lambda: engine)


SQL = "SELECT o.region, SUM(o.amount) FROM sales.orders o WHERE o.id > 3 GROUP BY 1"


async def test_a_query_inside_the_binding_passes_on_the_callers_session(
    monkeypatch, no_grammar
) -> None:
    engine = _Engine(_analysis(references=[
        ("sales.public.orders", ["region", "amount", "id"]),
        ("sales.public.customers", ["id", "name"]),
    ]))
    _use(monkeypatch, engine)

    checked = await table_query._check(SQL, BINDINGS, USER)

    assert checked.sql == SQL
    assert checked.tables == ("sales.customers", "sales.orders")
    assert checked.columns == ("amount", "id", "name", "region")
    assert engine.asked == [(SQL, True, True, "analyst")]


@pytest.mark.parametrize("answer, reason", [
    # A column used in any clause, even only in a filter.
    (_analysis(references=[("sales.public.orders", ["region", "salary"])]),
     "sales.orders.salary is not a column this agent may use"),
    # A star the engine expanded past the binding.
    (_analysis(references=[("sales.public.customers", ["id", "name", "email"])]),
     "sales.customers.email is not a column this agent may use"),
    (_analysis(references=[("finance.public.ledger", ["id"])]),
     "finance.ledger is not a table this agent may use"),
    (_analysis(references=[("sales.information_schema.tables", ["table_name"])]),
     "System tables cannot be queried"),
    (_analysis(references=[]), "The query reads none of the agent's tables"),
    # A view or a stage: no list, so no partial check.
    (_analysis(references_error=AnalysisError(
        "LAKESPACE_FEATURE_UNSUPPORTED", "0A000", "column references over a view")),
     "column references over a view"),
    (_analysis(), "its columns could not be checked"),
    (_analysis(error=AnalysisError("LAKESPACE_PERMISSION_DENIED", "42501", "no SELECT")),
     "The query cannot run: no SELECT"),
    (_analysis(kind="insert", effects=PlanEffects(writes_data=True),
               references=[("sales.public.orders", ["id"])]),
     "Only one SELECT"),
    (_analysis(effects=PlanEffects(reads_data=True, external_io=True),
               references=[("sales.public.orders", ["id"])]),
     "Only one SELECT"),
    (_analysis(carries_secret=True, references=[("sales.public.orders", ["id"])]),
     "Only one SELECT"),
    (_analysis(count=2, references=[("sales.public.orders", ["id"])]),
     "not one valid SELECT"),
    (RuntimeError("engine unavailable"), "could not be checked"),
    # A table function in FROM, or a step the engine adds: no list, so no check.
    (_analysis(references=[("sales.public.orders", ["id"])], functions=None,
               functions_error=AnalysisError(
                   "LAKESPACE_FEATURE_UNSUPPORTED", "0A000",
                   "the functions are not reported for a query with a table function")),
     "the functions are not reported for a query with a table function"),
    (_analysis(references=[("sales.public.orders", ["id"])], functions=None,
               functions_error=AnalysisError(
                   "LAKESPACE_FEATURE_UNSUPPORTED", "0A000",
                   "the functions are not reported for a query with the engine's AsOf step")),
     "AsOf step"),
    # An answer without the functions field is never taken as "none called".
    (_analysis(references=[("sales.public.orders", ["id"])], functions=None),
     "its functions could not be checked"),
    # A function outside the approved list, in any clause.
    (_analysis(references=[("sales.public.orders", ["id"])],
               functions=("ai_complete", "sum")),
     "not an approved read-only built-in: ai_complete"),
    (_analysis(references=[("sales.public.orders", ["id"])], functions=("unnest",)),
     "not an approved read-only built-in: unnest"),
    (_analysis(references=[("sales.public.orders", ["id"])], functions=("sales.fn",)),
     "not an approved read-only built-in: sales.fn"),
    # The written alias is not what the engine reports, so it approves nothing.
    (_analysis(references=[("sales.public.orders", ["id"])], functions=("length",)),
     "not an approved read-only built-in: length"),
    # A zone helper without an approved date function.
    (_analysis(references=[("sales.public.orders", ["id"])],
               functions=("lakespace$to_local", "sum")),
     "not an approved read-only built-in: lakespace$to_local"),
])
async def test_anything_outside_the_binding_or_unreportable_is_refused(
    monkeypatch, no_grammar, answer, reason
) -> None:
    _use(monkeypatch, _Engine(answer))

    with pytest.raises(SemanticError) as refused:
        await table_query._check(SQL, BINDINGS, USER)

    assert reason in str(refused.value)


async def test_approved_functions_pass_by_their_canonical_names(
    monkeypatch, no_grammar
) -> None:
    called = ("btrim", "character_length", "coalesce", "date_part", "lag", "lakespace$date_add",
              "lakespace$to_local", "row_number", "substr", "sum")
    _use(monkeypatch, _Engine(_analysis(
        references=[("sales.public.orders", ["region", "amount"])], functions=called)))

    checked = await table_query._check(SQL, BINDINGS, USER)

    assert checked.tables == ("sales.orders",)
    # A query that calls nothing has nothing to refuse.
    _use(monkeypatch, _Engine(_analysis(
        references=[("sales.public.orders", ["region"])], functions=())))
    assert (await table_query._check(SQL, BINDINGS, USER)).columns == ("region",)


async def test_off_the_engine_the_grammar_checks_the_query(monkeypatch) -> None:
    class _StarRocks:
        analyzes_statements = False

    seen = []

    async def grammar(sql, bindings, columns_of):
        seen.append(sql)
        return "checked"

    _use(monkeypatch, _StarRocks())
    monkeypatch.setattr(table_query, "validate_bound_select", grammar)
    assert await table_query._check(SQL, BINDINGS, USER) == "checked"
    assert seen == [SQL]


# ── The audit display on the engine ──────────────────────────────────


class _SyntaxEngine:
    analyzes_statements = True

    def __init__(self, fail: bool = False) -> None:
        self.fail = fail
        self.opened: list[tuple] = []
        self.asked: list[list[str]] = []

    def connect_as_service_principal(self, principal, password, *, purpose, role=None,
                                     acting_as=None):
        engine = self

        class _Session:
            async def analyze_audit_text(self, statements):
                engine.asked.append(list(statements))
                if engine.fail:
                    raise RuntimeError("engine unavailable")
                return tuple(None if "secret_fn" in s else "SELECT ?" for s in statements)

        @asynccontextmanager
        async def opened():
            engine.opened.append((principal, password, purpose, role))
            yield _Session()

        return opened()


@pytest.fixture
def audit_engine(monkeypatch):
    held = _SyntaxEngine()
    _use(monkeypatch, held)
    monkeypatch.setattr(audit_projection, "audit_statement",
                        lambda *_: pytest.fail("the app lexer read audit text on LakeSpace"))
    syntax.AUDIT_TEXTS.clear()
    yield held
    syntax.AUDIT_TEXTS.clear()


async def test_the_audit_display_comes_from_the_syntax_service(audit_engine) -> None:
    long = "SELECT '" + "x" * 9000 + "'"
    credential = "SELECT * FROM FILES('s3://b/k', 'aws.s3.secret_key' = 'abc')"
    shown = await audit_projection.audit_statements(
        ["SELECT 1", "SELECT secret_fn()", None, "", long, credential, "SELECT 1"])

    assert shown == {
        "SELECT 1": "SELECT ?",
        "SELECT secret_fn()": "Statement hidden",
        long: "Statement hidden",
        credential: "Statement hidden",
    }
    # Asked once as the syntax analysis service; long and credential text never sent.
    assert audit_engine.opened == [("svc_syntax", "", "syntax_analysis", "syntax_analysis")]
    assert audit_engine.asked == [["SELECT 1", "SELECT secret_fn()"]]
    # The cache answers the next page.
    assert await audit_projection.audit_statements(["SELECT 1"]) == {"SELECT 1": "SELECT ?"}
    assert len(audit_engine.asked) == 1


async def test_an_unanswered_audit_display_hides_every_statement(audit_engine) -> None:
    audit_engine.fail = True
    assert await audit_projection.audit_statements(["SELECT 1"]) == {
        "SELECT 1": "Statement hidden"}


async def test_the_audit_trail_shows_the_gateway_text_on_lakespace(
    monkeypatch, audit_engine
) -> None:
    from datetime import UTC, datetime

    from app.modules.access_control.security_context import SecurityContext
    from app.modules.monitoring import repository as module

    rows = [
        {"sql_text": "SELECT 1", "client_category": None, "file_name": None, "file_id": None,
         "ranger_policy_ids": None, "event_time": datetime(2026, 12, 7, tzinfo=UTC)},
        {"sql_text": None, "client_category": None, "file_name": None, "file_id": None,
         "ranger_policy_ids": None, "event_time": None},
    ]

    class _Reader:
        def __init__(self, connection) -> None:
            pass

        async def count(self, selection):
            return len(rows)

        async def audit_page(self, selection, *, limit, offset):
            return rows

        async def audit_people(self, selection):
            return []

    @asynccontextmanager
    async def scope(actor, read_only):
        yield SimpleNamespace(connection=None)

    monkeypatch.setattr(module, "AuditReader", _Reader)
    monkeypatch.setattr(module, "metadata_transaction", scope)
    page = await module.MonitoringRepository().get_audit_trail(
        actor=SecurityContext.from_session(USER))

    assert [item["sql_text"] for item in page["items"]] == ["SELECT ?", None]
    assert audit_engine.asked == [["SELECT 1"]]
