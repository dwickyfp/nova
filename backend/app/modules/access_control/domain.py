"""Provider-neutral access-control domain objects."""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum


class ProjectionState(StrEnum):
    PENDING = "PENDING"
    PROVISIONING = "PROVISIONING"
    PROPAGATING = "PROPAGATING"
    ACTIVE = "ACTIVE"
    ERROR = "ERROR"
    DRIFTED = "DRIFTED"
    DELETING = "DELETING"


@dataclass(frozen=True, slots=True)
class RoleProjection:
    name: str
    state: ProjectionState
    message: str | None = None


@dataclass(frozen=True, slots=True)
class AccessRequest:
    """One access check at LakeSpace database, schema, or table level."""

    access: str
    catalog: str
    database: str | None = None
    table: str | None = None
