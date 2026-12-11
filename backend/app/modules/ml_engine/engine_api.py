"""The internal API that answers the LakeSpace gateway's FORECAST and PREDICT (W5 R11).

What: ``POST /api/v1/internal/ml/functions/forecast`` returns the next periods
of a forecast model, and ``POST /api/v1/internal/ml/functions/predict`` scores
one batch of rows, for the user, active role, current database and query ID
of the statement that called ``TABLE(FORECAST(...))`` or
``TABLE(PREDICT(...))``.

Why: on StarRocks the app read its own ML syntax (``ML_FORECAST``,
``ML_PREDICT``) with its own grammar. On LakeSpace the gateway owns the
syntax, plans the input rows under the caller's role, so grants, row filters
and masks apply before a model sees a row, and asks this service only for
what the app owns: the trained models.

How: the caller is the gateway, checked like every internal endpoint (a
loopback or trusted peer, and the internal token in
``X-LakeSpace-Internal-Token``). ``model`` names a model the user owns in the
database, used at its current version, or else one of the user's aliases
there, or else the one model of that name in the database that another
person shares with the caller's active role (``USAGE`` in the policy store,
``model_access``; several such models are refused, and an alias names one).
An alias may also point at a shared model. Access is checked at each call
with the caller bound as the metadata actor: without it the call is
``404`` (a model the role cannot see) or ``403`` (one it can see), and an
unreadable store is ``503``. A model or alias that does not exist is
``404``; rows the model cannot score, a forecast model given to ``PREDICT``
or a series the model does not know is ``400``; a forecast past the inline budget is ``429``. Refusals use
the form ``{"error": {"type": "lakespace_ml_function_error", "message": ...}}``
with a fixed message that never quotes a row. Every request, answered or
refused, is an audit event under the caller (``ML_FUNCTION``) with the model,
the row count and the statement's query ID, never a row or a prediction.
"""

from __future__ import annotations

import contextlib
import datetime as dt
import logging
import math
import time
from typing import Any

import pyarrow as pa
from fastapi import APIRouter, Depends
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from app.common.audit import write_audit_log
from app.core.metadata_actor import acting_as
from app.modules.access_control.model_access import ModelAccessDenied, ModelAccessUnavailable
from app.modules.access_control.security_context import SecurityContext, SecurityContextError
from app.modules.llm_functions.engine_api import require_gateway_caller

logger = logging.getLogger(__name__)
router = APIRouter()

#: Rows in one ``PREDICT`` request; the gateway sends at most 10000.
MAX_ROWS = 10_000
REFUSAL_KIND = "lakespace_ml_function_error"


class Caller(BaseModel):
    model_config = ConfigDict(extra="forbid")

    user: str = Field(min_length=1, max_length=256)
    role: str = Field(min_length=1, max_length=256)
    database: str = Field(min_length=1, max_length=256)
    query_id: str = Field(min_length=1, max_length=128)
    model: str = Field(min_length=1, max_length=256)


class ForecastCall(Caller):
    horizon: int = Field(ge=1, le=10_000)
    series: str | None = Field(default=None, max_length=1024)
    level: int = Field(default=95, ge=1, le=99)


class PredictCall(Caller):
    rows: list[dict[str, Any]] = Field(max_length=MAX_ROWS)


