"""Move complete SQL-only task graphs to the gateway's scheduler at W5 (R7).

The cutover operator runs each step during the W5 freeze. Metadata is read
and the fence is written through the metadata migrator login
(``LAKESPACE_METADATA_MIGRATOR_DSN``) in maintenance; gateway statements run
as the administrator ``--actor`` with ``ACCOUNTADMIN`` active::

    python -m app.modules.task_orchestration.ownership_migration export
        --out FILE --bodies FILE
    lakespace-migrate plan-tasks --tasks BODIES --names NAMES > TRANSLATED
    python -m app.modules.task_orchestration.ownership_migration dry-run
        --export FILE --translated FILE
    python -m app.modules.task_orchestration.ownership_migration apply
        --export FILE --translated FILE --actor NAME
    python -m app.modules.task_orchestration.ownership_migration resume
        --export FILE --translated FILE --actor NAME
    python -m app.modules.task_orchestration.ownership_migration rollback
        --export FILE --translated FILE --actor NAME
    python -m app.modules.task_orchestration.ownership_migration rewrite-bodies
        --export FILE --translated FILE
    python -m app.modules.task_orchestration.ownership_migration restore-bodies
        --export FILE --translated FILE

``export`` reads one frozen snapshot: every task, edge and role binding, the
app scheduler's last occurrence of each root and the graphs with an active
run. It writes the snapshot and, for the tasks that move, their bodies in
the ``lakespace-app-tasks/1`` format ``lakespace-migrate plan-tasks``
translates (the app parses no SQL, R11). Both files are owner-only: they
hold task SQL.

``dry-run`` reports every graph: its stable ID, task IDs, target owner and
why it is held. A graph moves only when it is one SQL root with SQL
members, every body translated, a schedule the gateway expresses or a
stream condition (on the root, translated by ``plan-tasks`` into the
gateway's ``WHEN STREAM ... HAS DATA``), one owner role bound to an
execution account and no active run. A root with neither a schedule nor a
stream condition runs only when started by hand and stays on the app
scheduler, as does everything else.

``apply`` fences each moving graph (one ``config_task_transfers`` row per
task, with the app scheduler's watermark), then creates its tasks suspended
on the gateway, gives them to the owner role, pins the role's execution
account (``SET RUN_AS_USER``) and verifies them with ``SHOW TASKS``. The
fence comes first: from then on the app scheduler plans no occurrence and
the app refuses a manual run. A recorded transfer keeps its identity and
watermark when applied again.

``resume`` resumes each applied root strictly after its watermark
(``ALTER TASK ... RESUME AFTER``): the times the freeze skipped coalesce into
one due run. A root the app had suspended stays suspended.

``rollback`` suspends each gateway root, reads its last scheduled occurrence
and hands the graph back to the app scheduler, which records the first time
the rollback window skipped once and then schedules strictly after the last
schedule time.

``rewrite-bodies`` runs after ``apply``. The SQL tasks the app scheduler
keeps (every SQL task without an applied transfer) run on the gateway on the
LakeSpace engine, so their StarRocks bodies are replaced by the statements
``plan-tasks`` translated, run as a script, with the LakeSpace database and
schema of the translation's target in ``handler_config.gateway_scope``. Their
names, scope and graph stay as they are. A task is written only while its
row still holds the body the snapshot exported; one without a translation is
reported as held and keeps its StarRocks body, so it fails on LakeSpace until
it is fixed by hand. ``restore-bodies`` writes the exported StarRocks bodies
back, for a rollback to StarRocks.

Each command prints a JSON report and exits 0 when its result passes, 2 when
a graph is held, and 1 on a refusal. Reports never contain task SQL or a
credential.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
import uuid
from collections import defaultdict
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from psycopg.types.json import Jsonb

from app.modules.task_orchestration.dag import finalizer_targets, graph_from_task_rows
from app.modules.task_orchestration.ddl import GATEWAY_SCOPE
from app.modules.task_orchestration.graph import GraphValidationError, parent_counts, validate_graph
from app.modules.task_orchestration.internal_handlers import HANDLERS
from app.modules.task_orchestration.repository import scope_from_graph_id
from app.modules.task_orchestration.schedule import (
    ScheduleError,
    due_occurrences,
    next_fire,
    parse_cron,
    parse_interval,
)
from app.modules.task_orchestration.scheduler import SCHEDULED_KINDS, build_graphs

#: What a snapshot file says it is.
EXPORT_FORMAT = "lakespace-app-task-transfer/1"
#: The bodies file ``lakespace-migrate plan-tasks`` reads.
BODIES_FORMAT = "lakespace-app-tasks/1"
#: The ``plan-tasks`` report this tool reads.
TRANSLATED_FORMAT = "lakespace-migrate-tasks-report/1"
#: What a report says it is.
REPORT_FORMAT = "lakespace-task-transfer/1"
#: The gateway task's comment: which app task it is, so a run again finds it.
MARKER = "lakespace-task-transfer:"
#: The shortest ``EVERY`` the gateway schedules.
MIN_EVERY_SECONDS = 10
_SQL_HANDLERS = {"sql", "sql_script"}
_OVERLAP = {"skip": "SKIP", "queue": "QUEUE", "allow": "ALLOW"}
_ACTIVE_RUN = "state NOT IN ('success','failed','cancelled')"

Run = Callable[[str], Awaitable[list[dict[str, Any]]]]


class TransferRefused(ValueError):
    """An input this tool does not read: the whole run stops."""


# ── ownership ────────────────────────────────────────────────────────


def plan_ownership(
    tasks: list[dict[str, Any]], edges: list[dict[str, Any]], execution_users: dict[str, str]
) -> dict[str, Any]:
    """Resolve graph membership against the snapshot, without emitting task SQL or secrets."""
    by_name = defaultdict(list)
    for task in tasks:
        by_name[task["name"]].append(task)

    graph_edges = defaultdict(list)
    for edge in edges:
        graph_edges[edge["graph_id"]].append(edge)

    members = defaultdict(set)
    reports: list[dict[str, Any]] = []
    for graph_id, graph in sorted(build_graphs(tasks, edges).items()):
        reasons = set()
        rows = []
        scope = scope_from_graph_id(graph_id)
        try:
            validate_graph(graph)
        except GraphValidationError as exc:
            reasons.add(str(exc))
        for name in sorted(graph.nodes):
            candidates = [
                task
                for task in by_name[name]
                if scope is None or (task["database_name"], task["schema_name"]) == scope
            ]
            if len(candidates) != 1:
                reasons.add(f"Expected one task for {name}, found {len(candidates)}")
            for task in candidates:
                rows.append(task)
                members[task["id"]].add(graph_id)
        handlers = {t.get("handler") or "sql" for t in rows}
        dependencies = graph_from_task_rows(graph.nodes, graph_edges[graph_id])
        roots = sorted(name for name, count in parent_counts(dependencies).items() if not count)
        multi_root = len(roots) > 1
        gateway = handlers <= _SQL_HANDLERS and not multi_root
        changes_cadence = gateway and any(
            t["name"] in roots and t.get("schedule_kind") in SCHEDULED_KINDS for t in rows
        )
        if handlers - (HANDLERS | _SQL_HANDLERS | {"python", "pipe.load"}):
            reasons.add("Unrecognized task handler")
        owner = "gateway" if gateway else "pg"
        if "pipe.load" in handlers:
            owner = "gateway_pipe"
            if handlers != {"pipe.load"} or len(rows) != 1:
                reasons.add("Pipe-owned task shares a graph with other tasks")
        roles = {t.get("owner_role") for t in rows}
        if gateway:
            if len(roles) != 1 or not all(roles):
                reasons.add("Gateway graph requires one owner role")
            if any(not execution_users.get(t.get("owner_role") or "") for t in rows):
                reasons.add("Scheduled execution principal has no recorded role binding")
        reports.append(
            {
                "graph_id": graph_id,
                "target_owner": owner,
                "roots": roots,
                "retained_multi_root": multi_root,
                "refusals": sorted(reasons),
                "tasks": [
                    {
                        "task_id": t["id"],
                        "cadence_change": "catch_up_to_coalesce" if changes_cadence else None,
                        "name": t["name"],
                        "creator": t.get("created_by"),
                        "role": t.get("owner_role"),
                        "scheduled_principal": execution_users.get(t.get("owner_role") or ""),
                        "handler": t.get("handler") or "sql",
                    }
                    for t in sorted(rows, key=lambda t: t["id"])
                ],
            }
        )
    for report in reports:
        for item in report["tasks"]:
            if len(members[item["task_id"]]) > 1:
                report["refusals"].append(f"Task {item['task_id']} occurs in multiple graphs")
    return {
        "graphs": reports,
        "unassigned_task_ids": sorted(t["id"] for t in tasks if t["id"] not in members),
    }


# ── translation to gateway tasks ─────────────────────────────────────


def body_statements(task: dict[str, Any]) -> list[str]:
    """The statements a SQL task runs, in order, as the app stored them."""
    if (task.get("handler") or "sql") == "sql_script":
        from app.modules.task_orchestration.script_task import script_statements

        return script_statements(task)
    definition = str(task.get("definition") or "").strip()
    return [definition] if definition else []


def bodies_file(snapshot: dict[str, Any]) -> dict[str, Any]:
    """The bodies of every SQL task, for ``lakespace-migrate plan-tasks``: the
    tasks that move, and those the app scheduler keeps, whose statements run
    on the gateway on the LakeSpace engine (``rewrite-bodies``)."""
    moving = [t for t in snapshot["tasks"] if (t.get("handler") or "sql") in _SQL_HANDLERS]
    return {
        "format": BODIES_FORMAT,
        "tasks": [
            {"id": t["id"], "database": t["database_name"], "name": t["name"],
             "statements": body_statements(t), **_condition(t)}
            for t in sorted(moving, key=lambda t: t["id"])
        ],
    }


def _condition(task: dict[str, Any]) -> dict[str, Any]:
    """The task's stream condition tree for ``plan-tasks``: the stored typed
    tree, never SQL (R11)."""
    if not task.get("when_ast"):
        return {}
    from app.modules.task_orchestration.stream_when import load

    return {"condition": load(task["when_ast"])}


def _quote(identifier: str) -> str:
    return '"' + identifier.replace('"', '""') + '"'


def _string(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def schedule_clause(task: dict[str, Any]) -> tuple[str | None, str | None]:
    """The gateway ``SCHEDULE`` of a root task, or why it has none."""
    kind = (task.get("schedule_kind") or "").lower()
    expression = str(task.get("schedule_expr") or "")
    zone = str(task.get("timezone") or "UTC")
    try:
        if kind == "interval":
            interval = parse_interval(expression)
            seconds = interval.resolve(datetime.now(UTC)).total_seconds()
            if seconds < MIN_EVERY_SECONDS:
                return None, "schedule_interval"
            return f"EVERY {interval.amount} {interval.unit.upper()}", None
        if kind == "cron":
            parse_cron(expression)
            if zone.upper() in {"UTC", "+00:00", "Z"}:
                zone = "UTC"
            else:
                try:
                    ZoneInfo(zone)
                except (ZoneInfoNotFoundError, ValueError):
                    return None, "schedule_timezone"
            return f"CRON {_string(' '.join(expression.split()))} TIMEZONE {_string(zone)}", None
    except ScheduleError:
        return None, "schedule_invalid"
    return None, "unscheduled_root"


@dataclass
class GatewayTask:
    task_id: str
    name: str
    gateway_task: str
    create_sql: str
    owner_role: str
    run_as_user: str


@dataclass
class GraphTransfer:
    """A graph as the gateway's tasks, root first, or why it stays."""

    graph_id: str
    root_task_id: str | None = None
    tasks: list[GatewayTask] = field(default_factory=list)
    held: list[str] = field(default_factory=list)


