"""The internal API that answers the LakeSpace gateway's FORECAST and PREDICT (W5 R11).

The gateway sends the caller's user, role, database and query ID. The API
checks the internal channel, finds the user's model (by name at its current
version, else as an alias) in that database, and answers forecast rows or one
prediction per row. Refusals carry fixed messages that never quote a row, and
every request is an audit event under the caller.
"""

from __future__ import annotations

import datetime as dt
from unittest.mock import AsyncMock

import numpy as np
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.core.config import settings
from app.modules.llm_functions.engine_api import TOKEN_HEADER
from app.modules.ml_engine import engine_api
from app.modules.ml_engine.service import ml_engine_service
from app.modules.ml_engine.spec import InvalidMLSpec

SERVICE_TOKEN = "internal-service-token-for-tests"
AUDIT = AsyncMock()
CALLER = {"user": "ana", "role": "ANALYST", "database": "sales", "query_id": "q-7"}


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(settings, "LAKESPACE_INTERNAL_TOKEN", SERVICE_TOKEN)
    monkeypatch.setattr(settings, "LAKESPACE_INTERNAL_TRUSTED_PROXY", "testclient")
    monkeypatch.setattr(engine_api, "write_audit_log", AUDIT)
    AUDIT.reset_mock()
    monkeypatch.setattr(ml_engine_service, "list_models", AsyncMock(return_value=[
        {"model_id": "m-1", "model_name": "demand", "current_version": 3},
    ]))
    app = FastAPI()
    app.include_router(engine_api.router, prefix="/api/v1/internal/ml")
    return TestClient(app)


def _post(client: TestClient, function: str, body: dict, token: str | None = SERVICE_TOKEN):
    return client.post(
        f"/api/v1/internal/ml/functions/{function}", json=body,
        headers={TOKEN_HEADER: token} if token is not None else {},
    )


def test_a_forecast_uses_the_models_current_version(client, monkeypatch) -> None:
    forecast = AsyncMock(return_value={"forecast": [
        {"timestamp": dt.datetime(2026, 1, 2), "series": None, "prediction": np.float64(1.5),
         "lower": float("nan"), "upper": 2.0},
    ]})
    monkeypatch.setattr(ml_engine_service, "forecast_version", forecast)
    response = _post(client, "forecast", {**CALLER, "model": "demand", "horizon": 3})
    assert response.status_code == 200
    assert response.json() == {"rows": [{
        "timestamp": "2026-01-02T00:00:00", "series": None, "prediction": 1.5,
        "lower": None, "upper": 2.0,
    }]}
    args, kwargs = forecast.await_args
    assert args == ("m-1", 3, 3)
    assert kwargs["owner_name"] == "ana" and kwargs["database_name"] == "sales"
    assert kwargs["level"] == 95 and kwargs["series"] is None
    event = AUDIT.await_args.kwargs
    assert (event["event_type"], event["action"], event["object_name"]) == (
        "ML_FUNCTION", "FORECAST", "demand",
    )
    assert event["engine_query_ids"] == ["q-7"] and event["active_role"] == "ANALYST"


def test_a_name_that_is_not_a_model_is_read_as_an_alias(client, monkeypatch) -> None:
    alias = AsyncMock(side_effect=ValueError("Model alias 'x' was not found in this scope"))
    monkeypatch.setattr(ml_engine_service, "forecast_alias", alias)
    response = _post(client, "forecast", {**CALLER, "model": "x", "horizon": 3})
    assert response.status_code == 404
    assert response.json() == {"error": {
        "message": "No model or alias x in sales", "type": "lakespace_ml_function_error",
    }}
    alias.assert_awaited_once()
    assert AUDIT.await_args.kwargs["status"] == "ERROR"


def test_rows_are_scored_in_order_without_echoing_them(client, monkeypatch) -> None:
    predict = AsyncMock(return_value=({}, [np.int64(1), "gold", None], None))
    monkeypatch.setattr(ml_engine_service.runtime, "predict_version", predict)
    rows = [{"visits": 3, "spend": 10.5}, {"visits": 1}, {}]
    response = _post(client, "predict", {**CALLER, "model": "demand", "rows": rows})
    assert response.status_code == 200
    assert response.json() == {"predictions": [1, "gold", None]}
    model_id, version, table = predict.await_args.args
    assert (model_id, version, table.num_rows) == ("m-1", 3, 3)
    assert AUDIT.await_args.kwargs["rows_affected"] == 3

    predict.side_effect = KeyError("secret-row-value")
    response = _post(client, "predict", {**CALLER, "model": "demand", "rows": rows})
    assert response.status_code == 400
    assert "secret-row-value" not in response.text
    predict.side_effect = InvalidMLSpec("Forecast models require forecast_version()")
    response = _post(client, "predict", {**CALLER, "model": "demand", "rows": rows})
    assert response.json()["error"]["message"] == "The model is a forecast model; use FORECAST"


def test_only_the_gateway_is_answered(client) -> None:
    body = {**CALLER, "model": "demand", "horizon": 3}
    assert _post(client, "forecast", body, token="wrong").status_code == 401
    assert _post(client, "forecast", {**body, "horizon": 0}).status_code == 422
    assert _post(client, "forecast", {**body, "extra": 1}).status_code == 422
