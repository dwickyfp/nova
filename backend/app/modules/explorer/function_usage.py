"""A function's use as the caller may see it (frame 04p).

Counts come from LakeSpace's statement audit read in the caller's metadata
transaction (see :mod:`.usage`): an administration role counts every
statement, anyone else only their own. A statement counts when its text calls
the function, qualified by its database or bare while in that database.

"Used in" lists what the caller can already see that calls the function:
views the caller's session lists, published Semantic View metrics the caller
may describe, and tasks the caller's metadata role reads. Only names leave this
module, never a view, metric or task body.

``calls`` (evaluations) comes from the engine's query records when the LakeSpace
engine reports ``function_calls`` for them (:func:`evaluation_counts`);
otherwise it is None and the page shows the statements that called it.
"""

from __future__ import annotations

import logging
import math
import re
from collections import Counter
from datetime import UTC, datetime, timedelta
from typing import Any

from .schemas import (
    AccessGrant,
    DailyValue,
    FunctionInsightsResponse,
    FunctionQueryCount,
    FunctionsUsageResponse,
    TableAccessResponse,
    UsedInItem,
)
from .usage import _events, scope_of

log = logging.getLogger(__name__)

#: Most items one "Used in" list returns.
MAX_USED_IN = 8


def calls_function(sql: str, database: str, name: str, event_database: str | None = None) -> bool:
    """Whether ``sql`` calls ``database.name(...)``, or ``name(...)`` while in ``database``."""
    qualified = re.compile(
        rf"(?<![\w.`])`?{re.escape(database)}`?\s*\.\s*`?{re.escape(name)}`?\s*\(",
        re.IGNORECASE,
    )
    if qualified.search(sql):
        return True
    if event_database is not None and event_database.casefold() != database.casefold():
        return False
    return bool(re.search(rf"(?<![\w.`])`?{re.escape(name)}`?\s*\(", sql, re.IGNORECASE))


#: Most engine query records one Calls figure reads (``DESCRIBE QUERY`` each).
MAX_CALL_RECORDS = 500
_CALLS_TIMEOUT_S = 8.0


def _ai_function_names() -> frozenset[str]:
    """The AI functions LakeSpace registers (``AI_COMPLETE`` …) and ``ai_query``."""
    from app.modules.llm_functions.service import UDF_TEMPLATES

    return frozenset(
        {str(template["function_name"]).casefold() for template in UDF_TEMPLATES.values()}
        | {"ai_query"}
    )


def function_language(properties: str | None) -> str:
    """SQL, Python, Java or AI, from ``SHOW FULL FUNCTIONS`` properties.

    A SQL function whose body calls one of LakeSpace's AI functions is AI.
    """
    text = (properties or "").casefold()
    if "python" in text:
        return "Python"
    if "java" in text or ".jar" in text:
        return "Java"
    if any(
        re.search(rf"(?<![\w.`]){re.escape(name)}\s*\(", text) for name in _ai_function_names()
    ):
        return "AI"
    return "SQL"


async def evaluation_counts(
    user: dict, database: str, names: list[str], rows: list[dict[str, Any]]
) -> dict[str, int] | None:
    """How many times the statements in ``rows`` evaluated each of ``names``.

    Read from the engine's own query records (``DESCRIBE QUERY`` ->
    ``function_calls``, an optional engine contract) in the caller's gateway
    session, which shows only the statements the caller may see. None, so
    the page shows no figure rather than a wrong one, unless the LakeSpace engine
    runs, every statement's record is still kept and carries the field, and
    there are at most ``MAX_CALL_RECORDS`` of them.
    """
    from app.modules.access_control.security_context import SecurityContext
    from app.modules.monitoring import gateway

    if not gateway.on_nova():
        return None
    ids: list[str] = []
    for row in rows:
        sql = row.get("sql_text") or ""
        if not any(calls_function(sql, database, name, row.get("database_name")) for name in names):
            continue
        engine_ids = row.get("engine_query_ids") or []
        if isinstance(engine_ids, str):
            import json

            engine_ids = json.loads(engine_ids)
        if not engine_ids:
            return None  # a statement the engine did not record
        ids.extend(str(value) for value in engine_ids)
    ids = list(dict.fromkeys(ids))
    if len(ids) > MAX_CALL_RECORDS:
        return None
    records = (
        await gateway.statement_statistics(
            SecurityContext.from_session(user), ids, timeout=_CALLS_TIMEOUT_S
        )
        if ids
        else {}
    )
    totals = dict.fromkeys(names, 0)
    for query_id in ids:
        calls = (records.get(query_id) or {}).get("function_calls")
        if calls is None:
            return None
        for name in names:
            totals[name] += int(calls.get(f"{database}.{name}".casefold(), 0))
    return totals


