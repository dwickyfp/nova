"""Who may see, use and manage an ML model (decision B, 2026-12-11).

Models are not engine objects: the app trains, stores and scores them, and the
gateway grants nothing with a model grant. The ML API therefore asks here,
from the policy store, before it lists, reads, scores, changes or deletes a
model. There is no second authorization engine: the store's grants and role
hierarchy are read through ``policy_store_session_model_grants()`` (metadata
0135), which returns only the model grants that reach the caller's active
role, and the rules below apply them.

* **Owner.** The person who trained the model (``created_by``), as the ML
  naming contract keeps it: a model name is unique per owner, database and
  schema. The owner uses, changes and deletes the model under any active
  role; ownership needs no store read.
* **Use** (read its detail and versions, predict, forecast, point an alias at
  it): the owner, or ``USAGE`` (or ``ALL``) granted to the active role or a
  role it inherits, on the model itself or on ALL or FUTURE MODELS in its
  database or its schema. Names are compared exactly as stored.
* **See** (list it, read its detail): anyone who may use it, and an active
  ``ACCOUNTADMIN``, who sees every model of the tenant so that it can grant
  them. ``ACCOUNTADMIN`` still needs ``USAGE`` to score with a model, as it
  needs a grant to read a table in the engine.
* **Manage** (change its description, delete it): the owner only. The
  metadata rows' own security already refuses anyone else.

Fail closed: an unreadable store or an actor the store refuses grants
nothing (:class:`ModelAccessUnavailable`, answered as 503). Every refusal is
an audit event with the model ID and the reason, never a row or a feature.
"""

from __future__ import annotations

import logging
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Literal
from uuid import UUID

from app.common.metadata_actors import metadata_scope
from app.common.roles import is_account_admin
from app.modules.access_control.policy_store import LakeSpacePolicyRepository, Snapshot
from app.modules.access_control.security_context import SecurityContext

logger = logging.getLogger(__name__)

#: What a request needs: ``see`` lists or reads, ``use`` scores, ``manage`` changes.
Need = Literal["see", "use", "manage"]
USE_PRIVILEGES = frozenset({"USAGE", "ALL"})

NOT_FOUND = "Model not found"
NO_USAGE = "The active role has no USAGE on this model"
NOT_OWNER = "Only the model's owner can change or delete it"
UNAVAILABLE = "Model access could not be checked; try again"


class ModelAccessDenied(Exception):
    """The caller may not do this with the model (not an ``OSError``, so an
    artifact-store error handler never swallows it). ``visible`` says whether the
    caller may see it: a model it cannot see is answered as not found (404),
    so a model ID is never confirmed; one it can see is refused (403)."""

    def __init__(self, message: str, *, visible: bool) -> None:
        super().__init__(message)
        self.visible = visible
        self.status_code = 403 if visible else 404


class ModelAccessUnavailable(RuntimeError):
    """The policy store could not be read; nothing is granted (503)."""

    status_code = 503

    def __init__(self) -> None:
        super().__init__(UNAVAILABLE)


@dataclass(frozen=True)
class ModelGrants:
    """The model grants that reach one actor's active role, at a store revision."""

    revision: int
    models: frozenset[str] = frozenset()
    #: ALL or FUTURE MODELS IN SCHEMA database.schema.
    schemas: frozenset[tuple[str, str]] = frozenset()
    #: ALL or FUTURE MODELS IN DATABASE database.
    databases: frozenset[str] = frozenset()

    @classmethod
    def from_snapshot(cls, snapshot: Snapshot) -> ModelGrants:
        models: set[str] = set()
        schemas: set[tuple[str, str]] = set()
        databases: set[str] = set()
        for grant in snapshot.grants:
            if grant.object_kind != "model" or grant.privilege.upper() not in USE_PRIVILEGES:
                continue
            if grant.scope == "object" and grant.object_id is not None:
                models.add(str(grant.object_id).lower())
            elif grant.scope in ("all", "future") and grant.database:
                if grant.schema:
                    schemas.add((grant.database, grant.schema))
                else:
                    databases.add(grant.database)
        return cls(snapshot.revision, frozenset(models), frozenset(schemas), frozenset(databases))


