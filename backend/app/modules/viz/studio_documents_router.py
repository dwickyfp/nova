"""``/api/v1/studio/artifacts``: Studio artifacts (sheets, docs, slides, …).

Routes validate input and map refusals; behaviour lives in
:mod:`app.modules.viz.studio_documents`. Every route runs as the caller.
"""

from __future__ import annotations

from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Path

from app.core.deps import get_current_user

from .studio_documents import (
    AccessRequest,
    ArtifactError,
    CreateRequest,
    FavoriteRequest,
    RestoreRequest,
    ReviewRequest,
    ReviseRequest,
    RunRequest,
    SharingRequest,
    StudioArtifactService,
)
from .studio_documents_store import WorkspaceArtifactRepository

router = APIRouter()
CurrentUser = Annotated[dict, Depends(get_current_user)]
ArtifactPath = Annotated[str, Path(pattern=r"^[0-9a-fA-F\-]{36}$")]

service = StudioArtifactService(WorkspaceArtifactRepository())


def _refusal(error: ArtifactError) -> HTTPException:
    return HTTPException(status_code=error.status_code,
                         detail={"code": error.code, "message": str(error.message)})


@router.get("")
async def list_artifacts(user: CurrentUser) -> dict[str, Any]:
    try:
        return {"artifacts": await service.list_artifacts(user)}
    except ArtifactError as error:
        raise _refusal(error) from None


@router.post("", status_code=201)
async def create_artifact(body: CreateRequest, user: CurrentUser) -> dict[str, Any]:
    try:
        return await service.create(user, body)
    except ArtifactError as error:
        raise _refusal(error) from None


@router.get("/{artifact_id}")
async def get_artifact(artifact_id: ArtifactPath, user: CurrentUser) -> dict[str, Any]:
    try:
        return await service.get(user, artifact_id)
    except ArtifactError as error:
        raise _refusal(error) from None


@router.delete("/{artifact_id}")
async def delete_artifact(artifact_id: ArtifactPath, user: CurrentUser) -> dict[str, Any]:
    try:
        await service.delete(user, artifact_id)
        return {"success": True}
    except ArtifactError as error:
        raise _refusal(error) from None


@router.post("/{artifact_id}/revisions")
async def revise_artifact(artifact_id: ArtifactPath, body: ReviseRequest,
                          user: CurrentUser) -> dict[str, Any]:
    try:
        return await service.revise(user, artifact_id, body)
    except ArtifactError as error:
        raise _refusal(error) from None


@router.get("/{artifact_id}/revisions")
async def list_revisions(artifact_id: ArtifactPath, user: CurrentUser) -> dict[str, Any]:
    try:
        return {"revisions": await service.revisions(user, artifact_id)}
    except ArtifactError as error:
        raise _refusal(error) from None


@router.get("/{artifact_id}/revisions/{revision}")
async def get_revision(artifact_id: ArtifactPath, revision: Annotated[int, Path(ge=1)],
                       user: CurrentUser) -> dict[str, Any]:
    try:
        return await service.revision(user, artifact_id, revision)
    except ArtifactError as error:
        raise _refusal(error) from None


@router.post("/{artifact_id}/runs")
async def record_run(artifact_id: ArtifactPath, body: RunRequest,
                     user: CurrentUser) -> dict[str, Any]:
    try:
        return await service.record_run(user, artifact_id, body)
    except ArtifactError as error:
        raise _refusal(error) from None


@router.post("/{artifact_id}/review")
async def review_changes(artifact_id: ArtifactPath, body: ReviewRequest,
                         user: CurrentUser) -> dict[str, Any]:
    try:
        return await service.review(user, artifact_id, body)
    except ArtifactError as error:
        raise _refusal(error) from None


@router.post("/{artifact_id}/restore")
async def restore_revision(artifact_id: ArtifactPath, body: RestoreRequest,
                           user: CurrentUser) -> dict[str, Any]:
    try:
        return await service.restore(user, artifact_id, body)
    except ArtifactError as error:
        raise _refusal(error) from None


@router.put("/{artifact_id}/sharing")
async def set_sharing(artifact_id: ArtifactPath, body: SharingRequest,
                      user: CurrentUser) -> dict[str, Any]:
    try:
        return await service.set_sharing(user, artifact_id, body)
    except ArtifactError as error:
        raise _refusal(error) from None


@router.post("/{artifact_id}/access-requests")
async def request_edit(artifact_id: ArtifactPath, body: AccessRequest,
                       user: CurrentUser) -> dict[str, Any]:
    try:
        return await service.request_edit(user, artifact_id, body)
    except ArtifactError as error:
        raise _refusal(error) from None


@router.put("/{artifact_id}/favorite")
async def set_favorite(artifact_id: ArtifactPath, body: FavoriteRequest,
                       user: CurrentUser) -> dict[str, Any]:
    try:
        return await service.set_favorite(user, artifact_id, body)
    except ArtifactError as error:
        raise _refusal(error) from None