def popularity_level(own: int, others: list[int]) -> int:
    """1–4 bars: the share of the database's functions called at most as often, as in
    the table header (``ceil(at_or_below / n * 4)``); 0 when never called."""
    if own <= 0:
        return 0
    counts = [*others, own]
    at_or_below = sum(1 for count in counts if count <= own)
    return max(1, math.ceil(at_or_below / len(counts) * 4))


async def function_insights(
    user: dict,
    database: str,
    name: str,
    siblings: list[str],
    days: int = 30,
    now: datetime | None = None,
) -> FunctionInsightsResponse:
    """Statements that called one function, its daily calls and what uses it."""
    end = now or datetime.now(UTC)
    since = end - timedelta(days=days)
    names = sorted({name, *siblings})
    rows = await _events(user, database, tuple(names), since)
    counts: Counter[str] = Counter()
    daily: Counter[str] = Counter()
    errors = 0
    for row in rows:
        sql = row.get("sql_text") or ""
        for candidate in names:
            if calls_function(sql, database, candidate, row.get("database_name")):
                counts[candidate] += 1
        if not calls_function(sql, database, name, row.get("database_name")):
            continue
        moment: datetime = row["event_time"]
        daily[moment.astimezone(UTC).date().isoformat()] += 1
        if str(row.get("status") or "").upper() == "ERROR":
            errors += 1
    day_list = [
        (end - timedelta(days=offset)).date().isoformat() for offset in range(days - 1, -1, -1)
    ]
    evaluations = await evaluation_counts(user, database, [name], rows)
    return FunctionInsightsResponse(
        days=days,
        scope=scope_of(user),
        calls=evaluations[name] if evaluations is not None else None,
        queries=counts[name],
        errors=errors,
        per_day=[DailyValue(day=day, value=daily.get(day, 0)) for day in day_list],
        popularity=popularity_level(counts[name], [counts[n] for n in names if n != name]),
        used_in=await used_in(user, database, name),
    )


async def functions_usage(
    user: dict, database: str, names: list[str], days: int = 30, now: datetime | None = None
) -> FunctionsUsageResponse:
    """Statements over ``days`` that called each of ``names`` (frame 07)."""
    since = (now or datetime.now(UTC)) - timedelta(days=days)
    counts: Counter[str] = Counter()
    seen: set[tuple[Any, ...]] = set()
    statements: list[dict[str, Any]] = []
    # At most 32 words a read, as for tables.
    for start in range(0, len(names), 32):
        for row in await _events(user, database, tuple(names[start : start + 32]), since):
            key = (row["event_time"], row.get("user_name"), row.get("sql_text"))
            if key in seen:
                continue
            seen.add(key)
            statements.append(row)
            sql = row.get("sql_text") or ""
            for name in names:
                if calls_function(sql, database, name, row.get("database_name")):
                    counts[name] += 1
    evaluations = await evaluation_counts(user, database, names, statements)
    return FunctionsUsageResponse(
        days=days,
        scope=scope_of(user),
        functions=[
            FunctionQueryCount(
                name=name,
                queries=counts[name],
                calls=evaluations[name] if evaluations is not None else None,
            )
            for name in names
        ],
    )


async def used_in(user: dict, database: str, name: str) -> list[UsedInItem]:
    """Metrics, views and tasks the caller can see that call the function."""
    items: list[UsedInItem] = []
    for source in (_metrics, _views, _tasks):
        try:
            items.extend(await source(user, database, name))
        except Exception:  # noqa: BLE001 - one source failing leaves the others
            log.info("Function references from %s unavailable", source.__name__, exc_info=True)
    return items[:MAX_USED_IN]


