"""Unit tests for the Settings module: the engine's parameters.

No engine. The shared query pipeline is replaced with a recorder and the
authenticated user comes from a dependency override. The tests pin:

* the Session tab reads ``DESCRIBE SESSION`` and lists the six parameters,
  searched and paged here; the Global tab answers an empty list with its
  reason instead of a 400 (the engine has no ``SHOW VARIABLES``);
* ``ALTER SESSION SET|UNSET`` and ``ALTER ACCOUNT SET`` render each kind of
  value as the engine's literal, and a name or value that could start a
  second statement is refused;
* every change goes through the audited pipeline as the caller's role.
"""

from __future__ import annotations

from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app.core import deps as deps_module
from app.modules.variables import router as variables_router
from app.modules.variables import service as service_module
from app.modules.variables.schemas import (
    VariableScope,
    VariableSetRequest,
)
from app.modules.variables.service import (
    NO_ACCOUNT_READ,
    PARAMETERS,
    VariableError,
    variable_service,
)

#: What the engine's DESCRIBE SESSION answers (lakespace-sql plan/mod.rs).
DESCRIBE_COLUMNS = ["property", "value"]
DESCRIBE_ROWS = [
    ["USER", "alice"],
    ["ROLE", "analyst"],
    ["DATABASE", "lake"],
    ["SCHEMA", "public"],
    ["TIMEZONE", "Asia/Jakarta"],
    ["POLICY_REVISION", "333d7b1836f32dae"],
    ["QUERY_TAG", "'nightly ''load'''"],
    ["STATEMENT_TIMEOUT", "30 SECONDS"],
]

CALLER = {"username": "alice", "encrypted_password": "enc", "session_id": "s1"}


class _Result:
    def __init__(self, *, columns=None, rows=None, error=None) -> None:
        self.columns = columns or []
        self.rows = rows or []
        self.error = error


class RecordingPipeline:
    def __init__(self) -> None:
        self.calls: list[tuple[str, str | None]] = []
        self.default = _Result(columns=DESCRIBE_COLUMNS, rows=[list(r) for r in DESCRIBE_ROWS])

    async def execute(self, *, sql: str, role: str | None = None, **_: Any) -> _Result:
        self.calls.append((sql, role))
        return self.default

    def statements(self) -> list[str]:
        return [sql for sql, _ in self.calls]


@pytest.fixture
def pipeline(monkeypatch):
    fake = RecordingPipeline()
    monkeypatch.setattr(service_module, "query_service", fake)
    return fake


@pytest.fixture
def client():
    app = FastAPI()
    app.include_router(variables_router.router, prefix="/api/v1/variables")
    app.dependency_overrides[deps_module.get_current_user] = lambda: {
        "username": "alice",
        "session_id": "s1",
        "roles": ["ACCOUNTADMIN"],
        "active_role": "ACCOUNTADMIN",
        "encrypted_password": "enc",
    }
    return TestClient(app, raise_server_exceptions=False)


# ── Browse / search / paginate ──────────────────────────────────


class TestBrowse:
    async def test_session_lists_every_parameter_from_describe_session(self, pipeline):
        page = await variable_service.list_variables(scope=VariableScope.SESSION, **CALLER)
        assert pipeline.statements() == ["DESCRIBE SESSION"]
        values = {v["name"]: v["value"] for v in page["variables"]}
        assert list(values) == list(PARAMETERS)
        assert values["TIMEZONE"] == "Asia/Jakarta"
        assert values["QUERY_TAG"] == "nightly 'load'"  # unquoted as written
        assert values["STATEMENT_TIMEOUT"] == "30 SECONDS"
        assert values["BINARY_OUTPUT_FORMAT"] == ""  # not set at any level
        assert "USER" not in values and "POLICY_REVISION" not in values
        assert page["note"] is None

    async def test_global_lists_nothing_and_says_why_without_a_statement(self, pipeline):
        page = await variable_service.list_variables(scope=VariableScope.GLOBAL, **CALLER)
        assert page["variables"] == [] and page["total"] == 0
        assert page["note"] == NO_ACCOUNT_READ
        assert pipeline.calls == []

    async def test_search_filters_by_name(self, pipeline):
        page = await variable_service.list_variables(
            scope=VariableScope.SESSION, search="output", **CALLER
        )
        assert [v["name"] for v in page["variables"]] == [
            "DATE_OUTPUT_FORMAT", "TIMESTAMP_OUTPUT_FORMAT", "BINARY_OUTPUT_FORMAT",
        ]
        assert page["total"] == 3

    async def test_pagination_slices_after_filter(self, pipeline):
        page = await variable_service.list_variables(
            scope=VariableScope.SESSION, limit=2, offset=1, **CALLER
        )
        assert [v["name"] for v in page["variables"]] == ["QUERY_TAG", "STATEMENT_TIMEOUT"]
        assert (page["count"], page["total"], page["limit"], page["offset"]) == (2, 6, 2, 1)

    @pytest.mark.parametrize("scope", ["session", "global"])
    def test_http_browse_answers_200_for_each_tab(self, client, pipeline, scope):
        # The Settings page asked SHOW [GLOBAL] VARIABLES, which the engine
        # refuses ("expected what to show"): both tabs answered 400.
        resp = client.get(
            "/api/v1/variables", params={"scope": scope, "limit": 1000, "offset": 0}
        )
        assert resp.status_code == 200, resp.text
        assert resp.json()["scope"] == scope

    def test_an_engine_refusal_of_the_read_is_still_a_400(self, client, pipeline):
        pipeline.default = _Result(error="the gateway is not serving")
        resp = client.get("/api/v1/variables", params={"scope": "session"})
        assert resp.status_code == 400
        assert "not serving" in resp.json()["detail"]


