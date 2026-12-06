"""A Semantic View as an Explorer object (frame 04q).

Everything comes from what the caller may already describe in Semantic Views
(``semantic_view_service.describe``): the active version's metrics,
dimensions and tables, its owner and version. Authoring stays in Semantic
Views; the Explorer page only reads.

"Most used metrics" counts the metric names of the caller's own semantic
queries over the period (``audit_semantic_query_usage``, row policy: own rows
under the active role). "Asked through" groups the same rows by where each
question came from (``asked_via``, migration 0083): the Astro assistant, a
Studio agent, or a dashboard on screen. Agent and dashboard names are read
again as the caller; one the caller cannot open is not named. Rows written
before 0083 have no channel and are not counted there.
"""

from __future__ import annotations

import json
from collections import Counter
from datetime import UTC, datetime, timedelta
from typing import Any

import yaml

from .function_usage import popularity_level
from .schemas import RankedItem, SemanticField, SemanticViewInsightsResponse


def _definition(described: dict[str, Any]) -> dict[str, Any] | None:
    active = described.get("active_version")
    versions = [row for row in described.get("versions") or [] if row]
    chosen = next((row for row in versions if row.get("version") == active), None)
    if chosen is None and versions:
        chosen = max(versions, key=lambda row: int(row.get("version") or 0))
    definition = chosen.get("definition") if chosen else None
    if isinstance(definition, str):
        try:
            definition = json.loads(definition)
        except ValueError:
            definition = yaml.safe_load(definition)
    return definition if isinstance(definition, dict) else None


#: The label of each channel that has no agent or dashboard behind it.
CHANNEL_LABELS = {"astro": "Astro", "sql": "SQL (SEMANTIC_VIEW)"}
#: The label of an agent or dashboard the caller cannot open (or that is gone).
UNNAMED = {"chat": "Another agent", "dashboard": "Another dashboard"}


def asked_through_counts(
    rows: list[dict[str, Any]], since: datetime,
) -> Counter[tuple[str, str | None]]:
    """Questions per (channel, agent or dashboard id) since ``since``."""
    counts: Counter[tuple[str, str | None]] = Counter()
    for row in rows:
        created = row.get("created_at")
        if isinstance(created, datetime) and created < since:
            continue
        channel = row.get("asked_via")
        if channel in {"astro", "chat", "dashboard", "sql"}:
            ident = row.get("asked_via_id") if channel in UNNAMED else None
            counts[(str(channel), str(ident) if ident else None)] += 1
    return counts


async def _agent_names(user: dict, ids: set[str]) -> dict[str, str]:
    """Names of the agents the caller can list (own and shared with the active role)."""
    if not ids:
        return {}
    from app.modules.agents.repository import agent_repository
    from app.modules.assistant.security import session_security

    try:
        agents = await agent_repository.list_agents(owner_name=str(user["username"]))
        agents += await agent_repository.list_shared_agents(
            role_name=session_security(user).active_role
        )
    except Exception:  # noqa: BLE001 - a name is descriptive; the count still shows
        return {}
    return {str(a["agent_id"]): str(a["name"]) for a in agents if str(a["agent_id"]) in ids}


async def _dashboard_names(user: dict, ids: set[str]) -> dict[str, str]:
    """Titles of the dashboards the caller may read, as published (or their draft)."""
    from uuid import UUID

    from app.modules.viz.document_service import native_document_service

    names: dict[str, str] = {}
    for ident in sorted(ids)[:20]:
        try:
            identity = UUID(ident)
        except ValueError:
            continue
        for draft in (False, True):
            try:
                snapshot = await native_document_service.read(user, identity, draft=draft)
            except Exception:  # noqa: BLE001 - not readable by the caller: not named
                continue
            definition = snapshot.get("definition")
            title = (definition.get("title") if isinstance(definition, dict)
                     else getattr(definition, "title", None))
            if title:
                names[ident] = str(title)
                break
    return names


