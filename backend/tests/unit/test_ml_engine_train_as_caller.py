"""Security regression tests for user-scoped native ML extraction (NOVA-104)."""

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.modules.ml_engine.data.mysql_fallback import MySQLBatchDataSource
from app.modules.ml_engine.service import MLEngineService
from app.modules.ml_engine.spec import MLSecurityContext

TRAIN = "/api/v1/ml/train"
CALLER_PASSWORD = "caller-secret"

TRAIN_BODY = {
    "model_name": "churn_model",
    "model_type": "classification",
    "algorithm": "logistic",
    "training_sql": "SELECT age, churned FROM customers",
    "target_column": "churned",
    "feature_columns": ["age"],
    "test_size": 0.2,
    "database_name": "analytics",
}

TRAIN_RESULT = {
    "model_id": "model-1",
    "model_name": "churn_model",
    "model_type": "classification",
    "algorithm": "logistic",
    "version": 1,
    "status": "active",
    "training_rows": 42,
    "feature_columns": ["age"],
    "metrics": {"accuracy": 0.9},
    "message": "ok",
}


def _caller() -> dict:
    return {
        "username": "analyst",
        "session_id": "sess-1",
        "roles": ["analyst_role"],
        "active_role": "analyst_role",
        "security_context_version": 7,
        "encrypted_password": "fernet-blob",
    }


class TestRouterForwardsCallerIdentity:
    @pytest.fixture
    def app_and_calls(self, monkeypatch):
        from app.core import deps as deps_module
        from app.modules.ml_engine import service as service_module
        from app.modules.ml_engine.router import router as ml_router

        calls: list[dict] = []

        async def fake_train_model(**kwargs):
            calls.append(kwargs)
            return TRAIN_RESULT

        monkeypatch.setattr(service_module.ml_engine_service, "train_model", fake_train_model)
        monkeypatch.setattr(
            "app.modules.ml_engine.router.session_password",
            lambda encrypted: CALLER_PASSWORD,
        )

        async def fake_current_user():
            return _caller()

        app = FastAPI()
        app.include_router(ml_router, prefix="/api/v1/ml")
        app.dependency_overrides[deps_module.get_current_user] = fake_current_user
        return app, calls

    def test_caller_identity_reaches_the_service(self, app_and_calls):
        app, calls = app_and_calls
        with TestClient(app) as client:
            response = client.post(TRAIN, json=TRAIN_BODY)

        assert response.status_code == 200, response.text
        assert calls[0]["username"] == "analyst"
        assert calls[0]["password"] == CALLER_PASSWORD
        assert calls[0]["role"] == "analyst_role"
        assert calls[0]["created_by"] == "analyst"
        assert calls[0]["security_context_version"] == 7

    def test_password_is_never_echoed_back(self, app_and_calls):
        app, _ = app_and_calls
        with TestClient(app) as client:
            response = client.post(TRAIN, json=TRAIN_BODY)
        assert CALLER_PASSWORD not in response.text


class _RecordingCursor:
    def __init__(self) -> None:
        self.executed: list[str] = []
        self.description = [("age",), ("churned",)]
        self._batches = [[(20.0, 0), (30.0, 1)], []]

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def execute(self, sql, params=None):
        del params
        self.executed.append(sql)

    async def fetchone(self):
        return ("analyst_role",)

    async def fetchall(self):
        return []

    async def fetchmany(self, size):
        assert size > 0
        return self._batches.pop(0)


class _UserConnectionFactory:
    def __init__(self) -> None:
        self.opened: list[dict] = []
        self.cursor = _RecordingCursor()

    def __call__(self, username, password, database=None):
        self.opened.append({"username": username, "password": password, "database": database})
        cursor = self.cursor

        class Connection:
            def cursor(self, cursor_type=None):
                return cursor

        class Context:
            async def __aenter__(self):
                return Connection()

            async def __aexit__(self, *exc):
                return False

        return Context()


@pytest.mark.asyncio
async def test_mysql_fallback_executes_as_caller_and_sets_role(monkeypatch):
    factory = _UserConnectionFactory()
    monkeypatch.setattr("app.core.database.db.user_conn", factory)
    source = MySQLBatchDataSource(batch_size=10)
    security = MLSecurityContext(
        username="analyst",
        password=CALLER_PASSWORD,
        database="analytics",
        role="analyst_role",
    )

    batches = [batch async for batch in source.stream(TRAIN_BODY["training_sql"], security)]

    assert factory.opened == [
        {
            "username": "analyst",
            "password": CALLER_PASSWORD,
            "database": "analytics",
        }
    ]
    assert factory.cursor.executed == [
        "SET ROLE analyst_role",
        "SELECT CURRENT_ROLE()",
        "SELECT age, churned FROM customers",
    ]
    assert batches[0].num_rows == 2


