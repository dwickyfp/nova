"""ML Engine API router — model training, prediction, and management endpoints.

Endpoints under /api/v1/ml:
  POST   /train                    → train a new model
  POST   /predict                  → single prediction
  POST   /predict/batch            → batch prediction via SQL
  GET    /models                   → list the models the caller may see
  GET    /models/{model_id}        → model detail with versions
  DELETE /models/{model_id}        → delete model
  GET    /aliases                  → list model aliases
  POST   /aliases                  → create/update alias
  DELETE /aliases/{alias_name}     → delete alias
"""

from fastapi import APIRouter, Depends, HTTPException

from app.common.metadata_actors import owner_actor
from app.core.deps import get_current_user
from app.core.security import session_password
from app.modules.access_control import model_access
from app.modules.access_control.model_access import ModelAccessDenied, ModelAccessUnavailable
from app.modules.access_control.security_context import SecurityContext, SecurityContextError
from app.modules.ml_engine.schemas import (
    BatchPredictRequest,
    BatchPredictResponse,
    DeleteModelResponse,
    ForecastRequest,
    ForecastResponse,
    MLExecuteRequest,
    MLExecuteResponse,
    ModelAliasCreate,
    ModelAliasListResponse,
    ModelAliasResponse,
    ModelDescriptionUpdate,
    ModelDetailResponse,
    ModelListResponse,
    PredictRequest,
    PredictResponse,
    PromoteRunRequest,
    TrainModelRequest,
    TrainModelResponse,
    VersionForecastRequest,
    VersionPredictRequest,
    VersionPredictResponse,
)
from app.modules.ml_engine.service import ml_engine_service
from app.modules.ml_engine.spec import MLExecutionSpec, MLMode, MLSecurityContext, MLTask
from app.modules.query.admission import Admitted
from app.modules.query.sql_pipeline import redact_for_output
from app.sql_frontend.engine.lakespace import ModelCreationRefused

router = APIRouter()

# Built once so routes can use a module-level dependency instead of calling
# `Depends(...)` in argument defaults (ruff B008). Same pattern as
# `users/router.py`.
require_user = Depends(get_current_user)


def _tenant_options(user: dict) -> dict:
    tenant = user.get("tenant", "default")
    return {"tenant": tenant} if tenant != "default" else {}


def _actor(user: dict) -> SecurityContext:
    """The signed-in caller as the metadata actor; fails closed without one role."""
    try:
        return owner_actor(
            user.get("username"),
            user.get("active_role"),
            security_context_version=int(user.get("security_context_version") or 1),
        )
    except SecurityContextError:
        raise HTTPException(status_code=403, detail="An active role is required") from None


#: Refusals of the model access check (``model_access``), answered before any
#: generic handler: 404 for a model the caller may not see, 403 for one it may
#: see but not use or change, 503 when the policy store could not be read.
ModelAccessRefusal = (ModelAccessDenied, ModelAccessUnavailable)


def _access_refusal(exc: ModelAccessDenied | ModelAccessUnavailable) -> HTTPException:
    return HTTPException(status_code=exc.status_code, detail=str(exc))


async def _require_model(user: dict, model_id: str, need: model_access.Need) -> None:
    """Refuse unless the caller may ``need`` the model (``model_access``)."""
    actor = _actor(user)
    try:
        row = await ml_engine_service.repository.model_row(
            model_id, tenant=user.get("tenant", "default"), actor=actor
        )
        if row is None:
            raise HTTPException(status_code=404, detail=model_access.NOT_FOUND)
        await model_access.require(need, actor, row)
    except ModelAccessRefusal as exc:
        raise _access_refusal(exc) from None


def _caller_credentials(user: dict) -> str:
    """The decrypted StarRocks password from the caller's session.

    ML routes that run caller-supplied SQL must forward this so the statement
    executes on the caller's engine connection. A session whose credential
    cannot be decrypted fails closed with 401 rather than letting the service
    fall back to the root connection (NOVA-104, NOVA-118).
    """
    try:
        return session_password(user["encrypted_password"])
    except (KeyError, TypeError, ValueError) as exc:
        raise HTTPException(
            status_code=401,
            detail="No user connection is available for this request",
        ) from exc


# ── Training ──────────────────────────────────────────────────