def read_translated(path: Path) -> dict[str, dict[str, Any]]:
    """The ``plan-tasks`` report, by app task ID."""
    data = _read_json(path, "plan-tasks report")
    if not isinstance(data, dict) or data.get("format") != TRANSLATED_FORMAT:
        raise TransferRefused(f"{path} is not a lakespace-migrate plan-tasks report")
    return {str(t["id"]): t for t in data.get("tasks", []) if isinstance(t, dict) and "id" in t}


def graph_transfer(
    graph: dict[str, Any], snapshot: dict[str, Any], translated: dict[str, dict[str, Any]]
) -> GraphTransfer:
    """Every gateway statement of one graph the ownership plan gives the gateway."""
    out = GraphTransfer(graph["graph_id"])
    if graph["target_owner"] != "gateway":
        out.held.append(f"target_owner_{graph['target_owner']}")
        return out
    out.held.extend(graph["refusals"])
    if graph["graph_id"] in snapshot["active_graphs"]:
        out.held.append("not_drained")
    tasks = {t["id"]: t for t in snapshot["tasks"]}
    members = [tasks[item["task_id"]] for item in graph["tasks"]]
    names: dict[str, str] = {}
    for task in members:
        report = translated.get(task["id"])
        if report is None:
            out.held.append(f"not_translated:{task['name']}")
        elif report.get("status") != "translated" or not report.get("statements"):
            out.held.extend(
                f"{f.get('code')}:{task['name']}" for f in report.get("manual") or [{}]
            )
        else:
            names[task["name"]] = str(report["target"])
        if task.get("when_expr") and not task.get("when_ast"):
            # A WHEN without streams is SQL the engine evaluated; the
            # gateway's WHEN is over streams only.
            out.held.append(f"condition_sql:{task['name']}")
    edges = [e for e in snapshot["edges"] if e["graph_id"] == graph["graph_id"]]
    finalizes = finalizer_targets(edges)
    root_name = graph["roots"][0] if graph["roots"] else None
    root = next((t for t in members if t["name"] == root_name), None)
    if root is None:
        out.held.append("no_root")
        return out
    out.root_task_id = root["id"]
    for task in members:
        if task is not root and task.get("when_ast"):
            out.held.append(f"condition_on_child:{task['name']}")
    when = None
    if root.get("when_ast"):
        when = (translated.get(root["id"]) or {}).get("when")
        if not when:
            out.held.append(f"condition_not_translated:{root['name']}")
    schedule, reason = schedule_clause(root)
    if reason == "unscheduled_root" and root.get("when_ast"):
        # A stream-triggered root: the gateway checks its WHEN every minute.
        reason = None
    if reason:
        out.held.append(reason)
    if any(parent != root_name for parent in finalizes.values()):
        out.held.append("finalizer_of_member")
    if out.held:
        return out
    role = str(root["owner_role"])
    user = snapshot["execution_users"][role]
    overlap = _OVERLAP.get(str(root.get("overlap_policy") or "skip").lower(), "SKIP")
    ordered = [root] + sorted((t for t in members if t is not root), key=lambda t: t["name"])
    for task in ordered:
        parents = sorted(
            names[e["parent_task"]] for e in edges
            if e["child_task"] == task["name"] and (e.get("edge_kind") or "after") == "after"
        )
        clauses = []
        if task is root:
            if when:
                clauses.append(f"WHEN {when}")
            if schedule:
                clauses.append(f"SCHEDULE = {schedule}")
            clauses.append(f"OVERLAP = {overlap}")
        elif task["name"] in finalizes:
            clauses.append(f"FINALIZER_OF = {names[root['name']]}")
        else:
            clauses.append("AFTER " + ", ".join(parents))
        statements = translated[task["id"]]["statements"]
        body = (statements[0] if len(statements) == 1
                else "BEGIN " + " ".join(s.rstrip(";") + ";" for s in statements) + " END")
        clauses.append(f"COMMENT = {_string(MARKER + task['id'])}")
        target = names[task["name"]]
        out.tasks.append(GatewayTask(
            task_id=task["id"], name=task["name"], gateway_task=target,
            create_sql=f"CREATE TASK {target} " + " ".join(clauses) + f" AS {body}",
            owner_role=role, run_as_user=user,
        ))
    return out


