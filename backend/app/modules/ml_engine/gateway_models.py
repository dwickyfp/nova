"""``CREATE MODEL`` on the LakeSpace engine (W5 R11): the gateway parses, the app trains.

What: ``CREATE [OR REPLACE] MODEL [IF NOT EXISTS] name TYPE = ... [TARGET = ...]
[TIMESTAMP_COLUMN = ...] [SERIES = (...)] [OPTIONS = (...)] AS query`` trains a
model with the app's ML engine, from the ``model`` detail of the gateway's
statement analysis.

Why: the gateway owns LakeSpace SQL, so the app no longer reads model
definitions with its own grammar. The app still trains and stores models, and
``ml_engine_service.train_model`` asks the gateway's ``AuthorizeCreateModel``
(``CREATE MODEL`` on the current schema) before it reads any data.

How: the properties map onto the training request. ``TYPE`` is ``FORECAST``,
``CLASSIFICATION``, ``REGRESSION``, ``ANOMALY`` (anomaly detection) or
``CLUSTERING``; ``SERIES`` names at most one column; ``OPTIONS`` takes
``ALGORITHM``, ``FEATURES``, ``HYPERPARAMETERS`` (a JSON object as text),
``TEST_SIZE``, ``HORIZON``, ``FREQUENCY`` and ``MODE`` (``FAST`` trains on the
engine's interactive budget). A model belongs to the
current database, so its name has one part. ``CREATE MODEL`` refuses a model
that exists, ``OR REPLACE`` trains a new version of it and ``IF NOT EXISTS``
leaves it as it is. The training query runs as the caller on the gateway.
Anything else is refused with ``ModelStatementRefused``; nothing is ignored.
"""

from __future__ import annotations

import json
from typing import Any

from app.modules.access_control.security_context import SecurityContext
from app.sql_frontend.engine.analysis import ModelDefinition

#: ``TYPE`` values and the model type the ML engine trains.
TYPES = {
    "FORECAST": "forecast",
    "CLASSIFICATION": "classification",
    "REGRESSION": "regression",
    "ANOMALY": "anomaly_detection",
    "CLUSTERING": "clustering",
}
_PROPERTIES = frozenset({"TYPE", "TARGET", "TIMESTAMP_COLUMN", "SERIES", "OPTIONS"})
_OPTIONS = frozenset({
    "ALGORITHM", "FEATURES", "HYPERPARAMETERS", "TEST_SIZE", "HORIZON", "FREQUENCY", "MODE",
})
#: ``MODE`` values and the ML engine's mode (:class:`~app.modules.ml_engine.spec.MLMode`).
#: ``FAST`` is the SQL word for the engine's ``interactive`` budget.
MODES = {"FAST": "interactive", "BALANCED": "balanced", "BEST": "best"}


class ModelStatementRefused(ValueError):
    """A ``CREATE MODEL`` the app cannot train as written."""


def _name(value: Any, what: str) -> str:
    """One column or model name as the engine prints it: unquoted folded to
    lower case, a ``"quoted"`` name kept."""
    from app.modules.task_orchestration.ddl import TaskDDLError
    from app.modules.task_orchestration.gateway_ddl import _parts

    if not isinstance(value, str) or not value:
        raise ModelStatementRefused(f"{what} is a name")
    try:
        parts = _parts(value)
    except TaskDDLError as exc:
        raise ModelStatementRefused(f"{what} is a name") from exc
    if len(parts) != 1:
        raise ModelStatementRefused(f"{what} takes a name without a prefix")
    return parts[0]


def _text(value: Any, what: str) -> str:
    if isinstance(value, str) and value:
        return value
    raise ModelStatementRefused(f"{what} is text")


def _number(value: Any, what: str) -> float:
    try:
        return float(value)
    except (TypeError, ValueError) as exc:
        raise ModelStatementRefused(f"{what} is a number") from exc


