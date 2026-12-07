"""Role-visible native write receipts and frozen historical edges."""

from __future__ import annotations

from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, Field

from app.modules.access_control.security_context import SecurityContext
from app.modules.catalog.metadata_repository import catalog_transaction
from app.modules.catalog.metadata_schemas import LineageMapping, LineageNode, LineageResponse
from app.sql_frontend.engine import current_engine


class EngineObject(BaseModel):
    kind: Literal["engine"]
    object_id: UUID


class StageObject(BaseModel):
    kind: Literal["stage"]
    object_id: UUID


class ExternalIceberg(BaseModel):
    kind: Literal["external_iceberg"]
    catalog: str
    table_uuid: UUID


Endpoint = Annotated[EngineObject | StageObject | ExternalIceberg, Field(discriminator="kind")]
Name = tuple[str, str, str]


class Edge(BaseModel):
    mapping: LineageMapping | None = None
    endpoint: Endpoint
    name: Name
    upstream: bool
    statement_kind: str
    last_seen_at: datetime


class Visible(BaseModel):
    id: UUID
    name: Name


class Lookup(BaseModel):
    anchor: Endpoint
    name: Name
    edges: list[Edge]
    history: list[Visible]


def node(
    endpoint: EngineObject | StageObject | ExternalIceberg,
    name: Name,
    kind: str,
    at: datetime | None,
) -> LineageNode:
    if isinstance(endpoint, ExternalIceberg):
        return LineageNode(
            id=f"iceberg:{endpoint.catalog}:{endpoint.table_uuid}",
            full_name=".".join(name),
            status="live",
            statement_kind=kind,
            last_seen_at=at,
            node_kind=endpoint.kind,
            catalog_identity=endpoint.catalog,
            iceberg_uuid=endpoint.table_uuid,
        )
    return LineageNode(
        id=str(endpoint.object_id),
        full_name=".".join(name),
        status="live",
        statement_kind=kind,
        last_seen_at=at,
        node_kind=endpoint.kind,
    )


async def lookup(user: dict, identifier: str, name: Name | None) -> LineageResponse:
    from app.modules.catalog.governance import MetadataNotFound

    identity = SecurityContext.from_session(user)
    if name is not None:
        selector: dict = {"name": name}
    elif len(identifier) == 64:
        async with catalog_transaction(identity, read_only=True) as repo:
            cursor = await repo.connection.execute(
                "SELECT lakespace_meta.catalog_lineage_pinned_id(%s) AS id",
                (identifier,),
            )
            row = await cursor.fetchone()
        if not row or not row["id"]:
            raise MetadataNotFound()
        selector = {"object_id": str(row["id"])}
    else:
        selector = {"object_id": str(UUID(identifier))}
    async with current_engine().connect_as_caller(
        identity.principal, "", identity=identity
    ) as session:

        async def visible_lookup(request: dict) -> Lookup:
            response = await session.catalog_lineage(request)
            if response.get("found") is False:
                raise MetadataNotFound()
            return Lookup.model_validate(response)

        result = await visible_lookup(selector)
        visible: dict[UUID, Name] = {}
        history = []
        if isinstance(result.anchor, EngineObject):
            anchor_id = result.anchor.object_id
            async with catalog_transaction(identity, read_only=True) as repo:
                cursor = await repo.connection.execute(
                    "SELECT * FROM lakespace_meta.catalog_lineage_history(%s)",
                    (anchor_id,),
                )
                history = await cursor.fetchall()
            if history:
                # Resolve old endpoint IDs again on this same caller-bound session.
                others = {
                    r["source_id"] if r["target_id"] == anchor_id else r["target_id"]
                    for r in history
                }
                ordered = sorted(str(x) for x in others)
                for offset in range(0, len(ordered), 400):
                    page = await visible_lookup(
                        {
                            "object_id": str(anchor_id),
                            "historical_endpoints": ordered[offset : offset + 400],
                        }
                    )
                    if page.anchor != result.anchor:
                        raise MetadataNotFound()
                    visible.update((item.id, item.name) for item in page.history)
    grouped: dict[tuple[bool, str], LineageNode] = {}
    for row in history:
        upstream = row["target_id"] == anchor_id
        other = row["source_id"] if upstream else row["target_id"]
        if other in visible:
            candidate = node(
                EngineObject(kind="engine", object_id=other),
                visible[other],
                row["statement_kind"],
                row["last_seen_at"],
            )
            grouped.setdefault((upstream, candidate.id), candidate)
    for edge in result.edges:
        candidate = node(edge.endpoint, edge.name, edge.statement_kind, edge.last_seen_at)
        if isinstance(edge.endpoint, ExternalIceberg):
            candidate.mapping = edge.mapping
        previous = grouped.get((edge.upstream, candidate.id))
        if (
            previous is None
            or previous.last_seen_at is None
            or edge.last_seen_at >= previous.last_seen_at
        ):
            grouped[edge.upstream, candidate.id] = candidate
    root = node(result.anchor, result.name, "", None)
    return LineageResponse(
        id=root.id,
        full_name=root.full_name,
        upstream=[n for (up, _), n in grouped.items() if up],
        downstream=[n for (up, _), n in grouped.items() if not up],
    )
