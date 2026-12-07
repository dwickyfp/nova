"""Stage Manager API router — stage CRUD + file operation endpoints.

Endpoints:
  GET    /stages                          → list all stages
  GET    /stages/{id}                     → get stage detail
  POST   /stages                          → create stage
  DELETE /stages/{id}                     → delete stage
  GET    /stages/{id}/files               → list files in stage
  POST   /stages/{id}/files               → upload file
  GET    /stages/{id}/files/{filename}    → download file
  GET    /stages/{id}/attachment/{filename} → a file for a chat attachment (frames F4, M3)
  GET    /stages/attach-availability      → whether the caller can read stage files into a chat
  DELETE /stages/{id}/files/{filename}    → delete file

On LakeSpace the stages are the gateway's (``gateway.py``): each route runs
the stage statement in the caller's gateway session, a stage's ID is its
``object_id``, and file upload and download are refused. A chat attachment
is read with ``GET @stage/path`` in that same session (``attachments.py``).
"""

import hashlib
import logging
from collections.abc import AsyncIterator, Iterator
from contextlib import asynccontextmanager
from typing import Annotated
from urllib.parse import quote

from fastapi import APIRouter, Depends, Form, HTTPException, UploadFile
from fastapi.responses import Response, StreamingResponse

from app.common.audit import write_audit_log
from app.core.deps import get_current_user
from app.core.metadata_scope import actor_for
from app.modules.stages import attachments, gateway
from app.modules.stages.access import StageAccessDenied
from app.modules.stages.schemas import (
    StageCreate,
    StageListResponse,
    StageResponse,
)
from app.modules.stages.service import StagePathError, StageRegistrationError, stage_service

router = APIRouter()
logger = logging.getLogger(__name__)

# Built once so routes can use a module-level dependency instead of calling
# `Depends(...)` in argument defaults (ruff B008). Same pattern as
# `modules/ml_engine/router.py` and `modules/users/router.py`.
require_user = Depends(get_current_user)


async def _authorized_stage(stage_id: str, user: dict, action: str) -> dict:
    """The registration after the gateway allows ``action`` on its schema (404 / 403).

    On LakeSpace, the gateway stage of this ``object_id`` that the active role
    may see; the statement run on it checks ``action`` itself.
    """
    if gateway.on_gateway():
        found = await gateway.find_stage(stage_id, actor_for(user))
        if found is None:
            raise HTTPException(status_code=404, detail="Stage not found")
        return found
    try:
        stage = await stage_service.get_stage(stage_id, actor_for(user), action=action)
    except StageAccessDenied as exc:
        raise HTTPException(status_code=403, detail="Stage access denied") from exc
    if stage is None:
        raise HTTPException(status_code=404, detail="Stage not found")
    return stage


@asynccontextmanager
async def _stage_mutation_audit(
    stage: dict, user: dict, action: str, object_name: str
) -> AsyncIterator[None]:
    encoded_name = object_name.encode("utf-8")
    if len(encoded_name) > 500:
        prefix = encoded_name[:400].decode("utf-8", errors="ignore")
        object_name = f"{prefix}#{hashlib.sha256(encoded_name).hexdigest()}"
    fields = {
        "event_type": "stage",
        "user_name": user["username"],
        "action": action,
        "object_type": "STAGE",
        "object_name": object_name,
        "session_id": user.get("session_id"),
        "database_name": stage.get("database_name"),
        "schema_name": stage.get("schema_name"),
        "active_role": user.get("active_role"),
        "security_context_version": user.get("security_context_version"),
    }
    await write_audit_log(**fields, status="ATTEMPTED")
    status = "ERROR"
    error: str | None = None
    try:
        yield
    except Exception as exc:
        error = type(exc).__name__
        raise
    else:
        status = "SUCCESS"
    finally:
        try:
            await write_audit_log(**fields, status=status, error_message=error)
        except Exception as exc:
            logger.error("Stage audit outcome failed: %s", type(exc).__name__)