# ── Set ─────────────────────────────────────────────────────────


async def _set(pipeline, role=None, **request) -> str:
    await variable_service.set_variable(VariableSetRequest(**request), role=role, **CALLER)
    return pipeline.statements()[-1]


class TestSet:
    async def test_a_string_parameter_is_quoted(self, pipeline):
        assert await _set(
            pipeline, scope=VariableScope.SESSION, name="timezone", value="Europe/Berlin"
        ) == "ALTER SESSION SET TIMEZONE = 'Europe/Berlin'"

    async def test_a_duration_is_written_bare(self, pipeline):
        assert await _set(
            pipeline, scope=VariableScope.SESSION, name="STATEMENT_TIMEOUT", value="90 seconds"
        ) == "ALTER SESSION SET STATEMENT_TIMEOUT = 90 SECONDS"

    async def test_an_enum_is_one_of_its_words(self, pipeline):
        assert await _set(
            pipeline, scope=VariableScope.SESSION, name="BINARY_OUTPUT_FORMAT", value="base64"
        ) == "ALTER SESSION SET BINARY_OUTPUT_FORMAT = BASE64"

    async def test_global_sets_the_account_as_the_callers_role(self, pipeline):
        assert await _set(
            pipeline, role="ACCOUNTADMIN", scope=VariableScope.GLOBAL, name="QUERY_TAG",
            value="etl",
        ) == "ALTER ACCOUNT SET QUERY_TAG = 'etl'"
        assert pipeline.calls[-1][1] == "ACCOUNTADMIN"

    async def test_reset_unsets_the_session_value(self, pipeline):
        assert await _set(
            pipeline, scope=VariableScope.SESSION, name="QUERY_TAG", reset=True
        ) == "ALTER SESSION UNSET QUERY_TAG"

    async def test_an_account_value_cannot_be_unset(self, pipeline):
        with pytest.raises(VariableError, match="unsets an account parameter"):
            await _set(pipeline, scope=VariableScope.GLOBAL, name="QUERY_TAG", reset=True)
        assert pipeline.calls == []

    def test_http_set(self, client, pipeline):
        resp = client.post(
            "/api/v1/variables/set",
            json={"scope": "session", "name": "STATEMENT_TIMEOUT", "value": "10 MINUTES"},
        )
        assert resp.status_code == 200, resp.text
        assert pipeline.statements()[0] == "ALTER SESSION SET STATEMENT_TIMEOUT = 10 MINUTES"


# ── Validation ──────────────────────────────────────────────────


class TestValidation:
    async def test_value_with_a_quote_and_semicolon_is_refused_by_schema(self):
        with pytest.raises(ValidationError):
            VariableSetRequest(
                scope=VariableScope.SESSION, name="QUERY_TAG", value="x'; DROP TABLE t"
            )

    @pytest.mark.parametrize("bad", ["a b", "a;b", "a`b", "1=2"])
    async def test_bad_name_is_refused(self, pipeline, bad):
        with pytest.raises(ValidationError):
            VariableSetRequest(scope=VariableScope.SESSION, name=bad)

    async def test_an_unknown_parameter_is_refused_before_the_engine(self, client, pipeline):
        resp = client.post(
            "/api/v1/variables/set",
            json={"scope": "session", "name": "query_timeout", "value": "600"},
        )
        assert resp.status_code == 400
        assert "Unknown parameter" in resp.json()["detail"]
        assert pipeline.calls == []

    @pytest.mark.parametrize(
        ("name", "value", "message"),
        [
            ("STATEMENT_TIMEOUT", "600", "a duration"),
            ("STATEMENT_TIMEOUT", "-5 SECONDS", "a duration"),
            ("BINARY_OUTPUT_FORMAT", "OCTAL", "one of HEX, BASE64, UTF8"),
        ],
    )
    async def test_a_value_of_the_wrong_kind_is_refused(self, pipeline, name, value, message):
        with pytest.raises(VariableError, match=message):
            await variable_service.set_variable(
                VariableSetRequest(scope=VariableScope.SESSION, name=name, value=value), **CALLER
            )
        assert pipeline.calls == []

    async def test_missing_value_without_reset_is_refused(self, pipeline):
        with pytest.raises(VariableError):
            await variable_service.set_variable(
                VariableSetRequest(scope=VariableScope.SESSION, name="QUERY_TAG"), **CALLER
            )
        assert pipeline.calls == []

    async def test_engine_error_becomes_400(self, client, pipeline):
        pipeline.default = _Result(error="ALTER ACCOUNT is not served yet")
        resp = client.post(
            "/api/v1/variables/set",
            json={"scope": "global", "name": "QUERY_TAG", "value": "etl"},
        )
        assert resp.status_code == 400
        assert "not served" in resp.json()["detail"]


# ── Audit ───────────────────────────────────────────────────────


class TestAudit:
    async def test_mutations_go_through_audited_pipeline(self, pipeline):
        await variable_service.set_variable(
            VariableSetRequest(scope=VariableScope.SESSION, name="TIMEZONE", value="UTC"),
            **CALLER,
        )
        assert len(pipeline.calls) == 1

    async def test_service_opens_no_direct_connection(self):
        import inspect

        source = inspect.getsource(service_module)
        assert "asyncmy" not in source
        assert "db.execute_system" not in source