def ownership_sql(task: GatewayTask) -> list[str]:
    """Give the created task to its role, then pin the role's execution account."""
    return [
        f"GRANT OWNERSHIP ON TASK {task.gateway_task} TO ROLE {task.owner_role}",
        f"ALTER TASK {task.gateway_task} SET RUN_AS_USER = {_quote(task.run_as_user)}",
    ]


def rollback_marks(
    root: dict[str, Any], native_watermark: datetime, now: datetime
) -> tuple[datetime | None, datetime]:
    """The app scheduler's restart after a rollback.

    ``coalesced_due`` is the first schedule time strictly after the gateway's
    last occurrence, when the rollback window holds one: the app records it
    once. ``resume_floor`` is the last schedule time at the rollback (or the
    native watermark when none fell after it); the app schedules strictly
    after it.
    """
    kind = root.get("schedule_kind") or ""
    expression = root.get("schedule_expr") or ""
    zone = root.get("timezone") or "UTC"
    first = next_fire(kind, expression, zone, native_watermark)
    if first is None or first > now:
        return None, native_watermark
    last = due_occurrences(kind, expression, zone, first, now, limit=1)
    return first, max(last + [first])


# ── bodies of the tasks the app scheduler keeps ──────────────────────


@dataclass
class BodyRewrite:
    """One kept SQL task's body: as exported, and as the gateway runs it."""

    task_id: str
    name: str
    original: dict[str, Any]
    rewritten: dict[str, Any] | None = None
    held: list[str] = field(default_factory=list)