@router.post("/train", response_model=TrainModelResponse, dependencies=[Admitted])
async def train_model(
    req: TrainModelRequest,
    user: dict = require_user,
):
    """Train a classical ML model using data from a SQL query."""
    password = _caller_credentials(user)
    try:
        result = await ml_engine_service.train_model(
            model_name=req.model_name,
            model_type=req.model_type,
            algorithm=req.algorithm,
            training_sql=req.training_sql,
            target_column=req.target_column,
            feature_columns=req.feature_columns,
            hyperparameters=req.hyperparameters,
            test_size=req.test_size,
            validation_size=req.validation_size,
            group_column=req.group_column,
            metric=req.metric,
            database_name=req.database_name,
            created_by=user["username"],
            username=user["username"],
            password=password,
            role=user.get("active_role"),
            security_context_version=user.get("security_context_version", 1),
            timestamp_column=req.timestamp_column,
            series_column=req.series_column,
            horizon=req.horizon,
            frequency=req.frequency,
            mode=req.mode,
            session_id=user.get("session_id"),
            **_tenant_options(user),
        )
        return result
    except ModelCreationRefused as e:
        raise HTTPException(status_code=403, detail=redact_for_output(e.message)) from e
    except ValueError as e:
        raise HTTPException(status_code=400, detail=redact_for_output(str(e))) from e
    except Exception as e:
        raise HTTPException(
            status_code=500,
            detail=f"Training failed: {redact_for_output(str(e))}",
        ) from e


# ── Prediction ────────────────────────────────────────────────


@router.post("/predict", response_model=PredictResponse)
async def predict(
    req: PredictRequest,
    user: dict = require_user,
):
    """Run a single prediction using a trained model."""
    try:
        result = await ml_engine_service.predict(
            req.model_alias,
            req.features,
            owner_name=user["username"],
            database_name=req.database_name,
            **_tenant_options(user),
        )
        return result
    except ModelAccessRefusal as e:
        raise _access_refusal(e) from None
    except ValueError as e:
        raise HTTPException(status_code=404, detail=redact_for_output(str(e))) from e
    except Exception as e:
        raise HTTPException(
            status_code=500,
            detail=f"Prediction failed: {redact_for_output(str(e))}",
        ) from e


@router.post("/predict/version", response_model=VersionPredictResponse)
async def predict_version(req: VersionPredictRequest, user: dict = require_user):
    """Run one explicit immutable version for reproducible inference."""
    try:
        return await ml_engine_service.predict_version(
            req.model_id,
            req.version,
            req.features,
            owner_name=user["username"],
            database_name=req.database_name,
            **_tenant_options(user),
        )
    except ModelAccessRefusal as exc:
        raise _access_refusal(exc) from None
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=redact_for_output(str(exc))) from exc


@router.post("/predict/batch", response_model=BatchPredictResponse, dependencies=[Admitted])
async def batch_predict(
    req: BatchPredictRequest,
    user: dict = require_user,
):
    """Run batch predictions using features from a SQL query."""
    # `prediction_sql` is caller-supplied and must run on the caller's StarRocks
    # connection; forwarding no identity let it execute as root, exposing
    # cross-tenant and system data and allowing DDL/DML/SET ROLE as a superuser
    # (NOVA-118). `_caller_credentials` fails closed when the session carries no
    # readable credential.
    password = _caller_credentials(user)
    try:
        result = await ml_engine_service.batch_predict(
            model_alias=req.model_alias,
            prediction_sql=req.prediction_sql,
            database_name=req.database_name,
            username=user["username"],
            password=password,
            role=user.get("active_role"),
            **_tenant_options(user),
        )
        return result
    except ModelAccessRefusal as e:
        raise _access_refusal(e) from None
    except ValueError as e:
        raise HTTPException(status_code=404, detail=redact_for_output(str(e))) from e
    except Exception as e:
        raise HTTPException(
            status_code=500,
            detail=f"Batch prediction failed: {redact_for_output(str(e))}",
        ) from e


@router.post("/forecast", response_model=ForecastResponse, dependencies=[Admitted])
async def forecast(req: ForecastRequest, user: dict = require_user):
    """Forecast a future horizon from a persisted forecast alias."""
    try:
        return await ml_engine_service.forecast_alias(
            req.model_alias,
            req.horizon,
            owner_name=user["username"],
            database_name=req.database_name,
            level=req.confidence_level,
            series=req.series,
            **_tenant_options(user),
        )
    except ModelAccessRefusal as exc:
        raise _access_refusal(exc) from None
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=redact_for_output(str(exc))) from exc


