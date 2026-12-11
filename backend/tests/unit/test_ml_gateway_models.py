"""CREATE MODEL on the LakeSpace engine (W5 R11): the gateway's ``model``
detail maps onto the ML engine's training request, as the caller, without the
app's grammar."""

from __future__ import annotations

from unittest.mock import AsyncMock

import pytest

from app.modules.access_control.security_context import SecurityContext
from app.modules.ml_engine import gateway_models
from app.modules.ml_engine.gateway_models import ModelStatementRefused, training_request
from app.modules.ml_engine.spec import MLMode
from app.sql_frontend.engine.analysis import ModelDefinition


def _model(properties: dict, *, name: str = "demand", **flags) -> ModelDefinition:
    return ModelDefinition(name=name, properties=properties, query="SELECT * FROM sales",
                           **flags)


def test_every_property_and_option_reaches_the_training_request() -> None:
    request = training_request(_model({
        "TYPE": "FORECAST", "TARGET": "units", "TIMESTAMP_COLUMN": "day",
        "SERIES": ['"Store"'],
        "OPTIONS": {"ALGORITHM": "AUTO", "HORIZON": "14", "FREQUENCY": "D", "MODE": "FAST",
                    "TEST_SIZE": "0.1", "FEATURES": ["price", "promo"],
                    "HYPERPARAMETERS": '{"seasonality": 7}'},
    }))
    assert request == {
        "model_name": "demand", "model_type": "forecast", "algorithm": "auto",
        "training_sql": "SELECT * FROM sales", "target_column": "units",
        "feature_columns": ["price", "promo"], "hyperparameters": {"seasonality": 7},
        "test_size": 0.1, "timestamp_column": "day", "series_column": "Store",
        "horizon": 14, "frequency": "D", "mode": "interactive",
    }


@pytest.mark.parametrize(("kind", "model_type"), [
    ("ANOMALY", "anomaly_detection"), ("CLUSTERING", "clustering"),
])
def test_unsupervised_types_need_no_target(kind: str, model_type: str) -> None:
    request = training_request(_model({"TYPE": kind}))
    assert request["model_type"] == model_type and request["target_column"] is None
    assert request["test_size"] == 0.2 and request["mode"] == "balanced"


@pytest.mark.parametrize(("properties", "message"), [
    ({"TYPE": "SURVIVAL"}, "CREATE MODEL needs TYPE"),
    ({"TYPE": "REGRESSION"}, "needs TARGET"),
    ({"TYPE": "ANOMALY", "SERIES": ["a", "b"]}, "one SERIES column"),
    ({"TYPE": "ANOMALY", "COMMENT": "x"}, "does not take COMMENT"),
    ({"TYPE": "ANOMALY", "OPTIONS": {"EPOCHS": "3"}}, "OPTIONS does not take EPOCHS"),
    ({"TYPE": "ANOMALY", "OPTIONS": {"HYPERPARAMETERS": "[1]"}}, "a JSON object"),
    ({"TYPE": "ANOMALY", "OPTIONS": {"TEST_SIZE": "1"}}, "TEST_SIZE"),
    ({"TYPE": "FORECAST", "TARGET": "y", "OPTIONS": {"HORIZON": "2.5"}}, "HORIZON"),
    ({"TYPE": "ANOMALY", "OPTIONS": {"MODE": "SLOW"}}, "MODE is"),
])
def test_a_definition_the_engine_cannot_train_is_refused(properties: dict, message: str) -> None:
    with pytest.raises(ModelStatementRefused, match=message):
        training_request(_model(properties))


@pytest.mark.parametrize(("written", "mode"), [
    ("FAST", MLMode.INTERACTIVE), ("balanced", MLMode.BALANCED), ('"BEST"', MLMode.BEST),
])
def test_every_mode_is_one_the_trainer_takes(written: str, mode: MLMode) -> None:
    request = training_request(_model({"TYPE": "ANOMALY", "OPTIONS": {"MODE": written}}))
    assert MLMode(request["mode"]) is mode


def test_a_model_name_has_one_part() -> None:
    with pytest.raises(ModelStatementRefused, match="without a prefix"):
        training_request(_model({"TYPE": "ANOMALY"}, name="sales.public.m"))


CALLER = SecurityContext("ana", "analyst", session_id="s-1", security_context_version=3)


async def _train(monkeypatch, model: ModelDefinition, existing: list[dict]):
    from app.modules.ml_engine.service import ml_engine_service

    listed = AsyncMock(return_value=existing)
    train = AsyncMock(return_value={"model_id": "m-1", "model_name": "demand", "version": 2})
    monkeypatch.setattr(ml_engine_service, "list_models", listed)
    monkeypatch.setattr(ml_engine_service, "train_model", train)
    answer = await gateway_models.train_from_analysis(
        model, security=CALLER, session_id="s-1", database="sales", schema="public",
    )
    return answer, listed, train


async def test_training_runs_as_the_caller_in_the_current_schema(monkeypatch) -> None:
    (columns, rows, outcome), listed, train = await _train(
        monkeypatch, _model({"TYPE": "ANOMALY"}), [],
    )
    assert outcome == "trained" and rows[0][:2] == ["m-1", "demand"]
    assert columns == gateway_models.COLUMNS
    listed.assert_awaited_once_with(owner_name="ana", database_name="sales", actor=CALLER)
    kwargs = train.await_args.kwargs
    assert (kwargs["username"], kwargs["role"], kwargs["password"]) == ("ana", "analyst", "")
    assert (kwargs["database_name"], kwargs["schema_name"]) == ("sales", "public")
    assert kwargs["session_id"] == "s-1" and kwargs["security_context_version"] == 3


async def test_an_existing_model_needs_or_replace(monkeypatch) -> None:
    existing = [{"model_name": "demand"}]
    with pytest.raises(ModelStatementRefused, match="CREATE OR REPLACE MODEL"):
        await _train(monkeypatch, _model({"TYPE": "ANOMALY"}), existing)
    (_, rows, outcome), _, train = await _train(
        monkeypatch, _model({"TYPE": "ANOMALY"}, if_not_exists=True), existing,
    )
    assert outcome == "exists" and rows == [["Model demand already exists"]]
    train.assert_not_awaited()
    (_, _, outcome), _, train = await _train(
        monkeypatch, _model({"TYPE": "ANOMALY"}, or_replace=True), existing,
    )
    assert outcome == "trained"
    train.assert_awaited_once()
