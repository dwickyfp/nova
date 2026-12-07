import json
from unittest.mock import AsyncMock

import pytest

from app.modules.query.repository import QueryResult
from app.modules.query.service import QueryService
from app.sql_frontend.errors import CapabilityUnsupportedError
from tests.unit.single_engine import starrocks_path


@starrocks_path
async def test_relayed_ml_training_refuses_before_decryption_or_training_and_is_audited(
    monkeypatch,
):
    decrypt = AsyncMock(side_effect=AssertionError("relay has no reusable password"))
    train = AsyncMock()
    audit = AsyncMock()
    monkeypatch.setattr("app.modules.query.service.session_password", decrypt, raising=False)
    monkeypatch.setattr("app.modules.query.service.write_audit_log", audit)
    monkeypatch.setattr("app.modules.ml_engine.service.ml_engine_service.train_model", train)
    with pytest.raises(CapabilityUnsupportedError, match="requires an API session"):
        await QueryService().execute(
            sql="CREATE ML_MODEL relay_model TYPE=REGRESSION TARGET=y AS SELECT 1 AS x,2 AS y",
            username="analyst",
            encrypted_password="",
            database="analytics",
            role="analyst_role",
            connection=object(),
        )
    decrypt.assert_not_called()
    train.assert_not_awaited()
    assert any(
        call.kwargs.get("status") == "ERROR" and call.kwargs.get("object_type") == "ml_model"
        for call in audit.await_args_list
    )



@starrocks_path
@pytest.mark.asyncio
async def test_query_service_routes_create_ml_model_to_ml_engine(monkeypatch):
    service = QueryService()

    async def fake_train_model(**kwargs):
        assert kwargs["model_name"] == "churn_model"
        assert kwargs["model_type"] == "classification"
        assert kwargs["training_sql"] == "SELECT age, churned FROM customers"
        assert kwargs["target_column"] == "churned"
        assert kwargs["database_name"] == "analytics"
        assert kwargs["created_by"] == "analyst"
        assert kwargs["username"] == "analyst"
        assert kwargs["password"] == "secret"
        assert kwargs["role"] == "analyst_role"
        # The session's schema: where the gateway checks CREATE MODEL.
        assert kwargs["schema_name"] == "mart"
        return {
            "model_id": "model-1",
            "model_name": "churn_model",
            "model_type": "classification",
            "algorithm": "random_forest",
            "version": 1,
            "status": "active",
            "training_rows": 42,
            "feature_columns": ["age"],
            "metrics": {"accuracy": 0.9},
        }

    class FakeMLEngineService:
        train_model = staticmethod(fake_train_model)

    async def fake_audit_log(**kwargs):
        assert kwargs["status"] == "SUCCESS"
        assert kwargs["object_type"] == "ml_model"
        assert kwargs["object_name"] == "churn_model"

    async def fail_execute_as_user(*args, **kwargs):
        raise AssertionError("regular StarRocks execution should not be used")

    monkeypatch.setattr("app.modules.query.service.session_password", lambda _: "secret",
        raising=False,
    )
    monkeypatch.setattr("app.modules.query.service.write_audit_log", fake_audit_log)
    monkeypatch.setattr(
        "app.modules.ml_engine.service.ml_engine_service",
        FakeMLEngineService(),
    )
    monkeypatch.setattr(service._repo, "execute_as_user", fail_execute_as_user)

    result = await service.execute(
        sql="""
        CREATE ML_MODEL churn_model
        TYPE = CLASSIFICATION
        TARGET = churned
        ALGORITHM = random_forest
        AS SELECT age, churned FROM customers
        """,
        username="analyst",
        encrypted_password="encrypted",
        database="analytics",
        role="analyst_role",
        schema="mart",
    )

    assert isinstance(result, QueryResult)
    assert result.columns == [
        "model_id",
        "model_name",
        "model_type",
        "algorithm",
        "version",
        "status",
        "training_rows",
        "feature_columns",
        "metrics",
    ]
    assert result.rows[0][0] == "model-1"
    assert result.rows[0][6] == 42
    assert json.loads(result.rows[0][7]) == ["age"]
    assert json.loads(result.rows[0][8]) == {"accuracy": 0.9}


@pytest.mark.requires_gateway
@pytest.mark.asyncio
async def test_query_service_regular_sql_runs_on_the_callers_session(
    monkeypatch, caller_sessions,
):
    service = QueryService()
    caller_sessions.respond(r"^SELECT 1$", QueryResult(
        columns=["1"], rows=[[1]], row_count=1, executed_sql="SELECT 1",
    ))
    statuses: list[str] = []

    async def fake_audit_log(**kwargs):
        statuses.append(kwargs["status"])

    monkeypatch.setattr("app.modules.query.service.session_password", lambda _: "secret",
        raising=False,
    )
    monkeypatch.setattr("app.modules.query.service.write_audit_log", fake_audit_log)
    monkeypatch.setattr("app.modules.query.native.write_audit_log", fake_audit_log)

    result = await service.execute(role="analyst",
        sql="SELECT 1",
        username="analyst",
        encrypted_password="encrypted",
    )

    assert result.rows == [[1]]
    assert caller_sessions.statements() == ["SELECT 1"]
    assert statuses == ["SUCCESS"]


@pytest.mark.requires_gateway
@pytest.mark.asyncio
async def test_query_service_execute_statements_continues_until_error(monkeypatch):
    service = QueryService()
    seen: list[str] = []

    async def fake_execute(**kwargs):
        seen.append(kwargs["sql"])
        if kwargs["sql"] == "SELECT fail":
            raise ValueError("boom")
        return QueryResult(columns=["ok"], rows=[[kwargs["sql"]]], row_count=1)

    monkeypatch.setattr(service, "execute", fake_execute)

    results = await service.execute_statements(role="analyst",
        sql="SELECT 1; SELECT 2; SELECT fail; SELECT 3",
        username="analyst",
        encrypted_password="encrypted",
    )

    assert seen == ["SELECT 1", "SELECT 2", "SELECT fail"]
    assert len(results) == 3
    assert results[-1].warnings == ["boom"]
