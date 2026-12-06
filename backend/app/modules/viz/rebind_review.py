"""Compare immutable dataset fields with a caller-bound inspection at the cutover."""

from __future__ import annotations

import hashlib
from collections import Counter
from dataclasses import dataclass
from uuid import UUID

from pydantic import Field

from app.core.exceptions import LakeSpaceException
from app.core.metadata_db import MetadataPermissionDenied
from app.modules.viz.contracts.common import Contract
from app.modules.viz.contracts.datasets import DatasetDefinition, DatasetField
from app.modules.viz.dataset_service import native_dataset_service
from app.modules.viz.document_service import document_transaction
from app.modules.viz.documents import canonical
from app.sql_frontend.engine import current_engine


class Approval(Contract):
    proposal_digest: str = Field(pattern=r"^[a-f0-9]{64}$")
    field_index: int | None = Field(default=None, strict=True, ge=0, le=1023)


@dataclass(frozen=True)
class FieldMatch:
    previous: DatasetField | None
    proposed: DatasetField | None
    previous_ordinal: int | None
    proposed_ordinal: int | None

    @property
    def exact(self) -> bool:
        if self.previous is None or self.proposed is None:
            return False
        return (
            self.previous_ordinal == self.proposed_ordinal
            and self.previous.source_column == self.proposed.source_column
            and self.previous.physical_type == self.proposed.physical_type
            and self.previous.logical_type == self.proposed.logical_type
            and self.previous.nullable == self.proposed.nullable
            and self.previous.timezone == self.proposed.timezone
        )


def propose_fields(
    previous: tuple[DatasetField, ...],
    proposed: tuple[DatasetField, ...],
) -> tuple[FieldMatch, ...]:
    """Match a unique source name, leaving additions, removals and ambiguity for review."""
    positions: dict[str, list[int]] = {}
    for ordinal, field in enumerate(proposed, start=1):
        positions.setdefault(field.source_column, []).append(ordinal)
    previous_names = Counter(field.source_column for field in previous)
    matches = []
    paired = set()
    for ordinal, field in enumerate(previous, start=1):
        candidates = positions.get(field.source_column, [])
        if len(candidates) == 1 and previous_names[field.source_column] == 1:
            target = candidates[0]
            matches.append(FieldMatch(field, proposed[target - 1], ordinal, target))
            paired.add(target)
        elif (
            not candidates
            and ordinal <= len(proposed)
            and proposed[ordinal - 1].source_column not in previous_names
            and proposed[ordinal - 1].physical_type == field.physical_type
        ):
            # A rename at the same ordinal is a suggestion for individual review.
            matches.append(FieldMatch(field, proposed[ordinal - 1], ordinal, ordinal))
            paired.add(ordinal)
        else:
            matches.append(FieldMatch(field, None, ordinal, None))
    matches.extend(
        FieldMatch(None, field, None, ordinal)
        for ordinal, field in enumerate(proposed, start=1)
        if ordinal not in paired
    )
    return tuple(matches)


def approval_indices(matches: tuple[FieldMatch, ...], field_index: int | None) -> list[int]:
    if field_index is None:
        return [i for i, match in enumerate(matches) if match.exact]
    if not 0 <= field_index < len(matches):
        raise ValueError("Unknown field mapping")
    return [field_index]


async def review(
    user: dict,
    window: UUID,
    identity: UUID,
    revision: int,
    approval: Approval | None = None,
) -> dict:
    """Inspect as the owner, then compare and record the approved proposal in a short PG unit."""
    if current_engine().binds_dataset_queries is not True:
        raise LakeSpaceException(
            "Review requires a caller-bound gateway inspection", status_code=409
        )
    async with document_transaction(
        user, action="REBIND_REVIEW", identity=identity, read_only=True
    ) as repo:
        current = await repo.rebind_window(window)
        head = await repo.head(identity)
        if head["owner_name"] != user["username"] or head["kind"] != "dataset":
            raise MetadataPermissionDenied()
        document = await repo.revision(identity, revision)
        if not isinstance(document, DatasetDefinition):
            raise MetadataPermissionDenied()
    inspection = await native_dataset_service.inspect(
        user, native_dataset_service._selection(document)
    )
    matches = propose_fields(document.fields, inspection.fields)
    proposal = {
        "window_id": str(window),
        "dataset_id": str(identity),
        "revision": revision,
        "owner": head["owner_name"],
        "role": user["active_role"],
        "source": document.schema_fingerprint,
        "target": inspection.schema_fingerprint,
        "draft_revision": head["draft_revision"],
        "metadata_revision": head["metadata_revision"],
        "matches": [
            {
                "previous": m.previous.model_dump(mode="json") if m.previous else None,
                "proposed": m.proposed.model_dump(mode="json") if m.proposed else None,
                "previous_ordinal": m.previous_ordinal,
                "proposed_ordinal": m.proposed_ordinal,
                "exact": m.exact,
            }
            for m in matches
        ],
    }
    digest = hashlib.sha256(canonical(proposal)).hexdigest()
    if approval is not None:
        if approval.proposal_digest != digest:
            raise LakeSpaceException("The proposal changed. Inspect it again.", status_code=409)
        async with document_transaction(user, action="REBIND_APPROVAL", identity=identity) as repo:
            await repo.rebind_window(window)
            observed = await repo.head(identity)
            if any(
                observed[k] != head[k]
                for k in ("owner_name", "metadata_revision", "draft_revision")
            ):
                raise LakeSpaceException("Dataset revision changed", status_code=409)
            await repo.approve_rebind(
                window,
                identity,
                revision,
                head["metadata_revision"],
                digest,
                len(matches),
                [(i, matches[i].exact) for i in approval_indices(matches, approval.field_index)],
            )
    return {**proposal, "digest": digest, "deadline": current["deadline"]}