def _stored(task: dict[str, Any]) -> dict[str, Any]:
    return {"definition": task.get("definition"), "handler": task.get("handler") or "sql",
            "handler_config": task.get("handler_config")}


def body_rewrite(task: dict[str, Any], translated: dict[str, dict[str, Any]]) -> BodyRewrite:
    """The LakeSpace body of a kept SQL task, or why it has none.

    The statements run as a script (``sql_script``) in the database and
    schema of the translation's target, which ``plan-tasks`` names
    ``database.schema.name`` with every table fully named.
    """
    out = BodyRewrite(str(task["id"]), str(task["name"]), _stored(task))
    report = translated.get(out.task_id)
    if report is None:
        out.held.append("not_translated")
    elif report.get("status") != "translated" or not report.get("statements"):
        out.held.extend(str(f.get("code")) for f in report.get("manual") or [{}])
    if task.get("when_expr") and not task.get("when_ast"):
        # A WHEN without streams is StarRocks SQL the worker evaluates.
        out.held.append("condition_sql")
    if out.held or report is None:
        return out
    parts = [p.strip('"') for p in str(report.get("target") or "").split(".")]
    if len(parts) != 3 or not all(parts):
        out.held.append("no_target")
        return out
    statements = [str(s).strip().rstrip(";").rstrip() for s in report["statements"]]
    config = dict(task.get("handler_config") or {})
    config.update(statements=statements, **{GATEWAY_SCOPE: {
        "database": parts[0], "schema": parts[1]}})
    out.rewritten = {"definition": ";\n".join(statements) + ";", "handler": "sql_script",
                     "handler_config": config}
    return out


def _same(row: dict[str, Any], body: dict[str, Any]) -> bool:
    config = row.get("handler_config")
    if isinstance(config, str):
        config = json.loads(config)
    return (row.get("definition") == body["definition"]
            and (row.get("handler") or "sql") == body["handler"]
            and (config or None) == (body["handler_config"] or None))


async def write_bodies(
    snapshot: dict[str, Any], translated: dict[str, dict[str, Any]], *, restore: bool,
) -> list[dict[str, Any]]:
    """``rewrite-bodies`` (``restore=False``) or ``restore-bodies``, as one change.

    A task with a transfer that was not rolled back runs on the gateway's
    scheduler and is left alone. Each other SQL task is written only while
    its row holds the body this step replaces; a row changed since the
    export is reported, never overwritten.
    """
    # The snapshot is the export taken before the cutover: it holds each
    # task's StarRocks body, which restore-bodies writes back.
    tasks = [t for t in snapshot["tasks"] if (t.get("handler") or "sql") in _SQL_HANDLERS]
    plans = [body_rewrite(t, translated) for t in tasks]

    async def body(conn: Any) -> list[dict[str, Any]]:
        moved = {str(r["task_id"]) for r in await _all(conn, (
            "SELECT task_id FROM lakespace_meta.config_task_transfers WHERE state <> "
            "'rolled_back'"))}
        ids = [p.task_id for p in plans]
        rows = {str(r["id"]): r for r in await _all(conn, (
            "SELECT id, definition, handler, handler_config FROM lakespace_meta.config_tasks "
            "WHERE id = ANY(%s) FOR UPDATE"), (ids,))}
        out = []
        for plan in plans:
            row = rows.get(plan.task_id)
            item: dict[str, Any] = {"task_id": plan.task_id, "name": plan.name}
            if plan.task_id in moved:
                out.append({**item, "status": "moved"})
                continue
            if row is None:
                out.append({**item, "status": "missing"})
                continue
            if plan.rewritten is None:
                status = "not_rewritten" if restore else "held"
                out.append({**item, "status": status, "held": sorted(set(plan.held))})
                continue
            want, replaces = ((plan.original, plan.rewritten) if restore
                              else (plan.rewritten, plan.original))
            if _same(row, want):
                out.append({**item, "status": "already_" + ("restored" if restore
                                                             else "rewritten")})
                continue
            if not _same(row, replaces):
                out.append({**item, "status": "changed_since_export"})
                continue
            config = want["handler_config"]
            await conn.execute(
                "UPDATE lakespace_meta.config_tasks SET definition=%s, handler=%s, "
                "handler_config=%s, version=coalesce(version,1)+1, updated_at=now() "
                "WHERE id=%s",
                (want["definition"], want["handler"],
                 None if config is None else Jsonb(config), plan.task_id))
            out.append({**item, "status": "restored" if restore else "rewritten"})
        return out

    result: list[dict[str, Any]] = await _migrator(body, read_only=False)
    return result


