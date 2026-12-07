from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field, model_validator


class WorkspaceEntry(BaseModel):
    id: str
    name: str
    parent_path: str
    path: str
    entry_type: str
    object_key: str | None = None
    size_bytes: int = 0
    etag: str | None = None
    created_at: datetime | None = None
    updated_at: datetime | None = None


class WorkspaceSpace(BaseModel):
    """A workspace as a person sees it: their own, or one shared with a role of theirs."""

    id: str
    name: str
    kind: str
    owner: str
    permission: str


class WorkspaceTreeResponse(BaseModel):
    root_name: str = "Personal Workspace"
    space: WorkspaceSpace | None = None
    entries: list[WorkspaceEntry]
    open_tabs: list[str] = []
    pinned_tabs: list[str] = []
    active_tab: str | None = None
    sidebar_collapsed: bool = False
    assistant_collapsed: bool = False
    defaults: dict[str, str | None] = {}


class WorkspaceFileCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=256)
    parent_path: str = ""
    content: str = ""
    #: The workspace to create it in; the personal workspace when omitted.
    space: str | None = None


class WorkspaceFolderCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=256)
    parent_path: str = ""
    space: str | None = None


class WorkspaceSpaceCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=120)


class WorkspaceShare(BaseModel):
    """One share: a role, or a person by user name. Exactly one is set."""

    role: str | None = Field(None, min_length=1, max_length=128)
    user: str | None = Field(None, min_length=1, max_length=128)
    permission: Literal["view", "edit"] = "view"

    @model_validator(mode="after")
    def _one_principal(self) -> WorkspaceShare:
        if (self.role is None) == (self.user is None):
            raise ValueError("Share with one role or one person")
        return self


class WorkspaceSharesUpdate(BaseModel):
    shares: list[WorkspaceShare] = Field(default_factory=list, max_length=100)


class WorkspaceFileUpdate(BaseModel):
    content: str
    #: "astro" when the person accepted an Astro suggestion; the person is still the editor.
    source: Literal["person", "astro"] = "person"
    database: str | None = None
    schema_name: str | None = Field(None, alias="schema")
    role: str | None = None


class WorkspaceRenameRequest(BaseModel):
    id: str
    name: str = Field(..., min_length=1, max_length=256)
    parent_path: str | None = None


class WorkspaceMoveToSpaceRequest(BaseModel):
    """Move a file to another workspace the caller can edit."""

    id: str
    space: str = Field(..., min_length=1, max_length=64)
    parent_path: str = ""


class WorkspaceFileResponse(BaseModel):
    entry: WorkspaceEntry
    content: str
    #: The workspace the file is in, with the person's permission there.
    space: WorkspaceSpace | None = None


class WorkspaceFileVersion(BaseModel):
    id: str
    entry_id: str
    version: int
    size_bytes: int = 0
    etag: str | None = None
    created_at: datetime | None = None
    #: Who saved the change that replaced this content, and the role active
    #: then. Unknown (None) for versions carried over from the earlier store.
    edited_by: str | None = None
    edited_role: str | None = None
    #: The editor's preferred name, shown to members of the workspace only.
    edited_by_name: str | None = None
    #: "astro" when the save accepted an Astro suggestion.
    edit_source: Literal["person", "astro"] = "person"


class WorkspaceEvent(BaseModel):
    """Something that happened in a workspace besides a content save."""

    id: int
    entry_id: str | None = None
    event_type: Literal["created", "renamed", "moved", "deleted", "shared", "access", "unshared"]
    actor: str
    #: The actor's preferred name, shown to members of the workspace only.
    actor_name: str | None = None
    actor_role: str | None = None
    #: Names and paths (files) or principal and permission (shares).
    detail: dict[str, Any] = Field(default_factory=dict)
    created_at: datetime | None = None


class WorkspaceEventsResponse(BaseModel):
    events: list[WorkspaceEvent]


class WorkspaceFileVersionsResponse(BaseModel):
    versions: list[WorkspaceFileVersion]


class WorkspaceFileVersionResponse(BaseModel):
    version: WorkspaceFileVersion
    content: str


class WorkspaceStateRequest(BaseModel):
    open_tabs: list[str] = []
    pinned_tabs: list[str] | None = Field(None, max_length=200)
    active_tab: str | None = None
    sidebar_collapsed: bool = False
    assistant_collapsed: bool = False
    last_database: str | None = None
    last_schema: str | None = None
    last_role: str | None = None
