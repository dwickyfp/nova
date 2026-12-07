"""What an agent's bound data looks like to the person viewing it (frame 11a).

For each bound Semantic View: its name, what it covers, how many metrics it
has and how many of them the viewer's active role can read. For each bound
table: its bound columns and which of them are masked for that role. Masks
come from the access-control layer (``effective_access``), never from the
policy engine directly. A metric counts as unreadable when its expression, or
a field of its base dataset, names a column masked on that dataset's source.
Nothing here reads table data.
"""

from __future__ import annotations

import logging
import re
from typing import Any

from app.modules.access_control.security_context import SecurityContext

logger = logging.getLogger(__name__)


async def _masked(principal: str, role: str, table: str) -> dict[str, str]:
    from app.modules.access_control.service import access_control_service

    try:
        effective = await access_control_service.effective_access(
            principal=principal, active_role=role, resource=table)
    except Exception:
        logger.warning("Masked columns unavailable for a bound table", exc_info=True)
        return {}
    return {str(k).casefold(): str(v) for k, v in
            (effective.get("column_restrictions") or {}).items()}


def _names(expression: str) -> set[str]:
    return {token.casefold() for token in re.findall(r"[A-Za-z_][A-Za-z0-9_]*", expression)}


async def agent_data_access(agent: dict[str, Any], user: dict[str, Any]) -> dict[str, Any]:
    from app.modules.agents.semantic.ir import SemanticModelIR
    from app.modules.intelligence.semantic_views import semantic_view_service

    role = SecurityContext.from_session(user).active_role
    principal = str(user["username"])
    masks: dict[str, dict[str, str]] = {}

    async def masked_for(source: str) -> dict[str, str]:
        key = source.casefold()
        if key not in masks:
            masks[key] = await _masked(principal, role, source) if "." in source else {}
        return masks[key]

    views: list[dict[str, Any]] = []
    for view_id in agent.get("semantic_view_ids") or []:
        view = await semantic_view_service.get_active_for_agent(
            view_id, user, agent_id=agent.get("agent_id"))
        if view is None:
            views.append({"id": view_id, "name": view_id, "description": "",
                          "metrics": 0, "readable_metrics": 0, "available": False})
            continue
        ir = SemanticModelIR.from_ossie(view["definition"])
        datasets = {dataset.name: dataset for dataset in ir.datasets}
        readable = 0
        for metric in ir.metrics:
            dataset = datasets.get(metric.base_dataset)
            hidden = await masked_for(dataset.source) if dataset else {}
            used = _names(metric.expression)
            if dataset:
                for item in dataset.fields:
                    if item.name.casefold() in used:
                        used |= _names(item.expression)
            readable += not (used & set(hidden))
        views.append({"id": view_id, "name": view["name"],
                      "description": ir.description, "metrics": len(ir.metrics),
                      "readable_metrics": readable, "available": True})

    tables: list[dict[str, Any]] = []
    for binding in (agent.get("resource_bindings") or {}).get("tables") or []:
        hidden = await masked_for(str(binding["table"]))
        columns = [str(c) for c in binding.get("columns") or []]
        tables.append({"table": binding["table"], "columns": columns,
                       "masked": [c for c in columns if c.casefold() in hidden]})
    return {"role": role, "views": views, "tables": tables}