# ── report ───────────────────────────────────────────────────────────


def dry_run_rows(snapshot: dict[str, Any], translated: dict[str, dict[str, Any]]) -> list[dict]:
    rows = []
    for graph in snapshot["ownership"]["graphs"]:
        t = graph_transfer(graph, snapshot, translated)
        row: dict[str, Any] = {
            "graph_id": graph["graph_id"], "target_owner": graph["target_owner"],
            "task_ids": [i["task_id"] for i in graph["tasks"]],
            "cadence_change": next(
                (i["cadence_change"] for i in graph["tasks"] if i["cadence_change"]), None),
            "creators": sorted({str(i["creator"]) for i in graph["tasks"] if i["creator"]}),
        }
        if graph["target_owner"] != "gateway":
            row.update(status="stays_" + graph["target_owner"], refusals=graph["refusals"])
        elif t.held:
            row.update(status="held", held=sorted(set(t.held)))
        else:
            row.update(
                status="ready", root_task_id=t.root_task_id,
                gateway_tasks=[x.gateway_task for x in t.tasks],
                owner_role=t.tasks[0].owner_role, run_as_user=t.tasks[0].run_as_user,
                pg_watermark=snapshot["watermarks"].get(t.root_task_id),
            )
        rows.append(row)
    return rows


_PASS = {
    "dry-run": {"ready", "stays_pg", "stays_gateway_pipe"},
    "apply": {"applied", "stays"},
    "resume": {"resumed", "kept_suspended", "stays"},
    "rollback": {"rolled_back", "stays"},
    "rewrite-bodies": {"rewritten", "already_rewritten", "moved"},
    "restore-bodies": {"restored", "already_restored", "not_rewritten", "moved"},
}
_RESULT = {"dry-run": "PLANNED", "apply": "APPLIED", "resume": "RESUMED",
           "rollback": "ROLLED_BACK", "rewrite-bodies": "REWRITTEN",
           "restore-bodies": "RESTORED"}


def report(kind: str, rows: list[dict[str, Any]], unassigned: list[str]) -> tuple[dict, bool]:
    ok = not unassigned and all(r["status"] in _PASS[kind] for r in rows)
    if kind == "dry-run":
        ok = ok and not any(r.get("refusals") for r in rows)
    counts: dict[str, int] = {}
    for r in rows:
        counts[r["status"]] = counts.get(r["status"], 0) + 1
    return {
        "format": REPORT_FORMAT, "kind": kind,
        "result": _RESULT[kind] if ok else "NOT_COMPLETE",
        "counts": counts, "unassigned_task_ids": unassigned, "graphs": rows,
    }, ok


# ── metadata (migrator, in maintenance) ──────────────────────────────


async def _migrator(body: Callable[[Any], Awaitable[Any]], *, read_only: bool) -> Any:
    from app.core.config import MetadataMigratorSettings
    from app.core.metadata_cutover import _admit, _connect, _read_state
    from app.core.metadata_db import MetadataPoolConfig

    settings = MetadataMigratorSettings()  # type: ignore[call-arg]
    config = MetadataPoolConfig(
        settings.dsn.get_secret_value(),
        statement_timeout_ms=settings.statement_timeout_ms,
        lock_timeout_ms=settings.lock_timeout_ms,
    )
    async with await _connect(config) as conn, conn.transaction():
        await conn.execute(
            "SET TRANSACTION ISOLATION LEVEL "
            + ("REPEATABLE READ, READ ONLY" if read_only else "SERIALIZABLE")
        )
        await _admit(conn)
        state = await _read_state(conn, lock=not read_only)
        if not state.maintenance:
            raise TransferRefused("the task transfer runs only while metadata is frozen")
        return await body(conn)


async def _all(conn: Any, sql: str, params: tuple = ()) -> list[dict[str, Any]]:
    return list(await (await conn.execute(sql, params)).fetchall())


def _iso(value: Any) -> str | None:
    return value.astimezone(UTC).isoformat() if isinstance(value, datetime) else None


