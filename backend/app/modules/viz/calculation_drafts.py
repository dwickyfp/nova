"""D5b "Describe it": Astro drafts a calculated field's formula from plain words.

One bounded call through the shared assistant provider client (its retry,
timeout and endpoint guards apply). The model sees the dataset's field names
and types, the calculation functions and the person's description, never rows
or credentials. Its formula is then checked by the calculation analyzer and
previewed through the governed query like a formula the person typed, so a
formula that does not check is returned as invalid, never saved or run raw.
"""

from __future__ import annotations

import json
import re
from collections.abc import Mapping
from typing import Any
from uuid import UUID

from app.core.exceptions import LakeSpaceException

from .calc import catalog
from .contracts.calculations import CalculationCheck, CalculationDraft, CalculationDraftRequest
from .contracts.datasets import DatasetDefinition
from .contracts.queries import DatasetQueryRequest, QueryMeasure
from .dataset_service import NativeDatasetService

MAX_FIELDS = 200
INSTRUCTIONS = (
    "You write one calculated field in LakeSpace's calculation language for a dashboard. "
    "Reference fields in square brackets, exactly as named, for example [net_revenue]. "
    "Use only the listed fields and functions. Text literals use double quotes. "
    "Conditions use IF ... THEN ... ELSE ... END. Aggregate with SUM, AVG, COUNT, COUNTD, "
    "MIN or MAX when the description asks for a total, average, rate or ratio. "
    "Never write SQL. Return only a JSON object with keys formula (a string) and "
    "notes (at most 3 short sentences, each one assumption the formula makes, "
    "in the person's language) and scope (at most 4 words naming the rows the "
    "value covers, such as \"all members\", in the person's language)."
)


def _parse(content: str) -> tuple[str, tuple[str, ...], str]:
    text = content.strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text, flags=re.IGNORECASE)
    try:
        value = json.loads(text)
    except (TypeError, ValueError):
        raise LakeSpaceException(
            "Astro did not return a formula. Try again.", status_code=502
        ) from None
    formula = value.get("formula") if isinstance(value, dict) else None
    if not isinstance(formula, str) or not formula.strip() or len(formula) > 8000:
        raise LakeSpaceException("Astro did not return a formula. Try again.", status_code=502)
    notes = value.get("notes") if isinstance(value, dict) else None
    kept = tuple(str(item)[:200] for item in notes[:3]) if isinstance(notes, list) else ()
    scope = value.get("scope") if isinstance(value, dict) else None
    words = " ".join(scope.split())[:64] if isinstance(scope, str) else ""
    return formula.strip(), kept, words


async def draft_calculation(
    service: NativeDatasetService, user: Mapping[str, Any], identity: UUID,
    request: CalculationDraftRequest, *, provider: Any = None,
) -> CalculationDraft:
    from app.modules.assistant.provider import AssistantProviderError, assistant_provider

    snapshot = await service._query_snapshot(user, identity, DatasetQueryRequest(
        revision=request.revision, draft=request.draft,
        measures=(QueryMeasure(aggregation="count"),)))
    document = snapshot["definition"]
    if not isinstance(document, DatasetDefinition):
        raise LakeSpaceException("Document not found", status_code=404)
    dashboard = await service._dashboard(user, request.context)
    context = {
        "fields": [{"name": field.name, "type": field.logical_type, "role": field.semantic_role}
                   for field in document.fields[:MAX_FIELDS]],
        "calculated_fields": [item.name for item in dashboard.calculations
                              if item.dataset_id == document.dataset_id],
        "parameters": [item.parameter_id for item in dashboard.parameters
                       if item.kind == "what_if"],
        "functions": [item["syntax"] for item in catalog() if item["kind"] in {"row", "aggregate"}],
        "description": request.description,
    }
    client = provider or assistant_provider
    try:
        answer = await client.complete(messages=[
            {"role": "system", "content": INSTRUCTIONS},
            {"role": "user", "content": json.dumps(context, ensure_ascii=False)},
        ])
    except AssistantProviderError as error:
        raise LakeSpaceException(str(error), status_code=503) from None
    formula, notes, scope = _parse(str(answer.get("content") or ""))
    check = await service.check_calculation(user, identity, CalculationCheck(
        revision=request.revision, draft=request.draft, context=request.context,
        formula=formula, name=request.name,
        preview_by=request.preview_by, preview_window=request.preview_window,
    ))
    return CalculationDraft(formula=formula, notes=notes, scope=scope, check=check)