@router.post("/predict/materialize", dependencies=[Admitted])
async def materialize_prediction(req: BatchPredictRequest, user: dict = require_user):
    from app.common.audit import write_audit_log

    security = MLSecurityContext(
        username=user["username"],
        password=_caller_credentials(user),
        database=req.database_name,
        role=user.get("active_role"),
        tenant=user.get("tenant", "default"),
        security_context_version=user.get("security_context_version", 1),
        session_id=user.get("session_id"),
    )
    try:
        result = await ml_engine_service.materialize_prediction(
            req.model_alias, req.prediction_sql, security
        )
    except ModelAccessRefusal as exc:
        # The access check audited the refusal.
        raise _access_refusal(exc) from None
    except Exception as exc:
        await write_audit_log(
            event_type="ml",
            user_name=user["username"],
            action="materialize_prediction",
            object_type="ml_model",
            object_name=req.model_alias,
            status="ERROR",
            error_message=redact_for_output(str(exc)),
        )
        raise HTTPException(status_code=400, detail=redact_for_output(str(exc))) from exc
    await write_audit_log(
        event_type="ml",
        user_name=user["username"],
        action="materialize_prediction",
        object_type="ml_model",
        object_name=req.model_alias,
        status="SUCCESS",
        rows_affected=result["total_rows"],
    )
    return result


@router.get("/results/{run_id}")
async def result_page(
    run_id: str,
    part: int = 0,
    database_name: str | None = None,
    schema_name: str | None = None,
    user: dict = require_user,
):
    try:
        return await ml_engine_service.result_page(
            run_id,
            part,
            MLSecurityContext(
                username=user["username"],
                password="",
                database=database_name,
                schema=schema_name,
                role=user.get("active_role"),
                tenant=user.get("tenant", "default"),
                security_context_version=user.get("security_context_version", 1),
                session_id=user.get("session_id"),
            ),
        )
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=redact_for_output(str(exc))) from exc


@router.post("/forecast/version", response_model=ForecastResponse, dependencies=[Admitted])
async def forecast_version(req: VersionForecastRequest, user: dict = require_user):
    """Forecast from one immutable persisted model version."""
    try:
        return await ml_engine_service.forecast_version(
            req.model_id,
            req.version,
            req.horizon,
            owner_name=user["username"],
            database_name=req.database_name,
            level=req.confidence_level,
            series=req.series,
            **_tenant_options(user),
        )
    except ModelAccessRefusal as exc:
        raise _access_refusal(exc) from None
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=redact_for_output(str(exc))) from exc


# ── Model Management ──────────────────────────────────────────


@router.get("/models", response_model=ModelListResponse)
async def list_models(
    database_name: str | None = None,
    user: dict = require_user,
):
    """The models the caller may see: their own, those shared with their
    active role (``USAGE`` in the policy store) and, for ``ACCOUNTADMIN``,
    every model. Each carries ``access`` (``owner``, ``usage`` or
    ``administrator``)."""
    try:
        models = await ml_engine_service.list_visible_models(
            actor=_actor(user),
            database_name=database_name,
            **_tenant_options(user),
        )
    except ModelAccessUnavailable as exc:
        raise _access_refusal(exc) from None
    if models:
        usage = await ml_engine_service.repository.prediction_usage(
            [model["model_id"] for model in models], _actor(user)
        )
        by_id = {row["model_id"]: row for row in usage}
        training = await ml_engine_service.repository.training_versions(
            [model["model_id"] for model in models], _actor(user)
        )
        running = {row["model_id"]: row for row in training}
        models = [
            {**model, **by_id.get(model["model_id"], {}), **running.get(model["model_id"], {})}
            for model in models
        ]
    return {"models": models, "count": len(models)}


@router.patch("/models/{model_id}/description", status_code=204)
async def update_model_description(
    model_id: str, req: ModelDescriptionUpdate, user: dict = require_user,
):
    await _require_model(user, model_id, "manage")
    updated = await ml_engine_service.repository.update_description(
        _actor(user), model_id, user.get("tenant", "default"),
        req.description, req.expected_revision,
    )
    if not updated:
        raise HTTPException(409, "The model changed or is unavailable. Refresh the model list.")


@router.get("/models/{model_id}", response_model=ModelDetailResponse)
async def get_model(
    model_id: str,
    database_name: str | None = None,
    user: dict = require_user,
):
    """Model detail with all versions, for a model the caller may see."""
    try:
        result = await ml_engine_service.get_model(
            model_id,
            owner_name=user["username"],
            database_name=database_name,
            actor=_actor(user),
            **_tenant_options(user),
        )
    except ModelAccessRefusal as exc:
        raise _access_refusal(exc) from None
    if not result:
        raise HTTPException(status_code=404, detail="Model not found")
    return result


@router.get("/models/{model_id}/versions/{version}/lineage")
async def model_lineage(model_id: str, version: int, user: dict = require_user):
    from app.modules.intelligence.feature_store import feature_store

    await _require_model(user, model_id, "see")
    return await feature_store.model_lineage(model_id, version, user)