async def export_snapshot() -> dict[str, Any]:
    async def read(conn: Any) -> dict[str, Any]:
        tasks = await _all(conn, (
            "SELECT id, name, database_name, schema_name, definition, handler, handler_config, "
            "schedule_kind, schedule_expr, timezone, when_expr, when_ast, overlap_policy, "
            "owner_role, created_by, lifecycle_state, created_at "
            "FROM lakespace_meta.config_tasks ORDER BY id"))
        edges = await _all(conn, (
            "SELECT graph_id, parent_task, child_task, edge_kind "
            "FROM lakespace_meta.config_task_edges ORDER BY graph_id, id"))
        bindings = await _all(
            conn, "SELECT role_name, execution_user FROM lakespace_meta.config_task_role_bindings")
        marks = await _all(conn, (
            "SELECT root_task_id, max(scheduled_at) AS at "
            "FROM lakespace_meta.scheduled_occurrences GROUP BY root_task_id"))
        active = await _all(conn, (
            f"SELECT DISTINCT graph_id FROM lakespace_meta.config_task_graph_runs WHERE "
            f"{_ACTIVE_RUN}"))
        transfers = await _all(conn, "SELECT * FROM lakespace_meta.config_task_transfers")
        return {"tasks": tasks, "edges": edges, "bindings": bindings, "marks": marks,
                "active": active, "transfers": transfers}

    data = await _migrator(read, read_only=True)
    execution_users = {r["role_name"]: r["execution_user"] for r in data["bindings"]}
    tasks = []
    for t in data["tasks"]:
        config = t.get("handler_config")
        tasks.append({**t, "created_at": _iso(t.get("created_at")),
                      "handler_config": config if not isinstance(config, str)
                      else json.loads(config)})
    watermarks = {str(r["root_task_id"]): _iso(r["at"]) for r in data["marks"]}
    for t in tasks:
        watermarks.setdefault(t["id"], t["created_at"])
    return {
        "format": EXPORT_FORMAT,
        "exported_at": datetime.now(UTC).isoformat(),
        "tasks": tasks,
        "edges": data["edges"],
        "execution_users": execution_users,
        "watermarks": watermarks,
        "active_graphs": sorted(str(r["graph_id"]) for r in data["active"]),
        "transfers": {str(r["task_id"]): {k: _iso(v) or v for k, v in r.items()}
                      for r in data["transfers"]},
        "ownership": plan_ownership(tasks, data["edges"], execution_users),
    }


#: A recorded state only moves forward; ``fence`` inserts the row.
_STEP_ORDER = {"fenced": 1, "applied": 2, "resumed": 3, "rolled_back": 4}
_TRANSFER_COLUMNS = ("graph_id", "root_task_id", "gateway_task", "execution_user",
                     "execution_role")


async def record_transfers(
    graph: GraphTransfer, creators: dict[str, str | None], changed_by: str, change: str,
    marks: dict[str, Any] | None = None,
) -> list[str]:
    """Write the graph's transfer rows as one change: ``fence`` (insert,
    with the app's watermark read now), ``applied``, ``resumed`` or
    ``rolled_back``. Returns why a recorded row disagrees, when it does."""

    async def body(conn: Any) -> list[str]:
        rows = {r["task_id"]: r for r in await _all(conn, (
            "SELECT * FROM lakespace_meta.config_task_transfers WHERE graph_id=%s FOR UPDATE"),
            (graph.graph_id,))}
        watermark = None
        if change == "fence":
            active = await _all(conn, (
                f"SELECT 1 FROM lakespace_meta.config_task_graph_runs WHERE graph_id=%s "
                f"AND {_ACTIVE_RUN} LIMIT 1"), (graph.graph_id,))
            if active:
                return ["not_drained"]
            mark = await _all(conn, (
                "SELECT coalesce((SELECT max(scheduled_at) FROM "
                "lakespace_meta.scheduled_occurrences "
                "WHERE root_task_id=%s), (SELECT created_at FROM lakespace_meta.config_tasks "
                "WHERE id=%s)) AS at"), (graph.root_task_id, graph.root_task_id))
            watermark = mark[0]["at"] if mark else None
            if watermark is None:
                return ["no_watermark"]
        problems = []
        for task in graph.tasks:
            want = (graph.graph_id, graph.root_task_id, task.gateway_task, task.run_as_user,
                    task.owner_role)
            row = rows.get(task.task_id)
            if row is not None and tuple(row[c] for c in _TRANSFER_COLUMNS) != want:
                problems.append(f"transfer_differs:{task.name}")
            elif row is not None and row["state"] == "rolled_back" and change != "rolled_back":
                # Moving it again needs a new watermark: an owner decision.
                problems.append(f"rolled_back:{task.name}")
            elif row is None and change != "fence":
                problems.append(f"not_fenced:{task.name}")
        if change == "rolled_back" and marks is None:
            problems.append("no_watermark")
        if problems:
            return problems
        for task in graph.tasks:
            row = rows.get(task.task_id)
            if row is None:
                await conn.execute(
                    "INSERT INTO lakespace_meta.config_task_transfers (task_id, graph_id, "
                    "root_task_id, gateway_task, owner_scheduler, state, execution_user, "
                    "execution_role, creator, cadence_change, pg_watermark, changed_by) "
                    "VALUES (%s,%s,%s,%s,'gateway','fenced',%s,%s,%s,%s,%s,%s)",
                    (task.task_id, graph.graph_id, graph.root_task_id, task.gateway_task,
                     task.run_as_user, task.owner_role, creators.get(task.task_id),
                     "catch_up_to_coalesce", watermark, changed_by))
            elif change == "rolled_back" and marks is not None:
                if row["state"] != "rolled_back":
                    await conn.execute(
                        "UPDATE lakespace_meta.config_task_transfers SET owner_scheduler='pg', "
                        "state='rolled_back', native_watermark=%s, coalesced_due=%s, "
                        "resume_floor=%s, changed_by=%s, revision=revision+1 WHERE task_id=%s",
                        (marks["native_watermark"], marks["coalesced_due"],
                         marks["resume_floor"], changed_by, task.task_id))
            elif _STEP_ORDER.get(change, 0) > _STEP_ORDER[row["state"]]:
                await conn.execute(
                    "UPDATE lakespace_meta.config_task_transfers SET state=%s, changed_by=%s, "
                    "revision=revision+1 WHERE task_id=%s", (change, changed_by, task.task_id))
        return problems

    result: list[str] = await _migrator(body, read_only=False)
    return result