def training_request(model: ModelDefinition) -> dict[str, Any]:
    """The ``train_model`` arguments the definition asks for."""
    properties = {key.upper(): value for key, value in model.properties.items()}
    unknown = sorted(set(properties) - _PROPERTIES)
    if unknown:
        raise ModelStatementRefused(
            f"CREATE MODEL does not take {', '.join(unknown)} on the LakeSpace engine"
        )
    kind = str(properties.get("TYPE", "")).strip('"').upper()
    if kind not in TYPES:
        raise ModelStatementRefused(
            "CREATE MODEL needs TYPE = FORECAST, CLASSIFICATION, REGRESSION, ANOMALY "
            "or CLUSTERING"
        )
    model_type = TYPES[kind]
    target = properties.get("TARGET")
    if model_type in {"classification", "regression", "forecast"} and target is None:
        raise ModelStatementRefused(f"CREATE MODEL TYPE = {kind} needs TARGET")
    series = properties.get("SERIES")
    if series is not None:
        if not isinstance(series, list) or len(series) > 1:
            raise ModelStatementRefused("CREATE MODEL takes one SERIES column")
        series = series[0] if series else None
    options = properties.get("OPTIONS") or {}
    if not isinstance(options, dict):
        raise ModelStatementRefused("OPTIONS is a list of NAME = value")
    options = {key.upper(): value for key, value in options.items()}
    unknown = sorted(set(options) - _OPTIONS)
    if unknown:
        raise ModelStatementRefused(f"OPTIONS does not take {', '.join(unknown)}")

    hyperparameters = None
    if "HYPERPARAMETERS" in options:
        try:
            hyperparameters = json.loads(_text(options["HYPERPARAMETERS"], "HYPERPARAMETERS"))
        except json.JSONDecodeError as exc:
            raise ModelStatementRefused(f"HYPERPARAMETERS is not JSON: {exc.msg}") from exc
        if not isinstance(hyperparameters, dict):
            raise ModelStatementRefused("HYPERPARAMETERS is a JSON object")
    features = options.get("FEATURES")
    if features is not None:
        if not isinstance(features, list) or not features:
            raise ModelStatementRefused("FEATURES is a list of columns")
        features = [_name(item, "FEATURES") for item in features]
    test_size = _number(options.get("TEST_SIZE", 0.2), "TEST_SIZE")
    if not 0 <= test_size < 1:
        raise ModelStatementRefused("TEST_SIZE is at least 0 and below 1")
    horizon = None
    if "HORIZON" in options:
        horizon_value = _number(options["HORIZON"], "HORIZON")
        if horizon_value < 1 or horizon_value != int(horizon_value):
            raise ModelStatementRefused("HORIZON is a positive whole number")
        horizon = int(horizon_value)
    mode = MODES.get(str(options.get("MODE", "BALANCED")).strip('"').upper())
    if mode is None:
        raise ModelStatementRefused("MODE is FAST, BALANCED or BEST")
    return {
        "model_name": _name(model.name, "The model"),
        "model_type": model_type,
        "algorithm": str(options.get("ALGORITHM", "auto")).strip('"').lower(),
        "training_sql": model.query,
        "target_column": None if target is None else _name(target, "TARGET"),
        "feature_columns": features,
        "hyperparameters": hyperparameters,
        "test_size": test_size,
        "timestamp_column": (
            None if properties.get("TIMESTAMP_COLUMN") is None
            else _name(properties["TIMESTAMP_COLUMN"], "TIMESTAMP_COLUMN")
        ),
        "series_column": None if series is None else _name(series, "SERIES"),
        "horizon": horizon,
        "frequency": (
            None if "FREQUENCY" not in options else _text(options["FREQUENCY"], "FREQUENCY")
        ),
        "mode": mode,
    }


#: The result's columns, as ``CREATE ML_MODEL`` answered them.
COLUMNS = [
    "model_id", "model_name", "model_type", "algorithm", "version", "status",
    "training_rows", "feature_columns", "metrics",
]


async def train_from_analysis(
    model: ModelDefinition,
    *,
    security: SecurityContext,
    session_id: str | None,
    database: str | None,
    schema: str | None,
    tenant: str = "default",
) -> tuple[list[str], list[list[Any]], str]:
    """Train the model as the caller; the result's columns, rows and a summary."""
    from app.modules.ml_engine.service import ml_engine_service

    request = training_request(model)
    if model.or_replace and model.if_not_exists:
        raise ModelStatementRefused("CREATE MODEL takes OR REPLACE or IF NOT EXISTS, not both")
    tenant_options: dict[str, Any] = {"tenant": tenant} if tenant != "default" else {}
    existing = [
        row for row in await ml_engine_service.list_models(
            owner_name=security.principal, database_name=database, actor=security,
            **tenant_options,
        )
        if row.get("model_name") == request["model_name"]
    ]
    if existing and model.if_not_exists:
        return ["status"], [[f"Model {request['model_name']} already exists"]], "exists"
    if existing and not model.or_replace:
        raise ModelStatementRefused(
            f"Model {request['model_name']} already exists; "
            "CREATE OR REPLACE MODEL trains a new version"
        )
    result = await ml_engine_service.train_model(
        **request,
        database_name=database,
        schema_name=schema,
        created_by=security.principal,
        username=security.principal,
        # The gateway signs the caller in by identity; no password is used.
        password="",
        role=security.active_role,
        security_context_version=security.security_context_version,
        session_id=session_id,
        **tenant_options,
    )
    row = [
        result.get("model_id"), result.get("model_name"), result.get("model_type"),
        result.get("algorithm"), result.get("version"), result.get("status"),
        result.get("training_rows"), json.dumps(result.get("feature_columns", [])),
        json.dumps(result.get("metrics", {})),
    ]
    return COLUMNS, [row], "trained"