async def asked_through(
    user: dict, rows: list[dict[str, Any]], since: datetime,
) -> list[RankedItem]:
    """The channels questions came through, most used first, named as the caller."""
    counts = asked_through_counts(rows, since)
    agents = await _agent_names(user, {i for (c, i) in counts if c == "chat" and i})
    boards = await _dashboard_names(user, {i for (c, i) in counts if c == "dashboard" and i})
    merged: Counter[tuple[str, str]] = Counter()
    for (channel, ident), count in counts.items():
        found = (agents if channel == "chat" else boards).get(ident or "")
        label = CHANNEL_LABELS.get(channel) or found or UNNAMED[channel]
        merged[(channel, label)] += count
    return [
        RankedItem(label=label, count=count, channel=channel)
        for (channel, label), count in merged.most_common(5)
    ]


def most_used(rows: list[dict[str, Any]], since: datetime, known: set[str]) -> list[RankedItem]:
    """Metric names of usage rows since ``since``, most used first."""
    counts: Counter[str] = Counter()
    for row in rows:
        created = row.get("created_at")
        if isinstance(created, datetime) and created < since:
            continue
        names = row.get("metric_names") or []
        if isinstance(names, str):
            names = json.loads(names)
        for name in names:
            if str(name) in known:
                counts[str(name)] += 1
    return [RankedItem(label=label, count=count) for label, count in counts.most_common(5)]


async def semantic_view_insights(
    user: dict, database: str, view_id: str, days: int = 30, now: datetime | None = None
) -> SemanticViewInsightsResponse | None:
    """The page's facts, metrics, dimensions, YAML and the caller's metric usage."""
    from fastapi import HTTPException

    from app.modules.agents.semantic.ir import FieldKind, SemanticModelIR
    from app.modules.intelligence.metadata_repository import intelligence_metadata
    from app.modules.intelligence.semantic_views import _reader, semantic_view_service

    try:
        described = await semantic_view_service.describe(view_id, user)
    except HTTPException:
        return None
    if str(described.get("database_name") or "").casefold() != database.casefold():
        return None
    definition = _definition(described)
    ir = SemanticModelIR.from_ossie(definition) if definition else None
    metrics = [
        SemanticField(name=m.name, description=m.description, expression=m.expression)
        for m in (ir.metrics if ir else ())
    ]
    dimensions = [
        SemanticField(name=f.name, description=f.description, expression=f.expression)
        for dataset in (ir.datasets if ir else ())
        for f in dataset.fields
        if f.kind == FieldKind.DIMENSION
    ]
    end = now or datetime.now(UTC)
    since = end - timedelta(days=days)
    siblings = [
        str(view["id"])
        for view in await semantic_view_service.list(user)
        if str(view.get("database_name") or "").casefold() == database.casefold()
    ]
    ids = sorted({view_id, *siblings})
    async with intelligence_metadata(_reader(user), read_only=True) as repo:
        rows = await repo.semantic_usage_for_models(ids)
    per_view = Counter(
        str(row.get("semantic_model_id"))
        for row in rows
        if not isinstance(row.get("created_at"), datetime) or row["created_at"] >= since
    )
    usage = [row for row in rows if str(row.get("semantic_model_id")) == view_id]
    return SemanticViewInsightsResponse(
        days=days,
        scope="own",
        status=str(described.get("status") or ""),
        owner=described.get("owner_name"),
        version=described.get("active_version"),
        table_count=len(ir.datasets) if ir else 0,
        metrics=metrics,
        dimensions=dimensions,
        yaml=yaml.safe_dump(definition, sort_keys=False, allow_unicode=True) if definition else "",
        most_used_metrics=most_used(usage, since, {m.name for m in metrics}),
        popularity=popularity_level(per_view[view_id], [per_view[i] for i in ids if i != view_id]),
        asked_through=await asked_through(user, usage, since),
    )