async def recorded_watermark(task_id: str) -> datetime | None:
    async def body(conn: Any) -> Any:
        rows = await _all(conn, (
            "SELECT pg_watermark FROM lakespace_meta.config_task_transfers WHERE task_id=%s"),
            (task_id,))
        return rows[0]["pg_watermark"] if rows else None

    return await _migrator(body, read_only=True)


# ── gateway ──────────────────────────────────────────────────────────


async def shown_task(run: Run, gateway_task: str) -> dict[str, Any] | None:
    database, schema, name = (p.strip('"') for p in gateway_task.split("."))
    rows = await run(
        f"SHOW TASKS LIKE {_string(name)} IN SCHEMA {_quote(database)}.{_quote(schema)}")
    found = [r for r in rows if str(r.get("name", "")).lower() == name.lower()]
    return found[0] if found else None


def _ours(shown: dict[str, Any], task: GatewayTask) -> bool:
    return str(shown.get("comment") or "") == MARKER + task.task_id


def _owned(shown: dict[str, Any], task: GatewayTask) -> bool:
    return (str(shown.get("owner_role")) == task.owner_role
            and str(shown.get("run_as_user")) == task.run_as_user
            and str(shown.get("run_as_role")) == task.owner_role)


async def apply_graph(graph: GraphTransfer, run: Run) -> dict[str, Any]:
    """Create, own and verify each task; the root first so children bind it."""
    shown_states = {}
    for task in graph.tasks:
        shown = await shown_task(run, task.gateway_task)
        if shown is not None and not _ours(shown, task):
            return {"status": "exists_differs", "task": task.name}
        if shown is None:
            await run(task.create_sql)
        shown = await shown_task(run, task.gateway_task)
        if shown is not None and not _owned(shown, task):
            for sql in ownership_sql(task):
                await run(sql)
            shown = await shown_task(run, task.gateway_task)
        if shown is None or not (_ours(shown, task) and _owned(shown, task)):
            return {"status": "not_verified", "task": task.name, "shown": {
                k: (shown or {}).get(k) for k in ("owner_role", "run_as_user", "run_as_role")}}
        shown_states[task.name] = str(shown.get("state"))
    return {"status": "verified", "states": shown_states}


# ── command line ─────────────────────────────────────────────────────


def _read_json(path: Path, what: str) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        position = getattr(error, "lineno", None)
        raise TransferRefused(
            f"{what} {path} is not readable" + (f" (line {position})" if position else "")
        ) from None


def read_snapshot(path: Path) -> dict[str, Any]:
    data = _read_json(path, "snapshot")
    if not isinstance(data, dict) or data.get("format") != EXPORT_FORMAT:
        raise TransferRefused(f"{path} is not a {EXPORT_FORMAT} snapshot")
    return data


def _write_private(path: Path, data: Any) -> None:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as out:
        os.fchmod(out.fileno(), 0o600)
        out.write(json.dumps(data, indent=2, default=str) + "\n")


def _gateway(actor: str) -> Run:
    from app.modules.pipes.gateway import _run as run_on_gateway

    caller = {"username": actor, "role": "ACCOUNTADMIN",
              "session_id": f"task-transfer-{uuid.uuid4().hex[:16]}",
              "security_context_version": 1}

    async def run(sql: str) -> list[dict[str, Any]]:
        return await run_on_gateway(sql, caller)

    return run


async def _apply(t: GraphTransfer, creators: dict, actor: str, run: Run) -> dict[str, Any]:
    problems = await record_transfers(t, creators, actor, "fence")
    if problems:
        return {"status": "held", "held": problems}
    verified = await apply_graph(t, run)
    if verified["status"] != "verified":
        return verified
    problems = await record_transfers(t, creators, actor, "applied")
    if problems:
        return {"status": "held", "held": problems}
    return {"status": "applied", "gateway_tasks": [x.gateway_task for x in t.tasks]}


async def _resume(
    t: GraphTransfer, root_task: dict[str, Any], creators: dict, actor: str, run: Run,
) -> dict[str, Any]:
    root = t.tasks[0]
    shown = await shown_task(run, root.gateway_task)
    watermark = await recorded_watermark(root.task_id)
    if shown is None or watermark is None or not _owned(shown, root):
        return {"status": "held", "held": ["not_applied"]}
    if str(root_task.get("lifecycle_state") or "STARTED").upper() != "STARTED":
        return {"status": "kept_suspended"}
    after = watermark.astimezone(UTC).isoformat()
    if str(shown.get("state", "")).lower() != "started":
        await run(f"ALTER TASK {root.gateway_task} RESUME AFTER {_string(after)}")
    problems = await record_transfers(t, creators, actor, "resumed")
    if problems:
        return {"status": "held", "held": problems}
    return {"status": "resumed", "after": after}