@pytest.mark.parametrize("active_role", ["analyst_role", "marketing,finance"])
async def test_policy_role_result_is_drained_before_streaming_caller_data(monkeypatch, active_role):
    class RoleCursor(_RecordingCursor):
        pending_role_result = False
        role_drained = False

        async def execute(self, sql, params=None):
            assert not self.pending_role_result, "Unbuffered role result still owns the wire"
            await super().execute(sql, params)
            if sql == "SELECT CURRENT_ROLE()":
                self.pending_role_result = True

        async def fetchone(self):
            assert self.pending_role_result
            return (active_role,)

        async def fetchall(self):
            assert self.pending_role_result
            self.pending_role_result = False
            self.role_drained = True
            return []

    factory = _UserConnectionFactory()
    factory.cursor = RoleCursor()
    monkeypatch.setattr("app.core.database.db.user_conn", factory)
    security = MLSecurityContext(
        username="analyst", password=CALLER_PASSWORD, database="analytics", role="analyst_role"
    )
    source = MySQLBatchDataSource(batch_size=10)
    if active_role == "analyst_role":
        batches = [batch async for batch in source.stream(TRAIN_BODY["training_sql"], security)]
        assert batches[0].num_rows == 2
        assert factory.cursor.executed[-1] == TRAIN_BODY["training_sql"]
    else:
        with pytest.raises(PermissionError, match="did not confirm the active role"):
            _ = [batch async for batch in source.stream(TRAIN_BODY["training_sql"], security)]
        assert TRAIN_BODY["training_sql"] not in factory.cursor.executed
    assert factory.cursor.role_drained
    assert factory.opened == [
        {"username": "analyst", "password": CALLER_PASSWORD, "database": "analytics"}
    ]


@pytest.mark.asyncio
async def test_missing_identity_fails_closed_before_extraction():
    service = MLEngineService()
    with pytest.raises(ValueError, match="requires caller credentials"):
        await service.train_model(
            model_name="m",
            model_type="classification",
            algorithm="auto",
            training_sql="SELECT age, churned FROM customers",
            target_column="churned",
            feature_columns=["age"],
            hyperparameters=None,
            test_size=0.2,
            database_name="analytics",
        )


class _IdentityEngine:
    """An engine that signs callers in by identity assertion, as the gateway does."""

    signs_in_by_identity = True

    def __init__(self) -> None:
        self.opened: list[dict] = []
        self.cursor = _RecordingCursor()

    def connect_as_caller(self, username, password, *, database=None, identity=None):
        self.opened.append(
            {"username": username, "password": password, "database": database,
             "identity": identity}
        )
        cursor = self.cursor

        class Session:
            def cursor(self, streaming=False):
                assert streaming
                return cursor

        class Context:
            async def __aenter__(self):
                return Session()

            async def __aexit__(self, *exc):
                return False

        return Context()


@pytest.mark.parametrize("schema", [None, "sales"])
async def test_on_the_gateway_ml_reads_sign_in_as_the_caller_without_set_role(
    monkeypatch, schema
):
    engine = _IdentityEngine()
    monkeypatch.setattr(
        "app.modules.ml_engine.data.mysql_fallback.current_engine", lambda: engine
    )
    security = MLSecurityContext(
        username="analyst",
        password="",
        database="analytics",
        schema=schema,
        role="analyst_role",
        security_context_version=4,
        session_id="sid-analyst",
    )

    batches = [
        batch
        async for batch in MySQLBatchDataSource(batch_size=10).stream(
            TRAIN_BODY["training_sql"], security
        )
    ]

    assert batches[0].num_rows == 2
    [opened] = engine.opened
    assert (opened["username"], opened["password"], opened["database"]) == (
        "analyst", "", "analytics"
    )
    identity = opened["identity"]
    assert (
        identity.principal,
        identity.active_role,
        identity.security_context_version,
        identity.session_id,
    ) == ("analyst", "analyst_role", 4, "sid-analyst")
    use = ["USE SCHEMA sales"] if schema else []
    # The role is fixed at sign-in: nothing switches or reads it back.
    assert engine.cursor.executed == [*use, TRAIN_BODY["training_sql"]]


async def test_on_the_gateway_an_ml_read_without_one_role_opens_nothing(monkeypatch):
    from app.modules.ml_engine.spec import InvalidMLSpec

    engine = _IdentityEngine()
    monkeypatch.setattr(
        "app.modules.ml_engine.data.mysql_fallback.current_engine", lambda: engine
    )
    security = MLSecurityContext(username="analyst", password="", role="a,b")
    with pytest.raises(InvalidMLSpec):
        _ = [b async for b in MySQLBatchDataSource().stream("SELECT 1", security)]
    assert engine.opened == []
