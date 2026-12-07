"""Training asks the gateway's policy engine for ``CREATE MODEL`` first.

On the gateway engine the caller's own session asks, on the schema the model
is created in, before any training data is read or any job or model record
exists. StarRocks has no model privilege and is not asked.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.core.exceptions import StarRocksError
from app.modules.ml_engine.service import MLEngineService
from app.sql_frontend.engine.lakespace import LakeSpaceSession, ModelCreationRefused
from tests.unit.single_engine import starrocks_path

REFUSAL = "SQL error: role analyst lacks CREATE MODEL (LAKESPACE_PERMISSION_DENIED, SQLSTATE 42501)"


class Stop(Exception):
    """Raised by the step after the check, so a test ends where training would begin."""


class Session(LakeSpaceSession):
    def __init__(self, refusal: Exception | None) -> None:  # no gateway behind it
        self.asked: list[tuple[str | None, str | None]] = []
        self.refusal = refusal

    async def authorize_create_model(self, database, schema) -> None:
        self.asked.append((database, schema))
        if self.refusal is not None:
            raise self.refusal


class Engine:
    def __init__(self, *, by_identity: bool, refusal: Exception | None = None) -> None:
        self.signs_in_by_identity = by_identity
        self.session = Session(refusal)
        self.callers: list[tuple[str, str, object]] = []

    @asynccontextmanager
    async def connect_as_caller(self, username, password, *, identity=None):
        self.callers.append((username, password, identity))
        yield self.session


@pytest.fixture
def service(monkeypatch):
    service = MLEngineService()
    # The step right after the check: reaching it means training would go on.
    monkeypatch.setattr(service, "_check_named_columns", AsyncMock(side_effect=Stop))
    return service


def _engine(monkeypatch, **kwargs) -> Engine:
    engine = Engine(**kwargs)
    monkeypatch.setattr("app.sql_frontend.engine.current_engine", lambda: engine)
    return engine


async def _train(service: MLEngineService, **overrides):
    arguments = dict(
        model_name="churn",
        model_type="classification",
        algorithm="logistic",
        training_sql="SELECT age, churned FROM customers",
        target_column="churned",
        feature_columns=["age"],
        hyperparameters=None,
        test_size=0.2,
        database_name="sales",
        schema_name="public",
        created_by="alice",
        username="alice",
        password="",
        role="analyst",
        security_context_version=4,
        session_id="session-1",
    )
    arguments.update(overrides)
    return await service.train_model(**arguments)


async def test_an_allowed_role_asks_on_its_schema_as_itself_then_trains(service, monkeypatch):
    engine = _engine(monkeypatch, by_identity=True)
    with pytest.raises(Stop):
        await _train(service)
    assert engine.session.asked == [("sales", "public")]
    [(username, password, identity)] = engine.callers
    assert (username, password) == ("alice", "")
    assert identity.principal == "alice" and identity.active_role == "analyst"
    assert identity.session_id == "session-1" and identity.security_context_version == 4
    service._check_named_columns.assert_awaited_once()


async def test_without_a_schema_the_current_one_is_asked(service, monkeypatch):
    engine = _engine(monkeypatch, by_identity=True)
    with pytest.raises(Stop):
        await _train(service, schema_name=None)
    assert engine.session.asked == [("sales", None)]


async def test_a_refused_role_reads_no_data_and_creates_nothing(service, monkeypatch):
    engine = _engine(monkeypatch, by_identity=True, refusal=ModelCreationRefused(REFUSAL))
    with pytest.raises(ModelCreationRefused) as refused:
        await _train(service)
    assert refused.value.status_code == 403
    assert "LAKESPACE_PERMISSION_DENIED" in refused.value.message
    service._check_named_columns.assert_not_awaited()
    assert engine.session.asked == [("sales", "public")]


async def test_an_unreachable_gateway_refuses_training_too(service, monkeypatch):
    _engine(monkeypatch, by_identity=True, refusal=StarRocksError("gateway down", overloaded=True))
    with pytest.raises(StarRocksError, match="gateway down"):
        await _train(service)
    service._check_named_columns.assert_not_awaited()


@pytest.mark.parametrize("missing", [{"username": None}, {"role": None}, {"role": ""}])
async def test_training_without_a_caller_role_fails_closed(service, monkeypatch, missing):
    engine = _engine(monkeypatch, by_identity=True)
    with pytest.raises(ValueError, match="caller credentials"):
        await _train(service, **missing)
    assert engine.callers == []
    service._check_named_columns.assert_not_awaited()


async def test_a_session_that_is_not_the_gateway_s_fails_closed(service, monkeypatch):
    engine = _engine(monkeypatch, by_identity=True)
    engine.session = object()  # type: ignore[assignment]
    with pytest.raises(ValueError, match="gateway session"):
        await _train(service)
    service._check_named_columns.assert_not_awaited()


@starrocks_path
async def test_starrocks_is_not_asked(service, monkeypatch):
    engine = _engine(monkeypatch, by_identity=False)
    with pytest.raises(Stop):
        await _train(service, password="caller-secret")
    assert engine.callers == [] and engine.session.asked == []


async def test_system_training_is_not_asked(service, monkeypatch):
    engine = _engine(monkeypatch, by_identity=True)
    monkeypatch.setattr(service, "train_model_locally", AsyncMock(side_effect=Stop))
    with pytest.raises(Stop):
        await _train(service, as_system=True, username=None, role=None)
    assert engine.callers == []
    service.train_model_locally.assert_awaited_once()


def test_the_train_endpoint_answers_a_refusal_with_403(monkeypatch):
    from app.core import deps as deps_module
    from app.modules.ml_engine import service as service_module
    from app.modules.ml_engine.router import router as ml_router

    monkeypatch.setattr(
        service_module.ml_engine_service,
        "train_model",
        AsyncMock(side_effect=ModelCreationRefused(REFUSAL)),
    )
    monkeypatch.setattr("app.modules.ml_engine.router.session_password", lambda _: "",
        raising=False,
    )

    async def caller():
        return {
            "username": "alice",
            "session_id": "session-1",
            "roles": ["analyst"],
            "active_role": "analyst",
            "security_context_version": 1,
            "encrypted_password": "",
        }

    app = FastAPI()
    app.include_router(ml_router, prefix="/api/v1/ml")
    app.dependency_overrides[deps_module.get_current_user] = caller
    with TestClient(app) as client:
        response = client.post(
            "/api/v1/ml/train",
            json={
                "model_name": "churn",
                "model_type": "classification",
                "algorithm": "logistic",
                "training_sql": "SELECT age, churned FROM customers",
                "target_column": "churned",
                "feature_columns": ["age"],
                "test_size": 0.2,
                "database_name": "sales",
            },
        )
    assert response.status_code == 403
    assert "LAKESPACE_PERMISSION_DENIED" in response.json()["detail"]
