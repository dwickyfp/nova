"""Historical lineage endpoints verified against the two frozen catalogs."""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass
from uuid import UUID


@dataclass(frozen=True)
class LegacyEndpoint:
    id: str
    catalog: str
    database: str
    name: str
    kind: str


@dataclass(frozen=True)
class NativeEndpoint:
    id: UUID
    database: str
    schema: str
    name: str
    kind: str
    revision: int


@dataclass(frozen=True)
class Evidence:
    """One identity correspondence verified by the operator during the freeze."""

    legacy: LegacyEndpoint
    native: NativeEndpoint


def verified_pairs(
    evidence: list[Evidence],
    legacy: dict[str, LegacyEndpoint],
    native: dict[UUID, NativeEndpoint],
) -> dict[str, NativeEndpoint]:
    """Keep only one-to-one claims whose two complete identities are still live."""
    left = Counter(e.legacy.id for e in evidence)
    right = Counter(e.native.id for e in evidence)
    return {
        e.legacy.id: e.native
        for e in evidence
        if left[e.legacy.id] == right[e.native.id] == 1
        and legacy.get(e.legacy.id) == e.legacy
        and native.get(e.native.id) == e.native
        and e.legacy.kind == e.native.kind
    }
