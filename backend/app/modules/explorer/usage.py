"""Usage of relations from the audit history the caller may read (frames 04, 04r).

Counts come from LakeSpace's statement audit, read in the caller's metadata
transaction: row-level security shows an administration role every statement
and anyone else only their own under the active role, so a figure never
reveals another person's work to a caller who could not see it in Audit.

Only statements that ran count (a failed statement read nothing), and every
page (catalog, schema, table) counts with :func:`count_statements`, so their
figures agree. A statement counts for a relation when its text names it in full
(``catalog.database.name``), or by a shorter name in a statement run where
that name reaches it: ``database.name`` in the catalog, ``name`` alone in the
catalog and database: the name as a whole identifier, never as part of a
longer one (``orders`` is not ``orders_archive``). Text matching is how
LakeSpace's own lineage harvest reads statements too.
"""

from __future__ import annotations

import re
from collections import Counter
from collections.abc import Iterable
from datetime import UTC, datetime, timedelta
from typing import Any

from app.common import roles
from app.common.metadata_audit import AuditReader, audit_filter
from app.core.metadata_scope import actor_for, metadata_transaction

from .schemas import (
    ChangeItem,
    DailyValue,
    DatabaseUsageResponse,
    RankedItem,
    TableUsageResponse,
    TableUsageRow,
)

#: The most statements one usage answer reads.
MAX_EVENTS = 10_000
_WRITE = re.compile(r"^\s*(INSERT|UPDATE|DELETE|MERGE|LOAD|UPSERT|REPLACE)\b", re.IGNORECASE)
_LITERAL = re.compile(r"'(?:[^']|'')*'|\b\d+(?:\.\d+)?\b")
_SPACE = re.compile(r"\s+")


def _engine(catalog: str) -> str | None:
    """The catalog a relation's full name starts with; ``None`` for the
    earlier ``default_catalog``, whose relations were named ``database.name``."""
    return None if catalog == "default_catalog" else catalog


def scope_of(user: dict) -> str:
    return "all" if roles.is_user_admin(user.get("active_role")) else "own"


def names_relation(
    sql: str,
    database: str,
    name: str,
    event_database: str | None,
    *,
    catalog: str | None = None,
    event_schema: str | None = None,
) -> bool:
    """Whether ``sql`` names ``database.name`` (or ``name`` while in ``database``).

    With ``catalog`` (a gateway database whose schema is ``database``), the
    relation is ``catalog.database.name``: a three-part name counts only in
    that catalog, ``database.name`` only in a statement run in ``catalog``,
    and ``name`` alone only in one run in ``catalog`` and ``database``. A
    same-named relation of another catalog or schema is not counted.
    """
    ident = r"`?[\w$]+`?"
    full = re.compile(
        rf"(?<![\w.`])({ident})\s*\.\s*`?{re.escape(database)}`?\s*\.\s*`?{re.escape(name)}`?(?![\w`])",
        re.IGNORECASE,
    )
    if catalog is not None:
        if any(m.group(1).strip("`").casefold() == catalog.casefold() for m in full.finditer(sql)):
            return True
        if event_database is None or event_database.casefold() != catalog.casefold():
            return False
    qualified = re.compile(
        rf"(?<![\w.`]){re.escape(database)}`?\s*\.\s*`?{re.escape(name)}(?![\w`])",
        re.IGNORECASE,
    )
    if qualified.search(sql):
        return True
    if catalog is not None:
        # A bare name resolves only in the schema the statement ran in; with
        # no recorded schema it cannot be told apart from a same-named
        # relation elsewhere, so it is not counted (QA D11).
        if event_schema is None or event_schema.casefold() != database.casefold():
            return False
    elif event_database is not None and event_database.casefold() != database.casefold():
        return False
    bare = re.compile(rf"(?<![\w.`]){re.escape(name)}(?![\w`])|`{re.escape(name)}`", re.IGNORECASE)
    return bool(bare.search(sql))


def _failed(row: dict) -> bool:
    return str(row.get("status") or "").upper() == "ERROR"


def count_statements(
    rows: list[dict], catalog: str, relations: Iterable[tuple[str, str]]
) -> tuple[Counter[tuple[str, str]], dict[tuple[str, str], set[str]]]:
    """Statements and readers per ``(schema, name)`` relation of ``catalog``.

    Each statement that ran counts once per relation it names (see
    :func:`names_relation`); a statement read twice (two batches of words) or
    one that failed is not counted. The catalog, schema and table pages all
    count with this, so their figures agree.
    """
    wanted = list(relations)
    engine = _engine(catalog)
    counts: Counter[tuple[str, str]] = Counter()
    readers: dict[tuple[str, str], set[str]] = {}
    seen: set[tuple[Any, ...]] = set()
    for row in rows:
        if _failed(row):
            continue
        sql = str(row.get("sql_text") or "")
        key = (row.get("event_time"), row.get("user_name"), sql)
        if key in seen:
            continue
        seen.add(key)
        folded = sql.casefold()
        for schema, name in wanted:
            if name.casefold() not in folded:
                continue
            if names_relation(sql, schema, name, row.get("database_name"), catalog=engine,
                              event_schema=row.get("schema_name")):
                counts[(schema, name)] += 1
                if row.get("user_name"):
                    readers.setdefault((schema, name), set()).add(str(row["user_name"]))
    return counts, readers