class Refused(Exception):
    """A request the service answers with a refusal: (status, fixed message)."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


def _refusal(exc: Refused) -> JSONResponse:
    return JSONResponse(
        status_code=exc.status,
        content={"error": {"message": exc.message, "type": REFUSAL_KIND}},
    )


async def _version(call: Caller) -> tuple[str, int] | None:
    """The current version of the user's model named ``call.model`` in the
    database, or ``None`` when there is none (the name may be an alias)."""
    from app.modules.ml_engine.service import ml_engine_service

    actor = SecurityContext(call.user, call.role)
    for model in await ml_engine_service.list_models(
        owner_name=call.user, database_name=call.database, actor=actor,
    ):
        if model.get("model_name") == call.model:
            version = model.get("current_version") or model.get("latest_version")
            if version is None:
                raise Refused(404, f"Model {call.model} has no trained version")
            return str(model["model_id"]), int(version)
    return None


async def _shared(call: Caller) -> tuple[str, int] | None:
    """The current version of the one model named ``call.model`` in the
    database that another person shares with the caller's active role
    (``USAGE`` in the policy store), when the caller has no model or alias of
    that name. Several such models are refused: an alias names one."""
    from app.modules.ml_engine.service import ml_engine_service

    named = [
        model for model in await ml_engine_service.list_visible_models(
            actor=SecurityContext(call.user, call.role), database_name=call.database,
        )
        if model.get("model_name") == call.model and model.get("access") == "usage"
    ]
    if not named:
        return None
    if len(named) > 1:
        raise Refused(404, f"Several models named {call.model} are shared with the active "
                           f"role in {call.database}; use an alias")
    version = named[0].get("current_version") or named[0].get("latest_version")
    if version is None:
        raise Refused(404, f"Model {call.model} has no trained version")
    return str(named[0]["model_id"]), int(version)


def _plain(value: Any) -> Any:
    """A JSON value: numpy scalars as Python values, NaN as null, times as ISO."""
    if hasattr(value, "item") and not isinstance(value, (list, dict, str, bytes)):
        with contextlib.suppress(ValueError, AttributeError):
            value = value.item()
    if isinstance(value, float) and not math.isfinite(value):
        return None
    if isinstance(value, dt.datetime):
        return value.replace(tzinfo=None).isoformat()
    if isinstance(value, dt.date):
        return dt.datetime(value.year, value.month, value.day).isoformat()
    if hasattr(value, "isoformat"):
        return value.isoformat()
    return value


async def _audit(action: str, call: Caller, *, rows: int, status: str, error: str | None,
                 started: float) -> None:
    try:
        await write_audit_log(
            event_type="ML_FUNCTION",
            user_name=call.user,
            active_role=call.role,
            action=action,
            object_type="ML_MODEL",
            object_name=call.model,
            status=status,
            error_message=error,
            duration_ms=int((time.monotonic() - started) * 1000),
            rows_affected=rows,
            database_name=call.database,
            engine_query_ids=[call.query_id],
        )
    except Exception as exc:
        logger.warning("Could not audit ML function %s: %s", action, type(exc).__name__)


def _scoring_refusal(exc: Exception) -> Refused:
    from app.modules.ml_engine.spec import InvalidMLSpec

    if isinstance(exc, Refused):
        return exc
    if isinstance(exc, ModelAccessDenied):
        return Refused(exc.status_code, str(exc))
    if isinstance(exc, ModelAccessUnavailable):
        return Refused(503, str(exc))
    if isinstance(exc, InvalidMLSpec):
        message = str(exc)
        if "Forecast models" in message:
            return Refused(400, "The model is a forecast model; use FORECAST")
        if "series" in message.lower():
            return Refused(400, "The model has no such series")
        return Refused(400, "The model cannot answer this request")
    if type(exc).__name__ == "DataBudgetExceeded":
        return Refused(429, "The forecast is larger than the inline budget")
    if isinstance(exc, (KeyError, ValueError, TypeError, pa.ArrowException)):
        return Refused(400, "The rows do not match the model's features")
    raise exc


def _caller(call: Caller) -> SecurityContext:
    """The statement's user and active role, as the metadata actor of the call."""
    try:
        return SecurityContext(call.user, call.role)
    except SecurityContextError:
        raise Refused(403, "An active role is required") from None


