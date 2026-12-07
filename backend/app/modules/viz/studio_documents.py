"""Studio artifacts: sheets, docs, slides, canvas, whiteboards and charts.

A Studio artifact is a document a person makes with Astro or by hand
(docs/arch-15-governed-studio.md, "Artifacts"). This module owns its
versioned contract (``studio-artifact/1``), the rules that change it and the
repository interface it is stored through.

Contract
    The stored envelope holds the artifact's identity, the latest content, a
    bounded revision log, the changes of the latest Astro run, the sharing
    grants and the idempotency receipts. Content is opaque here: each kind's
    editor owns ``content.body``. Governed data inside an artifact is only a
    reference (``DataBinding``) that is read with the viewer's own role when
    it is drawn, so neither the envelope nor a revision ever holds rows.

Changes
    Every change is one revision on top of an expected base revision (CAS).
    Operations are the two generic forms ``<kind>.patch`` (RFC 6901 pointer
    steps) and ``<kind>.replace``. An Astro run's changes are recorded as
    ``pending`` with the revision that holds them; Accept keeps a change,
    Reject applies its inverse as a new revision, Restore writes an older
    revision's content as a new revision. Nothing is ever rewritten.

Intent before effect
    A write carries an idempotency key. The repository stores the receipt in
    the same envelope write, so a retried request after an unknown outcome is
    answered from the receipt instead of being applied twice.

Sharing
    Grants name a principal or a role with ``view`` or ``edit``. A grant only
    decides who may open or change the artifact; data inside it is always read
    as the viewer, under the viewer's active role and the gateway. Sharing never
    widens data access.

Storage
    ``StudioArtifactRepository`` is the interface. The active implementation
    keeps each envelope as a workspace file in the owner's personal workspace
    (``LakeStudio/Artifacts``), through the workspace owner and its revision
    CAS, so no new metadata store exists. Resolving artifacts shared *with*
    a person needs a grant index in PostgreSQL: that migration is recorded in
    docs/architecture/production-refactor/STUDIO_ARTIFACTS.md and is not built.
"""

from __future__ import annotations

import copy
import json
import re
import uuid
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Annotated, Any, Literal, Protocol

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.core.exceptions import LakeSpaceException

SCHEMA = "studio-artifact/1"
KINDS = ("sheet", "doc", "slides", "canvas", "whiteboard", "chart")
Kind = Literal["sheet", "doc", "slides", "canvas", "whiteboard", "chart"]
Access = Literal["owner", "edit", "view"]
#: Revision entries kept in the envelope; older ones stay in file versions.
MAX_LOG = 200
MAX_RECEIPTS = 200
MAX_BODY_BYTES = 2_000_000
MAX_PATCHES = 2_000
_KEY = re.compile(r"^[A-Za-z0-9_.:\-]{8,128}$")
_PRINCIPAL = re.compile(r"^[A-Za-z0-9_.@\-]{1,128}$")


class ArtifactError(LakeSpaceException):
    """A refusal with a plain message and a stable reason code."""

    def __init__(self, message: str, *, code: str, status_code: int = 400) -> None:
        super().__init__(message, status_code=status_code)
        self.code = code


def _strict() -> ConfigDict:
    return ConfigDict(extra="forbid")


# ── Contract ─────────────────────────────────────────────────────────


class DataSource(BaseModel):
    model_config = _strict()
    kind: Literal["query", "semantic_view", "dataset"]
    ref: str = Field(min_length=1, max_length=256)
    label: str = Field(min_length=1, max_length=256)


class DataBinding(BaseModel):
    model_config = _strict()
    binding_id: str = Field(min_length=1, max_length=128)
    source: DataSource


class ArtifactContent(BaseModel):
    model_config = _strict()
    kind: Kind
    schema_: str = Field(
        alias="schema", pattern=r"^(sheet|doc|slides|canvas|whiteboard|chart)/\d+$"
    )
    body: dict[str, Any]
    bindings: list[DataBinding] = Field(default_factory=list, max_length=200)

    @field_validator("body")
    @classmethod
    def _bounded(cls, body: dict[str, Any]) -> dict[str, Any]:
        if len(json.dumps(body, separators=(",", ":"))) > MAX_BODY_BYTES:
            raise ValueError("The artifact is too large to save")
        return body

    def public(self) -> dict[str, Any]:
        return self.model_dump(by_alias=True)