async def _rollback(
    t: GraphTransfer, root_task: dict[str, Any], creators: dict, actor: str, run: Run,
) -> dict[str, Any]:
    root = t.tasks[0]
    shown = await shown_task(run, root.gateway_task)
    if shown is None:
        return {"status": "held", "held": ["not_applied"]}
    if str(shown.get("state", "")).lower() == "started":
        await run(f"ALTER TASK {root.gateway_task} SUSPEND")
        shown = await shown_task(run, root.gateway_task) or shown
    native = shown.get("last_scheduled_at") or await recorded_watermark(root.task_id)
    if isinstance(native, str):
        native = datetime.fromisoformat(native)
    if not isinstance(native, datetime):
        return {"status": "held", "held": ["no_watermark"]}
    coalesced, floor = rollback_marks(root_task, native, datetime.now(UTC))
    marks = {"native_watermark": native, "coalesced_due": coalesced, "resume_floor": floor}
    problems = await record_transfers(t, creators, actor, "rolled_back", marks)
    if problems:
        return {"status": "held", "held": problems}
    return {"status": "rolled_back", **{k: _iso(v) for k, v in marks.items()}}


async def _step(
    kind: str, snapshot: dict[str, Any], translated: dict[str, dict[str, Any]], actor: str,
) -> list[dict[str, Any]]:
    """Run one step per graph. The gateway refusing a statement (already
    redacted) fails that graph only; running the step again goes on from
    what the gateway and the transfer rows show."""
    from app.modules.pipes.gateway import GatewayPipeError

    run = _gateway(actor)
    tasks = {t["id"]: t for t in snapshot["tasks"]}
    rows = []
    for graph in snapshot["ownership"]["graphs"]:
        row: dict[str, Any] = {"graph_id": graph["graph_id"]}
        t = graph_transfer(graph, snapshot, translated)
        if t.held:
            # Only apply can still move a held graph; later steps leave it where it is.
            held = graph["target_owner"] == "gateway" and kind == "apply"
            row.update(status="held" if held else "stays", held=sorted(set(t.held)))
            rows.append(row)
            continue
        creators = {i["task_id"]: i["creator"] for i in graph["tasks"]}
        root_task = tasks[t.tasks[0].task_id]
        try:
            if kind == "apply":
                row.update(await _apply(t, creators, actor, run))
            elif kind == "resume":
                row.update(await _resume(t, root_task, creators, actor, run))
            else:
                row.update(await _rollback(t, root_task, creators, actor, run))
        except GatewayPipeError as error:
            row.update(status="failed", error=error.message)
        rows.append(row)
    return rows


async def _main(argv: list[str]) -> tuple[dict[str, Any], bool]:
    parser = argparse.ArgumentParser(
        prog="task_orchestration.ownership_migration", description=__doc__.split("\n")[0])
    sub = parser.add_subparsers(dest="command", required=True)
    exp = sub.add_parser("export")
    exp.add_argument("--out", type=Path, required=True)
    exp.add_argument("--bodies", type=Path, required=True)
    for command in ("dry-run", "apply", "resume", "rollback", "rewrite-bodies",
                    "restore-bodies"):
        p = sub.add_parser(command)
        p.add_argument("--export", type=Path, required=True)
        p.add_argument("--translated", type=Path, required=True)
        if command in ("apply", "resume", "rollback"):
            p.add_argument("--actor", required=True)
    args = parser.parse_args(argv)

    if args.command == "export":
        snapshot = await export_snapshot()
        _write_private(args.out, snapshot)
        _write_private(args.bodies, bodies_file(snapshot))
        return {"format": REPORT_FORMAT, "kind": "export", "result": "EXPORTED",
                "tasks": len(snapshot["tasks"]), "graphs": len(snapshot["ownership"]["graphs"]),
                "unassigned_task_ids": snapshot["ownership"]["unassigned_task_ids"]}, True
    snapshot = read_snapshot(args.export)
    translated = read_translated(args.translated)
    unassigned = snapshot["ownership"]["unassigned_task_ids"]
    if args.command == "dry-run":
        return report("dry-run", dry_run_rows(snapshot, translated), unassigned)
    if args.command in ("rewrite-bodies", "restore-bodies"):
        rows = await write_bodies(
            snapshot, translated, restore=args.command == "restore-bodies")
        # Every task is reported by itself: no task is outside a row here.
        return report(args.command, rows, [])
    rows = await _step(args.command, snapshot, translated, args.actor)
    return report(args.command, rows, unassigned)


def main(argv: list[str] | None = None) -> int:
    try:
        result, ok = asyncio.run(_main(sys.argv[1:] if argv is None else argv))
    except TransferRefused as error:
        print(f"task transfer: {error}", file=sys.stderr)
        return 1
    print(json.dumps(result, indent=2, default=str))
    return 0 if ok else 2


if __name__ == "__main__":
    sys.exit(main())