async def _metrics(user: dict, database: str, name: str) -> list[UsedInItem]:
    from app.modules.agents.semantic.ir import SemanticModelIR
    from app.modules.intelligence.semantic_views import semantic_view_service

    out: list[UsedInItem] = []
    for view in await semantic_view_service.list(user):
        described = await semantic_view_service.describe(str(view["id"]), user)
        active = described.get("active_version")
        versions = [row for row in described.get("versions") or [] if row]
        version = next((row for row in versions if row.get("version") == active), None)
        if not version:
            continue
        try:
            ir = SemanticModelIR.from_ossie(version["definition"])
        except (TypeError, ValueError, KeyError):
            continue
        for metric in ir.metrics:
            if calls_function(metric.expression, database, name, database):
                out.append(UsedInItem(kind="Metric", label=f"{view['name']} · {metric.name}"))
    return out


async def _views(user: dict, database: str, name: str) -> list[UsedInItem]:
    from .repository import _admin, caller_metadata, check_identifier

    async with caller_metadata(user) as caller:
        relations = await caller.relations("default_catalog", database)
    visible = {view for view, kind in relations.items() if kind == "VIEW"}
    if not visible:
        return []
    check_identifier(database, field="database")
    result = await _admin().execute(
        "SELECT TABLE_NAME, VIEW_DEFINITION FROM information_schema.views WHERE TABLE_SCHEMA = %s",
        [database],
    )
    return [
        UsedInItem(kind="View", label=str(row[0]))
        for row in result["rows"]
        if row[0] in visible and calls_function(str(row[1] or ""), database, name, database)
    ]


async def _tasks(user: dict, database: str, name: str) -> list[UsedInItem]:
    from app.core.metadata_scope import actor_for
    from app.modules.task_orchestration.repository import TaskOrchestrationRepository

    tasks: list[dict[str, Any]] = await TaskOrchestrationRepository(actor_for(user)).list_tasks()
    return [
        UsedInItem(kind="Task", label=str(task["name"]))
        for task in tasks
        if task.get("database_name") == database
        and calls_function(str(task.get("definition") or ""), database, name, database)
    ]


def _matches(values: list[str], expected: str) -> bool:
    import fnmatch

    return any(fnmatch.fnmatchcase(expected.casefold(), value.casefold()) for value in values)


def function_grants(policies: list[dict[str, Any]], database: str, name: str) -> list[AccessGrant]:
    """Roles granted privileges on ``database.name`` by enabled access policies.

    Ranger's function resources are ``database`` + ``function`` (or
    ``global_function``); a policy for other resources does not cover it.
    """
    grants: dict[str, AccessGrant] = {}
    for policy in policies:
        if not policy.get("isEnabled", True) or int(policy.get("policyType", 0)) != 0:
            continue
        resources = policy.get("resources") or {}
        if set(resources) != {"database", "function"}:
            continue
        databases = [str(v) for v in resources["database"].get("values") or []]
        functions = [str(v) for v in resources["function"].get("values") or []]
        if not _matches(databases, database) or not _matches(functions, name):
            continue
        direct = name.casefold() in {value.casefold() for value in functions}
        for item in policy.get("policyItems") or []:
            privileges = [
                str(access.get("type", "")).upper()
                for access in item.get("accesses") or []
                if access.get("isAllowed", True)
            ]
            for role in item.get("roles") or []:
                current = grants.get(role)
                grants[role] = AccessGrant(
                    role=role,
                    privileges=sorted(set(privileges) | set(current.privileges if current else [])),
                    how=current.how if current else ("Direct grant" if direct else "Database rule"),
                    granted_by=(current.granted_by if current else None)
                    or policy.get("updatedBy")
                    or policy.get("createdBy"),
                )
    return sorted(grants.values(), key=lambda grant: grant.role)


async def function_access(user: dict, database: str, name: str) -> TableAccessResponse:
    """Who may call the function; anyone but a security admin sees their own role only."""
    from app.modules.access_control.service import access_control_service

    from .access import _is_security_admin

    grants = function_grants(await access_control_service.list_managed_policies(), database, name)
    if _is_security_admin(user):
        return TableAccessResponse(scope="all", grants=grants, rules=[])
    role = str(user.get("active_role") or "")
    return TableAccessResponse(
        scope="own", grants=[grant for grant in grants if grant.role == role], rules=[]
    )