class Person(BaseModel):
    model_config = _strict()
    principal: str
    display_name: str
    initials: str


class Actor(BaseModel):
    model_config = _strict()
    type: Literal["person", "astro"]
    person: Person | None = None
    on_behalf_of: Person | None = None


class Patch(BaseModel):
    model_config = _strict()
    op: Literal["set", "insert", "remove"]
    path: str = Field(pattern=r"^(/[^/]*)+$", max_length=1024)
    value: Any = None


class PatchArgs(BaseModel):
    model_config = _strict()
    patches: list[Patch] = Field(min_length=1, max_length=MAX_PATCHES)


class ReplaceArgs(BaseModel):
    model_config = _strict()
    body: dict[str, Any]


class Operation(BaseModel):
    model_config = _strict()
    op: str = Field(pattern=r"^(sheet|doc|slides|canvas|whiteboard|chart)\.(patch|replace)$")
    target: str | None = Field(default=None, max_length=256)
    args: dict[str, Any]
    bindings: list[DataBinding] | None = None


class ChangeRun(BaseModel):
    model_config = _strict()
    text: str = Field(max_length=4000)
    mark: Literal["plain", "insert", "delete"]


class ProposedChange(BaseModel):
    """One change of an Astro run, as the run describes it for review."""

    model_config = _strict()
    location: str = Field(min_length=1, max_length=256)
    runs: list[ChangeRun] = Field(max_length=100)
    reason: str = Field(max_length=1000)
    operations: list[Operation] = Field(min_length=1, max_length=200)
    anchor: dict[str, Any]


class Grant(BaseModel):
    model_config = _strict()
    type: Literal["person", "role"]
    name: str = Field(pattern=_PRINCIPAL.pattern)
    access: Literal["view", "edit"]


class Sharing(BaseModel):
    model_config = _strict()
    grants: list[Grant] = Field(default_factory=list, max_length=200)
    general: Literal["restricted", "organization"] = "restricted"
    general_access: Literal["view", "edit"] = "view"


# Requests ───────────────────────────────────────────────────────────


class CreateRequest(BaseModel):
    model_config = _strict()
    kind: Kind
    title: str = Field(min_length=1, max_length=200)
    subtitle: str | None = Field(default=None, max_length=200)
    content: ArtifactContent
    thread_id: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_.:\-]{1,128}$")
    idempotency_key: str = Field(pattern=_KEY.pattern)


class ReviseRequest(BaseModel):
    model_config = _strict()
    base_revision: int = Field(ge=1)
    summary: str = Field(min_length=1, max_length=300)
    operations: list[Operation] = Field(min_length=1, max_length=500)
    idempotency_key: str = Field(pattern=_KEY.pattern)


class RunRequest(BaseModel):
    """An Astro run's changes, recorded as pending on one new revision."""

    model_config = _strict()
    base_revision: int = Field(ge=1)
    run_id: str = Field(pattern=r"^[A-Za-z0-9_.:\-]{1,128}$")
    summary: str = Field(min_length=1, max_length=300)
    changes: list[ProposedChange] = Field(min_length=1, max_length=100)
    idempotency_key: str = Field(pattern=_KEY.pattern)


class ReviewRequest(BaseModel):
    model_config = _strict()
    base_revision: int = Field(ge=1)
    decision: Literal["accept", "reject"]
    #: Empty means every pending change ("Accept rest", "Reject rest").
    change_ids: list[str] = Field(default_factory=list, max_length=100)
    idempotency_key: str = Field(pattern=_KEY.pattern)


class RestoreRequest(BaseModel):
    model_config = _strict()
    base_revision: int = Field(ge=1)
    revision: int = Field(ge=1)
    idempotency_key: str = Field(pattern=_KEY.pattern)


class SharingRequest(BaseModel):
    model_config = _strict()
    base_revision: int = Field(ge=1)
    sharing: Sharing
    #: Edit-access requests the owner declined.
    declined: list[str] = Field(default_factory=list, max_length=200)


class AccessRequest(BaseModel):
    model_config = _strict()
    message: str | None = Field(default=None, max_length=500)


