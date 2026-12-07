import json
from unittest.mock import AsyncMock

import pytest

from app.modules.query.dialect.ml_model import (
    is_create_ml_model,
    parse_create_ml_model,
)
from app.modules.query.repository import QueryResult
from app.modules.query.service import QueryService
from app.sql_frontend.errors import CapabilityUnsupportedError
from tests.unit.single_engine import starrocks_path


class TestCreateMLModelParser:
    def test_parse_compact_classification(self):
        stmt = parse_create_ml_model(
            """
            CREATE ML_MODEL churn_model
            TYPE = CLASSIFICATION
            TARGET = churned
            ALGORITHM = random_forest
            TEST_SIZE = 0.25
            AS SELECT age, income, churned FROM customers
            """
        )

        assert stmt.model_name == "churn_model"
        assert stmt.model_type == "classification"
        assert stmt.target_column == "churned"
        assert stmt.algorithm == "random_forest"
        assert stmt.test_size == 0.25
        assert stmt.training_sql == "SELECT age, income, churned FROM customers"

    def test_parse_optional_features_and_hyperparameters(self):
        stmt = parse_create_ml_model(
            """
            create ml_model `revenue_model`
            type = regression
            target = `revenue`
            features = (`visits`, spend)
            hyperparameters = JSON '{"n_estimators": 100}'
            as select visits, spend, revenue from fact_sales
            """
        )

        assert stmt.model_name == "revenue_model"
        assert stmt.model_type == "regression"
        assert stmt.target_column == "revenue"
        assert stmt.feature_columns == ["visits", "spend"]
        assert stmt.hyperparameters == {"n_estimators": 100}

    def test_detect_only_create_ml_model_prefix(self):
        assert is_create_ml_model("CREATE ML_MODEL churn TYPE = CLASSIFICATION")
        assert not is_create_ml_model("CREATE TABLE churn AS SELECT 1")

    def test_reject_missing_as_select(self):
        with pytest.raises(ValueError, match="Invalid CREATE ML_MODEL syntax"):
            parse_create_ml_model("CREATE ML_MODEL churn TYPE = CLASSIFICATION TARGET = y")

    def test_reject_missing_type(self):
        with pytest.raises(ValueError, match="requires TYPE"):
            parse_create_ml_model("CREATE ML_MODEL churn TARGET = y AS SELECT x, y FROM t")

    def test_reject_missing_target(self):
        with pytest.raises(ValueError, match="requires TARGET"):
            parse_create_ml_model(
                "CREATE ML_MODEL churn TYPE = CLASSIFICATION AS SELECT x, y FROM t"
            )

    def test_reject_database_qualified_model_name_with_a_clear_message(self):
        with pytest.raises(ValueError, match="without a database prefix; run USE"):
            parse_create_ml_model(
                "CREATE ML_MODEL sales.churn TYPE = CLASSIFICATION TARGET = y AS SELECT x, y FROM t"
            )

    def test_reject_unknown_or_duplicate_clauses(self):
        with pytest.raises(ValueError, match="Unsupported CREATE ML_MODEL clause: GARBAGE"):
            parse_create_ml_model(
                "CREATE ML_MODEL m TYPE = REGRESSION TARGET = y GARBAGE = 1 AS SELECT y FROM t"
            )
        with pytest.raises(ValueError, match="Duplicate CREATE ML_MODEL TYPE"):
            parse_create_ml_model(
                "CREATE ML_MODEL m TYPE = REGRESSION TYPE = FORECAST TARGET = y AS SELECT y FROM t"
            )

    def test_input_query_literals_do_not_supply_clause_values(self):
        stmt = parse_create_ml_model(
            "CREATE ML_MODEL m TYPE = FORECAST "
            "INPUT = (SELECT 'TARGET = wrong' AS note, y FROM t) "
            "TARGET = y TIMESTAMP = day HORIZON = 3"
        )
        assert stmt.target_column == "y"
        assert stmt.training_sql == "SELECT 'TARGET = wrong' AS note, y FROM t"

    def test_training_query_keeps_as_select_literal(self):
        stmt = parse_create_ml_model(
            "CREATE ML_MODEL m TYPE = REGRESSION TARGET = y "
            "AS SELECT 'AS SELECT' AS note, y FROM t"
        )
        assert stmt.training_sql == "SELECT 'AS SELECT' AS note, y FROM t"

    def test_reject_nonpositive_forecast_horizon(self):
        with pytest.raises(ValueError, match="HORIZON must be positive"):
            parse_create_ml_model(
                "CREATE ML_MODEL m TYPE = FORECAST TARGET = y "
                "HORIZON = 0 AS SELECT y FROM t"
            )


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
async def test_query_service_records_password_change_requirement(monkeypatch):
    """The statement is LakeSpace metadata: flagged and never sent to the engine."""
    service = QueryService()

    written: dict = {}

    async def fake_set_flag(username, *, required=True, actor):
        assert actor.principal == "admin" and actor.active_role == "ACCOUNTADMIN"
        written["username"] = username
        written["required"] = required

    async def fake_audit_log(**kwargs):
        assert kwargs["status"] == "SUCCESS"
        assert kwargs["object_type"] == "user"
        assert kwargs["object_name"] == "dwicky.f.putra"

    async def fail_execute_as_user(*args, **kwargs):
        raise AssertionError("the engine must not receive this statement")

    monkeypatch.setattr(
        "app.modules.query.service.set_must_change_password", fake_set_flag
    )
    monkeypatch.setattr("app.modules.query.service.write_audit_log", fake_audit_log)
    monkeypatch.setattr(service._repo, "execute_as_user", fail_execute_as_user)

    async def existing_user(username):
        return username == "dwicky.f.putra"

    monkeypatch.setattr("app.modules.users.service.user_service.user_exists", existing_user)

    result = await service.execute(
        sql="ALTER USER 'dwicky.f.putra' REQUIRE PASSWORD CHANGE;",
        username="admin",
        encrypted_password="encrypted",
        role="ACCOUNTADMIN",
    )

    assert isinstance(result, QueryResult)
    assert written == {"username": "dwicky.f.putra", "required": True}
    assert result.rows == [["dwicky.f.putra", True]]
    assert result.warnings == [
        "The user will be asked to choose a new password the next time they sign in."
    ]


@pytest.mark.requires_gateway
@pytest.mark.asyncio
async def test_query_service_regular_sql_still_uses_repository(monkeypatch):
    service = QueryService()

    async def fake_execute_as_user(**kwargs):
        assert kwargs["sql"] == "SELECT 1"
        return QueryResult(columns=["1"], rows=[[1]], row_count=1, executed_sql="SELECT 1")

    async def fake_audit_log(**kwargs):
        assert kwargs["status"] == "SUCCESS"

    monkeypatch.setattr("app.modules.query.service.session_password", lambda _: "secret",
        raising=False,
    )
    monkeypatch.setattr(service._repo, "execute_as_user", fake_execute_as_user)
    monkeypatch.setattr("app.modules.query.service.write_audit_log", fake_audit_log)

    result = await service.execute(role="analyst",
        sql="SELECT 1",
        username="analyst",
        encrypted_password="encrypted",
    )

    assert result.rows == [[1]]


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