def _model_key(model_id: Any) -> str | None:
    """A runtime model ID as the store keys it; ``None`` for an imported ID
    that is not a UUID, which only its owner can use."""
    try:
        return str(UUID(str(model_id))).lower()
    except (TypeError, ValueError):
        return None


def owns(actor: SecurityContext, model: Mapping[str, Any]) -> bool:
    owner = model.get("created_by")
    return isinstance(owner, str) and bool(owner) and owner == actor.principal


def granted(model: Mapping[str, Any], grants: ModelGrants) -> bool:
    """Whether ``grants`` give ``USAGE`` on ``model``."""
    key = _model_key(model.get("model_id"))
    if key is not None and key in grants.models:
        return True
    database = model.get("database_name")
    if not database:
        return False
    if database in grants.databases:
        return True
    schema = model.get("schema_name")
    return bool(schema) and (database, schema) in grants.schemas


def may(need: Need, actor: SecurityContext, model: Mapping[str, Any],
        grants: ModelGrants | None) -> bool:
    """The rule for one model; ``grants`` is ``None`` when none were read,
    which grants nothing beyond ownership."""
    if owns(actor, model):
        return True
    if need == "manage":
        return False
    if grants is not None and granted(model, grants):
        return True
    return need == "see" and is_account_admin(actor.active_role)


async def read_grants(actor: SecurityContext) -> ModelGrants:
    """The model grants that reach ``actor``'s active role, from the store.
    Any failure grants nothing (:class:`ModelAccessUnavailable`)."""
    try:
        async with metadata_scope(actor, read_only=True) as connection:
            snapshot = await LakeSpacePolicyRepository(connection, actor).session_model_grants()
    except Exception as exc:
        logger.warning("Model grants could not be read: %s", type(exc).__name__)
        raise ModelAccessUnavailable() from None
    return ModelGrants.from_snapshot(snapshot)


async def refuse(actor: SecurityContext, model_id: str, need: Need, reason: str) -> None:
    """Record a refusal. A failed audit write never turns a refusal into access."""
    from app.common.audit import write_audit_log

    try:
        await write_audit_log(
            event_type="ml",
            user_name=actor.principal,
            active_role=actor.active_role,
            security_context_version=actor.security_context_version,
            session_id=actor.session_id,
            action=f"MODEL_{need.upper()}",
            object_type="ml_model",
            object_name=str(model_id)[:128],
            status="DENIED",
            decision="DENY",
            deny_reason=reason,
        )
    except Exception as exc:
        logger.warning("Could not audit a model access refusal: %s", type(exc).__name__)


async def require(need: Need, actor: SecurityContext, model: Mapping[str, Any]) -> None:
    """Raise unless ``actor`` may do ``need`` with ``model`` (a row with
    ``model_id``, ``created_by``, ``database_name`` and ``schema_name``).
    The store is read only when ownership does not answer."""
    if owns(actor, model):
        return
    model_id = str(model.get("model_id") or "")
    if need == "manage":
        # Only the owner manages; the store only says whether to answer 403 or 404.
        grants: ModelGrants | None = None
        try:
            grants = await read_grants(actor)
        except ModelAccessUnavailable:
            grants = None
        visible = may("see", actor, model, grants)
        await refuse(actor, model_id, need, "not_owner")
        raise ModelAccessDenied(NOT_OWNER if visible else NOT_FOUND, visible=visible)
    try:
        grants = await read_grants(actor)
    except ModelAccessUnavailable:
        await refuse(actor, model_id, need, "policy_store_unavailable")
        raise
    if may(need, actor, model, grants):
        return
    visible = may("see", actor, model, grants)
    await refuse(actor, model_id, need, "no_usage")
    raise ModelAccessDenied(NO_USAGE if visible else NOT_FOUND, visible=visible)


def access_label(actor: SecurityContext, model: Mapping[str, Any], grants: ModelGrants) -> str:
    """How the caller reaches a listed model: ``owner``, ``usage`` or ``administrator``."""
    if owns(actor, model):
        return "owner"
    return "usage" if granted(model, grants) else "administrator"