class FavoriteRequest(BaseModel):
    model_config = _strict()
    favorite: bool


# ── Envelope ─────────────────────────────────────────────────────────


def _now() -> str:
    return datetime.now(UTC).isoformat()


def person_of(user: dict[str, Any]) -> dict[str, Any]:
    principal = str(user["username"])
    name = str(user.get("display_name") or principal)
    parts = [p for p in re.split(r"[\s._\-]+", name) if p]
    initials = "".join(p[0] for p in parts[:2]).upper() or principal[:2].upper()
    return {"principal": principal, "display_name": name, "initials": initials[:2]}


def _person_actor(user: dict[str, Any]) -> dict[str, Any]:
    return {"type": "person", "person": person_of(user)}


def _astro_actor(user: dict[str, Any]) -> dict[str, Any]:
    return {"type": "astro", "on_behalf_of": person_of(user)}


def new_envelope(user: dict[str, Any], body: CreateRequest) -> dict[str, Any]:
    if body.content.kind != body.kind:
        raise ArtifactError("The content does not match the artifact type.", code="KIND_MISMATCH")
    now = _now()
    actor = _person_actor(user)
    return {
        "schema": SCHEMA,
        "artifact_id": str(uuid.uuid4()),
        "kind": body.kind,
        "title": body.title.strip(),
        "subtitle": body.subtitle,
        "owner": person_of(user),
        "created_at": now,
        "thread_id": body.thread_id,
        "revision": 1,
        "updated_at": now,
        "updated_by": actor,
        "content": body.content.public(),
        "log": [{"revision": 1, "actor": actor, "summary": "Created", "created_at": now,
                 "run_id": None}],
        "changes": [],
        "sharing": Sharing().model_dump(),
        "access_requests": [],
        "favorite_of": [],
        "receipts": {body.idempotency_key: 1},
    }


def upcast(raw: dict[str, Any]) -> dict[str, Any]:
    """Read a stored envelope. Only ``studio-artifact/1`` exists today."""
    if raw.get("schema") != SCHEMA:
        raise ArtifactError("This artifact was saved by a newer version of LakeStudio.",
                            code="UNKNOWN_SCHEMA", status_code=409)
    return raw


# ── Access ───────────────────────────────────────────────────────────


def access_of(user: dict[str, Any], env: dict[str, Any]) -> Access | None:
    """The caller's access from the envelope's grants; ``None`` means hidden.

    Grants never widen data access: they only decide who opens the document.
    A role grant counts only for the caller's *active* role, the one their data
    is read with, never for a role that is merely assigned.
    """
    principal = str(user["username"])
    if env["owner"]["principal"] == principal:
        return "owner"
    role = user.get("active_role")
    best: Access | None = None
    for grant in env["sharing"]["grants"]:
        hit = (grant["type"] == "person" and grant["name"] == principal) or (
            grant["type"] == "role" and role and grant["name"] == role)
        if hit:
            best = "edit" if grant["access"] == "edit" or best == "edit" else "view"
    if best is None and env["sharing"]["general"] == "organization":
        best = env["sharing"]["general_access"]
    return best


def _require(user: dict[str, Any], env: dict[str, Any], need: Access) -> Access:
    access = access_of(user, env)
    order = {"view": 0, "edit": 1, "owner": 2}
    if access is None:
        raise ArtifactError("This artifact does not exist or is not shared with you.",
                            code="NOT_FOUND", status_code=404)
    if order[access] < order[need]:
        raise ArtifactError(
            "You can view this artifact but not change it. Ask the owner for edit access."
            if need == "edit" else "Only the owner can change who has access.",
            code="ACCESS_DENIED", status_code=403)
    return access


# ── Operations ───────────────────────────────────────────────────────


def _segments(path: str) -> list[str]:
    return [p.replace("~1", "/").replace("~0", "~") for p in path.split("/")[1:]]


def _parent(body: Any, parts: list[str]) -> Any:
    node = body
    for part in parts[:-1]:
        if isinstance(node, list):
            if not part.isdigit() or int(part) >= len(node):
                raise ArtifactError("A change points at a place that no longer exists.",
                                    code="BAD_PATH", status_code=409)
            node = node[int(part)]
        elif isinstance(node, dict) and part in node:
            node = node[part]
        else:
            raise ArtifactError("A change points at a place that no longer exists.",
                                code="BAD_PATH", status_code=409)
    return node