@router.delete("/models/{model_id}", response_model=DeleteModelResponse)
async def delete_model(
    model_id: str,
    database_name: str | None = None,
    user: dict = require_user,
):
    """Delete a model and all its versions."""
    try:
        return await ml_engine_service.delete_model(
            model_id,
            actor=_actor(user),
            database_name=database_name,
            **_tenant_options(user),
        )
    except ModelAccessRefusal as exc:
        raise _access_refusal(exc) from None
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=redact_for_output(str(exc))) from exc
    except OSError:
        raise HTTPException(
            status_code=503, detail="Model artifacts could not be removed; retry deletion"
        ) from None


# ── Aliases ───────────────────────────────────────────────────


@router.get("/aliases", response_model=ModelAliasListResponse)
async def list_aliases(
    database_name: str | None = None,
    user: dict = require_user,
):
    """List all model aliases."""
    aliases = await ml_engine_service.list_aliases(
        owner_name=user["username"],
        database_name=database_name,
        actor=_actor(user),
        **_tenant_options(user),
    )
    return {"aliases": aliases, "count": len(aliases)}


@router.post("/aliases", response_model=ModelAliasResponse)
async def create_alias(
    req: ModelAliasCreate,
    user: dict = require_user,
):
    """Create or update a model alias."""
    try:
        return await ml_engine_service.create_alias(
            req.alias_name,
            req.model_id,
            req.version,
            actor=_actor(user),
            database_name=req.database_name,
            **_tenant_options(user),
        )
    except ModelAccessRefusal as e:
        raise _access_refusal(e) from None
    except ValueError as e:
        raise HTTPException(status_code=400, detail=redact_for_output(str(e))) from e


@router.delete("/aliases/{alias_name}")
async def delete_alias(
    alias_name: str,
    database_name: str | None = None,
    user: dict = require_user,
):
    """Delete a model alias."""
    return await ml_engine_service.delete_alias(
        alias_name,
        actor=_actor(user),
        database_name=database_name,
        **_tenant_options(user),
    )


@router.get("/jobs/{job_id}")
async def training_job(job_id: str, user: dict = require_user):
    """Status of a training job queued for the worker, for the session that queued it."""
    from app.modules.ml_engine.jobs import ml_job_repo, public_status, session_fingerprint

    job = await ml_job_repo.get(_actor(user), job_id)
    if (
        job is None
        or job["actor"] != user["username"]
        or job["active_role"] != user.get("active_role")
        or int(job["security_context_version"]) != int(user.get("security_context_version") or 1)
        or job["session_fingerprint"] != session_fingerprint(user.get("session_id") or "")
    ):
        # One answer for "no such job" and "not yours": do not confirm job ids.
        raise HTTPException(status_code=404, detail="Training job not found")
    return public_status(job)


@router.post("/execute", response_model=MLExecuteResponse, dependencies=[Admitted])
async def execute_ml(req: MLExecuteRequest, user: dict = require_user):
    """Execute deterministic persistent or ephemeral ML as the requesting user."""
    password = _caller_credentials(user)
    try:
        result = await ml_engine_service.execute(
            MLExecutionSpec(
                task=MLTask(req.task),
                input_sql=req.input_sql,
                security=MLSecurityContext(
                    username=user["username"],
                    password=password,
                    database=req.database_name,
                    schema=req.schema_name,
                    role=user.get("active_role"),
                    tenant=user.get("tenant", "default"),
                    security_context_version=user.get("security_context_version", 1),
                    session_id=user.get("session_id"),
                ),
                mode=MLMode(req.mode),
                persist=req.persist,
                model_name=req.model_name,
                algorithm=req.algorithm,
                feature_columns=tuple(req.feature_columns or ()),
                target_column=req.target_column,
                timestamp_column=req.timestamp_column,
                series_column=req.series_column,
                row_identifier=req.row_identifier,
                horizon=req.horizon,
                frequency=req.frequency,
                metric=req.metric,
                parameters=req.parameters,
            )
        )
        return result.__dict__
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=redact_for_output(str(exc))) from exc


@router.post("/runs/{run_id}/promote", response_model=MLExecuteResponse, dependencies=[Admitted])
async def promote_run(
    run_id: str,
    req: PromoteRunRequest,
    user: dict = require_user,
):
    """Promote a live ephemeral run without retraining."""
    result = await ml_engine_service.promote(
        run_id,
        model_name=req.model_name,
        security=MLSecurityContext(
            username=user["username"],
            password=_caller_credentials(user),
            database=req.database_name,
            schema=req.schema_name,
            role=user.get("active_role"),
            tenant=user.get("tenant", "default"),
            security_context_version=user.get("security_context_version", 1),
            session_id=user.get("session_id"),
        ),
    )
    return result.__dict__