async def statements_naming(
    user: dict, words: Iterable[str], since: datetime
) -> list[dict]:
    """Statements whose text holds any of ``words``, read 32 words a query."""
    ordered = sorted(set(words))
    rows: list[dict] = []
    for start in range(0, len(ordered), 32):
        rows.extend(await _events(user, "", tuple(ordered[start : start + 32]), since))
    return rows


#: The last prefix covers the service principals created before the rename.
_SERVICE_USER = re.compile(
    r"(^svc[._-]|[._-]svc$|^lakespace_|^nova_)",  # rebrand-r8b: keep, rebrand-r8: keep
    re.IGNORECASE,
)


def is_service_user(name: str) -> bool:
    """A service principal by LakeSpace's naming convention (``*.svc``, ``svc_*``, ``lakespace_*``).

    The kit colours rows that come from services, not people (frame 04: the
    SALES_ETL bar); LakeSpace keeps no principal type, so the name decides.
    """
    return bool(_SERVICE_USER.search(name))


def shape(sql: str) -> str:
    """A statement with literals replaced, so repeated queries group together."""
    return _SPACE.sub(" ", _LITERAL.sub("?", sql)).strip()[:240]


def describe_change(sql: str) -> str | None:
    """A plain description of a schema change statement, or ``None``."""
    text = _SPACE.sub(" ", sql).strip()
    upper = text.upper()
    column = re.search(r"\b(ADD|DROP|MODIFY|RENAME)\s+COLUMN\s+`?([\w]+)`?", text, re.IGNORECASE)
    if upper.startswith("ALTER") and column:
        verb = {"ADD": "added", "DROP": "dropped", "MODIFY": "changed", "RENAME": "renamed"}[
            column.group(1).upper()
        ]
        return f"Column {column.group(2)} {verb}"
    if upper.startswith("ALTER") and " COMMENT" in upper:
        return "Comment edited"
    if upper.startswith("ALTER") and " RENAME " in upper:
        return "Table renamed"
    if upper.startswith("ALTER"):
        return "Table changed"
    if upper.startswith("TRUNCATE"):
        return "Table truncated"
    if upper.startswith("CREATE"):
        return "Table created"
    return None


_SCHEMA_DDL = re.compile(
    r"^\s*(CREATE|DROP|ALTER)\s+(?:OR\s+REPLACE\s+)?(?:EXTERNAL\s+|TEMPORARY\s+|GLOBAL\s+)?"
    r"(TABLE|VIEW|MATERIALIZED\s+VIEW|STREAM|PIPE|FUNCTION|TASK|STAGE|ROUTINE\s+LOAD|SEMANTIC\s+VIEW)"
    r"\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?((?:`?\w+`?\s*\.\s*)?`?\w+`?)",
    re.IGNORECASE,
)
_VERBS = {"CREATE": "Created", "DROP": "Dropped", "ALTER": "Changed"}


def schema_change(sql: str, database: str, event_database: str | None) -> str | None:
    """"Created stream orders_changes" for a DDL statement on an object in ``database``."""
    match = _SCHEMA_DDL.match(sql)
    if not match:
        return None
    parts = [part.strip().strip("`") for part in match.group(3).split(".")]
    if len(parts) == 2:
        if parts[0].casefold() != database.casefold():
            return None
    elif event_database is None or event_database.casefold() != database.casefold():
        return None
    kind = _SPACE.sub(" ", match.group(2)).lower()
    return f"{_VERBS[match.group(1).upper()]} {kind} {parts[-1]}"


def _catalog_change(
    action: str, detail: str | None, object_name: str, full_name: str
) -> str | None:
    column = object_name[len(full_name) + 1 :] if object_name != full_name else None
    if action == "SET_TAG":
        return f"Tag {detail} added" if detail else "Tag added"
    if action == "UNSET_TAG":
        return f"Tag {detail} removed" if detail else "Tag removed"
    if action == "ANNOTATE":
        return f"Column {column} described" if column else "Description edited"
    return None


async def _events(user: dict, database: str, words: tuple[str, ...], since: datetime) -> list[dict]:
    actor = actor_for(user)
    async with metadata_transaction(actor, read_only=True) as scope:
        return await AuditReader(scope.connection).events(
            audit_filter(event_type="query", since=since, sql_contains_any=words, sql_present=True),
            (
                "event_time",
                "user_name",
                "active_role",
                "sql_text",
                "rows_affected",
                "database_name",
                "schema_name",
                "status",
                "duration_ms",
                "engine_query_ids",
            ),
            limit=MAX_EVENTS,
        )