def apply_patch(body: dict[str, Any], patch: Patch) -> dict[str, Any]:
    """Apply one pointer step and return the inverse step."""
    parts = _segments(patch.path)
    node = _parent(body, parts)
    key = parts[-1]
    if isinstance(node, dict):
        had = key in node
        old = copy.deepcopy(node.get(key))
        if patch.op == "remove":
            if not had:
                raise ArtifactError("A change removes something that is not there.",
                                    code="BAD_PATH", status_code=409)
            del node[key]
            return {"op": "set", "path": patch.path, "value": old}
        node[key] = copy.deepcopy(patch.value)
        return ({"op": "set", "path": patch.path, "value": old} if had
                else {"op": "remove", "path": patch.path})
    if isinstance(node, list):
        if patch.op == "insert":
            index = len(node) if key == "-" else int(key) if key.isdigit() else -1
            if not 0 <= index <= len(node):
                raise ArtifactError("A change points at a place that no longer exists.",
                                    code="BAD_PATH", status_code=409)
            node.insert(index, copy.deepcopy(patch.value))
            base = patch.path.rsplit("/", 1)[0]
            return {"op": "remove", "path": f"{base}/{index}"}
        if not key.isdigit() or int(key) >= len(node):
            raise ArtifactError("A change points at a place that no longer exists.",
                                code="BAD_PATH", status_code=409)
        index = int(key)
        old = copy.deepcopy(node[index])
        if patch.op == "remove":
            del node[index]
            return {"op": "insert", "path": patch.path, "value": old}
        node[index] = copy.deepcopy(patch.value)
        return {"op": "set", "path": patch.path, "value": old}
    raise ArtifactError("A change points at a place that no longer exists.",
                        code="BAD_PATH", status_code=409)


