"""The active ``StudioArtifactRepository``: envelopes as workspace files.

Each artifact is one JSON file, ``LakeStudio/Artifacts/<artifact_id>.lsartifact``,
in the owner's personal workspace. The workspace owner keeps metadata in
PostgreSQL and the payload in its object storage, checks the caller and
keeps every earlier envelope as a file version. A save passes the entry's
metadata revision, so two writers never overwrite each other.

This store reaches only the caller's own artifacts. Opening an artifact that
someone shared with you needs the grant index recorded in
docs/architecture/production-refactor/STUDIO_ARTIFACTS.md.
"""

from __future__ import annotations

import json
from typing import Any

from app.core.exceptions import StorageError
from app.modules.workspaces.actor import acting_as
from app.modules.workspaces.service import workspace_service

from .studio_documents import ArtifactError, Stored, StudioArtifactService, parse_envelope

FOLDER = "LakeStudio/Artifacts"
SUFFIX = ".lsartifact"


def _name(artifact_id: str) -> str:
    return f"{artifact_id}{SUFFIX}"


def _dump(envelope: dict[str, Any]) -> str:
    return json.dumps(envelope, separators=(",", ":"), sort_keys=True)


class WorkspaceArtifactRepository:
    async def _entries(self, user: dict[str, Any]) -> list[dict[str, Any]]:
        with acting_as(user):
            entries = await workspace_service.list_entries(str(user["username"]))
        return [e for e in entries if e.get("entry_type") == "file"
                and e.get("parent_path") == FOLDER and str(e.get("name", "")).endswith(SUFFIX)]

    async def _entry(self, user: dict[str, Any], artifact_id: str) -> dict[str, Any] | None:
        name = _name(artifact_id)
        return next((e for e in await self._entries(user) if e["name"] == name), None)

    async def _ensure_folder(self, user: dict[str, Any]) -> None:
        namespace = str(user["username"])
        with acting_as(user):
            entries = await workspace_service.list_entries(namespace)
            paths = {e.get("path") for e in entries if e.get("entry_type") == "folder"}
            parent = ""
            for part in FOLDER.split("/"):
                path = f"{parent}/{part}" if parent else part
                if path not in paths:
                    try:
                        await workspace_service.create_folder(namespace, parent, part)
                    except StorageError as error:
                        if error.status_code != 409:
                            raise
                parent = path

    async def list_owned(self, user: dict[str, Any]) -> list[Stored]:
        out: list[Stored] = []
        for entry in await self._entries(user):
            with acting_as(user):
                _, text = await workspace_service.get_file(str(user["username"]), entry["id"])
            try:
                out.append(Stored(parse_envelope(text), int(entry["metadata_revision"])))
            except ArtifactError:
                continue  # an unreadable file is not listed; opening it says why
        return out

    async def get(self, user: dict[str, Any], artifact_id: str) -> Stored | None:
        entry = await self._entry(user, artifact_id)
        if entry is None:
            return None
        with acting_as(user):
            _, text = await workspace_service.get_file(str(user["username"]), entry["id"])
        return Stored(parse_envelope(text), int(entry["metadata_revision"]))

    async def create(self, user: dict[str, Any], envelope: dict[str, Any]) -> Stored:
        await self._ensure_folder(user)
        with acting_as(user):
            entry = await workspace_service.create_file(
                str(user["username"]), FOLDER, _name(envelope["artifact_id"]), _dump(envelope))
        return Stored(envelope, int(entry["metadata_revision"]))

    async def save(self, user: dict[str, Any], envelope: dict[str, Any], *,
                   expected: int) -> Stored:
        entry = await self._entry(user, envelope["artifact_id"])
        if entry is None:
            raise ArtifactError("This artifact was deleted.", code="NOT_FOUND", status_code=404)
        try:
            with acting_as(user):
                saved = await workspace_service.update_file(
                    str(user["username"]), entry["id"], _dump(envelope), expected_revision=expected)
        except StorageError as error:
            if error.status_code == 409:
                raise ArtifactError(
                    "Someone changed this artifact since you opened it. Reload to see the latest.",
                    code="REVISION_CONFLICT", status_code=409) from None
            raise
        return Stored(envelope, int(saved["metadata_revision"]))

    async def history(self, user: dict[str, Any], artifact_id: str) -> list[dict[str, Any]]:
        entry = await self._entry(user, artifact_id)
        if entry is None:
            return []
        namespace = str(user["username"])
        out: list[dict[str, Any]] = []
        with acting_as(user):
            versions = await workspace_service.list_file_versions(namespace, entry["id"])
            for version in versions:
                text = await workspace_service.get_file_version(
                    namespace, entry["id"], int(version["version"]))
                try:
                    out.append(parse_envelope(text))
                except ArtifactError:
                    continue
        return out

    async def delete(self, user: dict[str, Any], artifact_id: str) -> None:
        entry = await self._entry(user, artifact_id)
        if entry is None:
            return
        with acting_as(user):
            await workspace_service.delete_entry(str(user["username"]), entry["id"])


#: The process-wide artifact service: the routes and Astro's artifact tools
#: both go through it, as the caller.
studio_artifact_service = StudioArtifactService(WorkspaceArtifactRepository())