# ── Stage CRUD ──────────────────────────────────────────────────


@router.get("", response_model=StageListResponse)
async def list_stages(
    user: dict = require_user,
):
    """List the registered stages in schemas the caller may read."""
    if gateway.on_gateway():
        rows = await gateway.list_stages(actor_for(user))
    else:
        rows = await stage_service.list_stages(actor_for(user))
    stages = [StageResponse(**row) for row in rows]
    return StageListResponse(stages=stages, count=len(stages))


@router.get("/attach-availability")
async def attach_availability(
    user: dict = require_user,
):
    """Whether "From a stage" can read files into a chat for the caller, and the largest file."""
    return await attachments.availability(actor_for(user))


@router.get("/{stage_id}", response_model=StageResponse)
async def get_stage(
    stage_id: str,
    user: dict = require_user,
):
    """Get stage detail by ID."""
    stage = await _authorized_stage(stage_id, user, "read")
    return StageResponse(**stage)


@router.post("", response_model=StageResponse, status_code=201)
async def create_stage(
    body: StageCreate,
    user: dict = require_user,
):
    """Create a new stage."""
    data = body.model_dump()
    actor = actor_for(user)
    async with _stage_mutation_audit(data, user, "CREATE_STAGE", data["name"]):
        if gateway.on_gateway():
            return StageResponse(**await gateway.create_stage(data, actor))
        # The gateway authorizes the schema inside the registration transaction,
        # before the storage connection is checked or anything is written.
        try:
            stage = await stage_service.create_stage(data, actor)
        except StageAccessDenied as exc:
            raise HTTPException(status_code=403, detail="Stage access denied") from exc
        except (StagePathError, StageRegistrationError) as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
    return StageResponse(**stage)


@router.delete("/{stage_id}")
async def delete_stage(
    stage_id: str,
    user: dict = require_user,
):
    """Delete a stage by ID."""
    stage = await _authorized_stage(stage_id, user, "delete")
    async with _stage_mutation_audit(stage, user, "DELETE_STAGE", stage_id):
        if gateway.on_gateway():
            await gateway.drop_stage(stage, actor_for(user))
            return {"success": True, "message": f"Stage '{stage['name']}' deleted"}
        try:
            deleted = await stage_service.delete_stage(stage_id, actor_for(user))
        except StageAccessDenied as exc:
            raise HTTPException(status_code=403, detail="Stage access denied") from exc
        if not deleted:
            raise HTTPException(status_code=404, detail=f"Stage '{stage_id}' not found")
    return {"success": True, "message": f"Stage '{stage_id}' deleted"}


# ── Stage Files ─────────────────────────────────────────────────


@router.get("/{stage_id}/files")
async def list_files(
    stage_id: str,
    prefix: str = "",
    user: dict = require_user,
):
    """List files in a stage's storage path."""
    if gateway.on_gateway():
        stage = await _authorized_stage(stage_id, user, "read")
        files = await gateway.list_files(stage, prefix, actor_for(user))
        return {"files": files, "prefix": prefix, "count": len(files)}
    try:
        if prefix:
            stage_service._safe_relative_path(prefix, field="prefix")
    except StagePathError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    try:
        stage = await _authorized_stage(stage_id, user, "read")
        files = await stage_service.list_files(stage, prefix=prefix)
    except StagePathError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e)) from e
    return {"files": files, "prefix": prefix, "count": len(files)}


@router.post("/{stage_id}/files")
async def upload_file(
    stage_id: str,
    file: UploadFile,
    user: dict = require_user,
    path: Annotated[str, Form()] = "",
):
    """Upload a file to the stage's storage path."""
    if gateway.on_gateway():
        raise HTTPException(status_code=400, detail=gateway.NO_FILE_TRANSFER)
    try:
        filename = stage_service._safe_relative_path(file.filename or "unknown")
        if path:
            folder = stage_service._safe_relative_path(path, field="folder")
            filename = f"{folder}/{filename}"
    except StagePathError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    try:
        stage = await _authorized_stage(stage_id, user, "write")
        async with _stage_mutation_audit(
            stage, user, "UPLOAD_STAGE_FILE", f"{stage_id}/{filename}"
        ):
            result = await stage_service.upload_stream(stage, filename, file.file)
    except StagePathError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e)) from e
    return {"success": True, "file": result}