@router.post("/functions/forecast", dependencies=[Depends(require_gateway_caller)])
async def forecast(call: ForecastCall) -> JSONResponse:
    """The next ``horizon`` periods of the caller's forecast model."""
    try:
        actor = _caller(call)
    except Refused as exc:
        await _audit("FORECAST", call, rows=0, status="ERROR", error=exc.message,
                     started=time.monotonic())
        return _refusal(exc)
    with acting_as(actor):
        return await _forecast(call)


async def _forecast(call: ForecastCall) -> JSONResponse:
    from app.modules.ml_engine.service import ml_engine_service

    started = time.monotonic()
    try:
        target = await _version(call)
        try:
            if target is not None:
                result = await ml_engine_service.forecast_version(
                    target[0], target[1], call.horizon, owner_name=call.user,
                    database_name=call.database, level=call.level, series=call.series,
                )
            else:
                try:
                    result = await ml_engine_service.forecast_alias(
                        call.model, call.horizon, owner_name=call.user,
                        database_name=call.database, level=call.level, series=call.series,
                    )
                except ValueError as exc:
                    if "was not found" not in str(exc):
                        raise
                    shared = await _shared(call)
                    if shared is None:
                        raise Refused(
                            404, f"No model or alias {call.model} in {call.database}",
                        ) from exc
                    result = await ml_engine_service.forecast_version(
                        shared[0], shared[1], call.horizon, owner_name=call.user,
                        database_name=call.database, level=call.level, series=call.series,
                    )
        except Exception as exc:
            raise _scoring_refusal(exc) from exc
    except Refused as exc:
        await _audit("FORECAST", call, rows=0, status="ERROR", error=exc.message,
                     started=started)
        return _refusal(exc)
    rows = [
        {key: _plain(row.get(key)) for key in ("timestamp", "series", "prediction",
                                               "lower", "upper")}
        for row in result["forecast"]
    ]
    await _audit("FORECAST", call, rows=len(rows), status="SUCCESS", error=None,
                 started=started)
    return JSONResponse({"rows": rows})


@router.post("/functions/predict", dependencies=[Depends(require_gateway_caller)])
async def predict(call: PredictCall) -> JSONResponse:
    """The caller's model's prediction for each row, in order."""
    try:
        actor = _caller(call)
    except Refused as exc:
        await _audit("PREDICT", call, rows=len(call.rows), status="ERROR", error=exc.message,
                     started=time.monotonic())
        return _refusal(exc)
    with acting_as(actor):
        return await _predict(call)


async def _predict(call: PredictCall) -> JSONResponse:
    from app.modules.ml_engine.service import ml_engine_service

    started = time.monotonic()
    runtime = ml_engine_service.runtime
    try:
        target = await _version(call)
        if not call.rows:
            predictions: list[Any] = []
        else:
            table = pa.Table.from_pylist(call.rows)
            try:
                if target is not None:
                    _, predictions, _ = await runtime.predict_version(
                        target[0], target[1], table, owner_name=call.user,
                        database_name=call.database,
                    )
                else:
                    try:
                        _, predictions, _ = await runtime.predict_alias(
                            call.model, table, owner_name=call.user,
                            database_name=call.database,
                        )
                    except ValueError as exc:
                        if "was not found" not in str(exc):
                            raise
                        shared = await _shared(call)
                        if shared is None:
                            raise Refused(
                                404, f"No model or alias {call.model} in {call.database}",
                            ) from exc
                        _, predictions, _ = await runtime.predict_version(
                            shared[0], shared[1], table, owner_name=call.user,
                            database_name=call.database,
                        )
            except Exception as exc:
                raise _scoring_refusal(exc) from exc
            if len(predictions) != len(call.rows):
                raise Refused(400, "The model did not answer every row")
    except Refused as exc:
        await _audit("PREDICT", call, rows=len(call.rows), status="ERROR", error=exc.message,
                     started=started)
        return _refusal(exc)
    await _audit("PREDICT", call, rows=len(call.rows), status="SUCCESS", error=None,
                 started=started)
    return JSONResponse({"predictions": [_plain(p) for p in predictions]})