def apply_operations(
    content: dict[str, Any], operations: Sequence[Operation],
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Apply operations to a copy of ``content``; return it and the inverse operations."""
    result = copy.deepcopy(content)
    inverse: list[dict[str, Any]] = []
    for operation in operations:
        kind, form = operation.op.split(".", 1)
        if kind != result["kind"]:
            raise ArtifactError("A change was made for another artifact type.",
                                code="KIND_MISMATCH")
        before_bindings = result.get("bindings", [])
        if form == "replace":
            args = ReplaceArgs.model_validate(operation.args)
            inverse.append({"op": f"{kind}.replace", "target": operation.target,
                            "args": {"body": result["body"]}, "bindings": before_bindings})
            result["body"] = copy.deepcopy(args.body)
        else:
            patch_args = PatchArgs.model_validate(operation.args)
            steps = [apply_patch(result["body"], patch) for patch in patch_args.patches]
            inverse.append({"op": f"{kind}.patch", "target": operation.target,
                            "args": {"patches": list(reversed(steps))},
                            "bindings": before_bindings})
        if operation.bindings is not None:
            result["bindings"] = [b.model_dump() for b in operation.bindings]
    ArtifactContent.model_validate(result)  # still a valid document
    return result, list(reversed(inverse))


# ── Repository ───────────────────────────────────────────────────────


@dataclass(frozen=True)
class Stored:
    envelope: dict[str, Any]
    #: The storage revision the next write must match (CAS).
    storage_revision: int


class StudioArtifactRepository(Protocol):
    """Where envelopes live. Every method runs as the signed-in caller."""

    async def list_owned(self, user: dict[str, Any]) -> list[Stored]: ...

    async def get(self, user: dict[str, Any], artifact_id: str) -> Stored | None: ...

    async def create(self, user: dict[str, Any], envelope: dict[str, Any]) -> Stored: ...

    async def save(
        self, user: dict[str, Any], envelope: dict[str, Any], *, expected: int,
    ) -> Stored:
        """Write ``envelope`` if the stored revision is still ``expected``."""
        ...

    async def history(self, user: dict[str, Any], artifact_id: str) -> list[dict[str, Any]]:
        """Every stored envelope of this artifact, newest first."""
        ...

    async def delete(self, user: dict[str, Any], artifact_id: str) -> None: ...


# ── Projections ──────────────────────────────────────────────────────


def summary(user: dict[str, Any], env: dict[str, Any]) -> dict[str, Any]:
    access = access_of(user, env)
    return {
        "artifact_id": env["artifact_id"],
        "kind": env["kind"],
        "title": env["title"],
        "subtitle": env.get("subtitle"),
        "owner": env["owner"],
        "revision": env["revision"],
        "updated_at": env["updated_at"],
        "updated_by": env["updated_by"],
        "thread_id": env.get("thread_id"),
        "access": access,
        "pending_changes": sum(1 for c in env["changes"] if c["status"] == "pending"),
        "favorite": str(user["username"]) in env.get("favorite_of", []),
        "shared_with": [g["name"] for g in env["sharing"]["grants"] if g["type"] == "role"],
        "general": env["sharing"]["general"],
        "thumbnail": env["content"],
    }


def detail(user: dict[str, Any], env: dict[str, Any]) -> dict[str, Any]:
    access = access_of(user, env)
    out = summary(user, env)
    out.pop("thumbnail")
    out.update({
        "content": env["content"],
        "changes": env["changes"],
        "log": env["log"][::-1],
        "run": env.get("run"),
    })
    if access == "owner":
        out["sharing"] = env["sharing"]
        out["access_requests"] = env["access_requests"]
    return out


# ── Service ──────────────────────────────────────────────────────────


class StudioArtifactService:
    def __init__(self, repository: StudioArtifactRepository) -> None:
        self._repo = repository

    async def _load(self, user: dict[str, Any], artifact_id: str) -> Stored:
        try:
            uuid.UUID(artifact_id)
        except ValueError as exc:
            raise ArtifactError("This artifact does not exist or is not shared with you.",
                                code="NOT_FOUND", status_code=404) from exc
        stored = await self._repo.get(user, artifact_id)
        if stored is None:
            raise ArtifactError("This artifact does not exist or is not shared with you.",
                                code="NOT_FOUND", status_code=404)
        return Stored(upcast(stored.envelope), stored.storage_revision)

    async def list_artifacts(self, user: dict[str, Any]) -> list[dict[str, Any]]:
        items = [summary(user, upcast(s.envelope)) for s in await self._repo.list_owned(user)]
        return sorted(items, key=lambda a: a["updated_at"], reverse=True)

    async def get(self, user: dict[str, Any], artifact_id: str) -> dict[str, Any]:
        stored = await self._load(user, artifact_id)
        _require(user, stored.envelope, "view")
        return detail(user, stored.envelope)

    async def create(self, user: dict[str, Any], body: CreateRequest) -> dict[str, Any]:
        env = new_envelope(user, body)
        stored = await self._repo.create(user, env)
        return detail(user, stored.envelope)

    def _receipt(self, env: dict[str, Any], key: str) -> int | None:
        value = env.get("receipts", {}).get(key)
        return int(value) if value is not None else None

    async def _commit(
        self, user: dict[str, Any], stored: Stored, env: dict[str, Any], key: str | None,
    ) -> dict[str, Any]:
        if key:
            receipts = dict(env.get("receipts", {}))
            receipts[key] = env["revision"]
            if len(receipts) > MAX_RECEIPTS:
                receipts = dict(list(receipts.items())[-MAX_RECEIPTS:])
            env["receipts"] = receipts
        env["log"] = env["log"][-MAX_LOG:]
        saved = await self._repo.save(user, env, expected=stored.storage_revision)
        return detail(user, saved.envelope)

    def _base(self, env: dict[str, Any], base_revision: int) -> None:
        if env["revision"] != base_revision:
            raise ArtifactError(
                "Someone changed this artifact since you opened it. Reload to see the latest.",
                code="REVISION_CONFLICT", status_code=409)

    def _next(self, env: dict[str, Any], actor: dict[str, Any], summary_text: str,
              run_id: str | None) -> dict[str, Any]:
        now = _now()
        env["revision"] += 1
        env["updated_at"] = now
        env["updated_by"] = actor
        env["log"].append({"revision": env["revision"], "actor": actor, "summary": summary_text,
                           "created_at": now, "run_id": run_id})
        return env

    async def revise(self, user: dict[str, Any], artifact_id: str,
                     body: ReviseRequest) -> dict[str, Any]:
        stored = await self._load(user, artifact_id)
        env = copy.deepcopy(stored.envelope)
        _require(user, env, "edit")
        if self._receipt(env, body.idempotency_key) is not None:
            return detail(user, env)
        self._base(env, body.base_revision)
        env["content"], _ = apply_operations(env["content"], body.operations)
        self._next(env, _person_actor(user), body.summary, None)
        return await self._commit(user, stored, env, body.idempotency_key)

    async def record_run(self, user: dict[str, Any], artifact_id: str,
                         body: RunRequest) -> dict[str, Any]:
        """Astro's run for this person: applied as one revision, every change pending."""
        stored = await self._load(user, artifact_id)
        env = copy.deepcopy(stored.envelope)
        _require(user, env, "edit")
        if self._receipt(env, body.idempotency_key) is not None:
            return detail(user, env)
        self._base(env, body.base_revision)
        content = env["content"]
        changes = []
        for index, change in enumerate(body.changes, start=1):
            content, inverse = apply_operations(content, change.operations)
            changes.append({
                "change_id": f"{body.run_id}:{index}",
                "index": index,
                "location": change.location,
                "runs": [r.model_dump() for r in change.runs],
                "reason": change.reason,
                "status": "pending",
                "operations": [o.model_dump(exclude_none=True) for o in change.operations],
                "inverse": inverse,
                "anchor": change.anchor,
            })
        env["content"] = content
        env["changes"] = changes
        self._next(env, _astro_actor(user), body.summary, body.run_id)
        env["run"] = {"run_id": body.run_id, "revision": env["revision"],
                      "summary": body.summary, "finished_at": env["updated_at"]}
        return await self._commit(user, stored, env, body.idempotency_key)

    async def review(self, user: dict[str, Any], artifact_id: str,
                     body: ReviewRequest) -> dict[str, Any]:
        stored = await self._load(user, artifact_id)
        env = copy.deepcopy(stored.envelope)
        _require(user, env, "edit")
        if self._receipt(env, body.idempotency_key) is not None:
            return detail(user, env)
        self._base(env, body.base_revision)
        wanted = set(body.change_ids)
        chosen = [c for c in env["changes"] if c["status"] == "pending"
                  and (not wanted or c["change_id"] in wanted)]
        if wanted - {c["change_id"] for c in chosen}:
            raise ArtifactError("One of these changes was already reviewed.",
                                code="CHANGE_REVIEWED", status_code=409)
        if not chosen:
            raise ArtifactError("There are no changes waiting for review.",
                                code="NOTHING_PENDING", status_code=409)
        if body.decision == "accept":
            for change in chosen:
                change["status"] = "accepted"
            n = len(chosen)
            text = f"Accepted {n} change{'s' if n != 1 else ''} by Astro"
        else:
            content = env["content"]
            # Undo later changes first so earlier pointers still resolve.
            for change in sorted(chosen, key=lambda c: c["index"], reverse=True):
                content, _ = apply_operations(
                    content, [Operation.model_validate(o) for o in change["inverse"]])
                change["status"] = "rejected"
            env["content"] = content
            n = len(chosen)
            text = f"Rejected {n} change{'s' if n != 1 else ''} by Astro"
        self._next(env, _person_actor(user), text, None)
        return await self._commit(user, stored, env, body.idempotency_key)

    async def revisions(self, user: dict[str, Any], artifact_id: str) -> list[dict[str, Any]]:
        stored = await self._load(user, artifact_id)
        _require(user, stored.envelope, "view")
        return stored.envelope["log"][::-1]

    async def revision(self, user: dict[str, Any], artifact_id: str,
                       revision: int) -> dict[str, Any]:
        stored = await self._load(user, artifact_id)
        _require(user, stored.envelope, "view")
        for env in [stored.envelope, *await self._repo.history(user, artifact_id)]:
            if env.get("revision") == revision:
                entry = next((e for e in env["log"] if e["revision"] == revision), None)
                return {"artifact_id": artifact_id, "revision": revision,
                        "actor": entry["actor"] if entry else env["updated_by"],
                        "summary": entry["summary"] if entry else "",
                        "created_at": entry["created_at"] if entry else env["updated_at"],
                        "run_id": entry["run_id"] if entry else None,
                        "content": env["content"]}
        raise ArtifactError("That version is no longer kept.", code="REVISION_GONE",
                            status_code=404)

    async def restore(self, user: dict[str, Any], artifact_id: str,
                      body: RestoreRequest) -> dict[str, Any]:
        old = await self.revision(user, artifact_id, body.revision)
        stored = await self._load(user, artifact_id)
        env = copy.deepcopy(stored.envelope)
        _require(user, env, "edit")
        if self._receipt(env, body.idempotency_key) is not None:
            return detail(user, env)
        self._base(env, body.base_revision)
        env["content"] = old["content"]
        for change in env["changes"]:
            if change["status"] == "pending":
                change["status"] = "rejected"
        self._next(env, _person_actor(user), f"Restored v{body.revision}", None)
        return await self._commit(user, stored, env, body.idempotency_key)

    async def set_sharing(self, user: dict[str, Any], artifact_id: str,
                          body: SharingRequest) -> dict[str, Any]:
        stored = await self._load(user, artifact_id)
        env = copy.deepcopy(stored.envelope)
        _require(user, env, "owner")
        self._base(env, body.base_revision)
        owner = env["owner"]["principal"]
        grants = [g for g in body.sharing.grants if not (g.type == "person" and g.name == owner)]
        seen: dict[tuple[str, str], dict[str, Any]] = {}
        for grant in grants:
            seen[(grant.type, grant.name)] = grant.model_dump()
        env["sharing"] = {**body.sharing.model_dump(), "grants": list(seen.values())}
        granted = {g["name"] for g in env["sharing"]["grants"]
                   if g["type"] == "person" and g["access"] == "edit"}
        closed = granted | set(body.declined)
        env["access_requests"] = [r for r in env["access_requests"]
                                  if r["principal"] not in closed]
        # Sharing is not a content revision; it keeps the revision number.
        saved = await self._repo.save(user, env, expected=stored.storage_revision)
        return detail(user, saved.envelope)

    async def request_edit(self, user: dict[str, Any], artifact_id: str,
                           body: AccessRequest) -> dict[str, Any]:
        stored = await self._load(user, artifact_id)
        env = copy.deepcopy(stored.envelope)
        access = _require(user, env, "view")
        if access != "view":
            raise ArtifactError("You can already edit this artifact.", code="ALREADY_EDITOR",
                                status_code=409)
        me = person_of(user)
        env["access_requests"] = [r for r in env["access_requests"]
                                  if r["principal"] != me["principal"]]
        env["access_requests"].append({**me, "role": user.get("active_role"),
                                       "message": body.message, "requested_at": _now()})
        await self._repo.save(user, env, expected=stored.storage_revision)
        return {"status": "requested"}

    async def set_favorite(self, user: dict[str, Any], artifact_id: str,
                           body: FavoriteRequest) -> dict[str, Any]:
        stored = await self._load(user, artifact_id)
        env = copy.deepcopy(stored.envelope)
        _require(user, env, "view")
        me = str(user["username"])
        fav = [p for p in env.get("favorite_of", []) if p != me]
        if body.favorite:
            fav.append(me)
        env["favorite_of"] = fav
        saved = await self._repo.save(user, env, expected=stored.storage_revision)
        return summary(user, saved.envelope)

    async def delete(self, user: dict[str, Any], artifact_id: str) -> None:
        stored = await self._load(user, artifact_id)
        _require(user, stored.envelope, "owner")
        await self._repo.delete(user, artifact_id)


def parse_envelope(text: str) -> dict[str, Any]:
    try:
        raw = json.loads(text)
    except (ValueError, TypeError) as exc:
        raise ArtifactError("This artifact could not be read.", code="UNREADABLE",
                            status_code=409) from exc
    if not isinstance(raw, dict):
        raise ArtifactError("This artifact could not be read.", code="UNREADABLE",
                            status_code=409)
    return upcast(raw)


ArtifactId = Annotated[str, Field(pattern=r"^[0-9a-fA-F\-]{36}$")]