@router.get("/{stage_id}/attachment/{filename:path}")
async def read_attachment(
    stage_id: str,
    filename: str,
    user: dict = require_user,
):
    """A stage file for a chat attachment, within the composer's type and size limits.

    The stage must be one the caller's active role can read. The file is
    refused before it is read when its type or size is over the limit.
    """
    try:
        media_type = attachments.media_type(filename)
        if gateway.on_gateway():
            # The gateway says first whether it serves GET; nothing else runs where it does not.
            served = await attachments.availability(actor_for(user))
            if not served["available"]:
                raise attachments.StageAttachmentError(attachments.UNAVAILABLE, status_code=501)
            stage = await _authorized_stage(stage_id, user, "read")
            content = await attachments.read_gateway(
                stage, filename, actor_for(user), int(served["max_bytes"])
            )
        else:
            stage_service._safe_relative_path(filename)
            stage = await _authorized_stage(stage_id, user, "read")
            try:
                content = await attachments.read_registered(stage, filename)
            except attachments.StageAttachmentError:
                raise
            except Exception as exc:
                raise HTTPException(
                    status_code=404, detail="The file was not found in the stage"
                ) from exc
    except attachments.StageAttachmentError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.message) from exc
    except (StagePathError, gateway.GatewayStageError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return Response(content=content, media_type=media_type)


@router.get("/{stage_id}/files/{filename:path}")
async def download_file(
    stage_id: str,
    filename: str,
    user: dict = require_user,
):
    """Download a file from the stage's storage path."""
    if gateway.on_gateway():
        raise HTTPException(status_code=400, detail=gateway.NO_FILE_TRANSFER)
    try:
        stage_service._safe_relative_path(filename)
    except StagePathError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    stage = await _authorized_stage(stage_id, user, "read")
    try:
        body = await stage_service.open_file(stage, filename)
    except StagePathError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e)) from e
    except Exception as e:
        raise HTTPException(status_code=404, detail=f"File '{filename}' not found") from e

    def chunks() -> Iterator[bytes]:
        try:
            yield from body.iter_chunks(chunk_size=64 * 1024)
        finally:
            body.close()

    download_name = quote(filename.split("/")[-1], safe="")
    return StreamingResponse(
        chunks(),
        media_type="application/octet-stream",
        headers={"Content-Disposition": f"attachment; filename*=UTF-8''{download_name}"},
    )


@router.delete("/{stage_id}/files/{filename:path}")
async def delete_file(
    stage_id: str,
    filename: str,
    user: dict = require_user,
):
    """Delete a file from the stage's storage path."""
    if gateway.on_gateway():
        stage = await _authorized_stage(stage_id, user, "delete")
        async with _stage_mutation_audit(
            stage, user, "DELETE_STAGE_FILE", f"{stage_id}/{filename}"
        ):
            try:
                await gateway.remove_file(stage, filename, actor_for(user))
            except LookupError as exc:
                raise HTTPException(status_code=404, detail=str(exc)) from exc
        return {"success": True, "message": f"File '{filename}' deleted"}
    try:
        stage_service._safe_relative_path(filename)
    except StagePathError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    try:
        stage = await _authorized_stage(stage_id, user, "delete")
        async with _stage_mutation_audit(
            stage, user, "DELETE_STAGE_FILE", f"{stage_id}/{filename}"
        ):
            await stage_service.delete_file(stage, filename)
    except StagePathError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e)) from e
    return {"success": True, "message": f"File '{filename}' deleted"}