async def table_usage(
    user: dict,
    catalog: str,
    database: str,
    table: str,
    days: int,
    now: datetime | None = None,
) -> TableUsageResponse:
    """Statements naming one relation the caller has already been shown."""
    end = now or datetime.now(UTC)
    since = end - timedelta(days=days)
    rows = [
        row
        for row in await _events(user, database, (table,), since)
        if not _failed(row)
        and names_relation(row["sql_text"] or "", database, table, row.get("database_name"),
                           catalog=_engine(catalog), event_schema=row.get("schema_name"))
    ]
    queries: Counter[str] = Counter()
    roles: Counter[str] = Counter()
    role_service: Counter[str] = Counter()
    people: Counter[str] = Counter()
    writes: Counter[str] = Counter()
    changes: list[ChangeItem] = []
    for row in rows:
        sql = row["sql_text"] or ""
        queries[shape(sql)] += 1
        if row.get("active_role"):
            roles[str(row["active_role"])] += 1
            if is_service_user(str(row.get("user_name") or "")):
                role_service[str(row["active_role"])] += 1
        if row.get("user_name"):
            people[str(row["user_name"])] += 1
        moment: datetime = row["event_time"]
        if _WRITE.match(sql) and str(row.get("status") or "").upper() != "ERROR":
            writes[moment.astimezone(UTC).date().isoformat()] += int(row.get("rows_affected") or 0)
        text = describe_change(sql) if str(row.get("status") or "").upper() != "ERROR" else None
        if text:
            changes.append(ChangeItem(text=text, user_name=row.get("user_name"), event_time=moment))
    durations = sorted(
        int(row["duration_ms"]) for row in rows if row.get("duration_ms") is not None
    )
    changes.extend(await _catalog_changes(user, catalog, database, table, since))
    changes.sort(key=lambda item: item.event_time, reverse=True)
    day_list = [
        (end - timedelta(days=offset)).date().isoformat() for offset in range(days - 1, -1, -1)
    ]
    return TableUsageResponse(
        days=days,
        scope=scope_of(user),
        total_queries=len(rows),
        readers=len(people),
        top_queries=[
            RankedItem(label=label, count=count) for label, count in queries.most_common(5)
        ],
        top_roles=[
            RankedItem(label=label, count=count, service=role_service[label] * 2 > count)
            for label, count in roles.most_common(5)
        ],
        top_people=[
            RankedItem(label=label, count=count, service=is_service_user(label))
            for label, count in people.most_common(5)
        ],
        writes_per_day=[DailyValue(day=day, value=writes.get(day, 0)) for day in day_list],
        changes=changes[:6],
        median_ms=durations[len(durations) // 2] if durations else None,
        slowest_ms=durations[-1] if durations else None,
    )


async def _catalog_changes(
    user: dict,
    catalog: str,
    database: str,
    table: str,
    since: datetime,
) -> list[ChangeItem]:
    """Tag and description edits recorded by the LakeSpace Catalog for this relation."""
    full_name = f"{catalog}.{database}.{table}"
    actor = actor_for(user)
    async with metadata_transaction(actor, read_only=True) as scope:
        rows: list[dict[str, Any]] = await AuditReader(scope.connection).events(
            audit_filter(event_type="CATALOG", status="SUCCESS", since=since),
            ("event_time", "user_name", "action", "object_name", "sql_text"),
            limit=2_000,
        )
    out: list[ChangeItem] = []
    for row in rows:
        name = str(row.get("object_name") or "")
        if name != full_name and not name.startswith(full_name + "."):
            continue
        text = _catalog_change(str(row.get("action") or ""), row.get("sql_text"), name, full_name)
        if text:
            out.append(
                ChangeItem(text=text, user_name=row.get("user_name"), event_time=row["event_time"])
            )
    return out


async def database_usage(
    user: dict,
    catalog: str,
    database: str,
    tables: list[str],
    days: int,
    owners: dict[str, str | None],
    policies: dict[str, list[str]],
    now: datetime | None = None,
) -> DatabaseUsageResponse:
    """Per-table statement and reader counts for tables the caller can list."""
    since = (now or datetime.now(UTC)) - timedelta(days=days)
    counted: Counter[tuple[str, str]] = Counter()
    read_by: dict[tuple[str, str], set[str]] = {}
    if tables:
        counted, read_by = count_statements(
            await statements_naming(user, tables, since), catalog,
            [(database, name) for name in tables],
        )
    changes: list[ChangeItem] = []
    for row in await _events(user, database, ("CREATE", "DROP", "ALTER"), since):
        if str(row.get("status") or "").upper() == "ERROR":
            continue
        text = schema_change(row["sql_text"] or "", database, row.get("database_name"))
        if text:
            changes.append(
                ChangeItem(text=text, user_name=row.get("user_name"), event_time=row["event_time"])
            )
    changes.sort(key=lambda item: item.event_time, reverse=True)
    return DatabaseUsageResponse(
        days=days,
        scope=scope_of(user),
        changes=changes[:6],
        tables=[
            TableUsageRow(
                name=name,
                queries=counted[(database, name)],
                readers=len(read_by.get((database, name), ())),
                owner=owners.get(name),
                policies=policies.get(name, []),
            )
            for name in tables
        ],
    )
