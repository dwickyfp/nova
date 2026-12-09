"""Gateway tasks on the Tasks page.

A task created with plain ``CREATE TASK`` belongs to the gateway, not to the
app scheduler (W5 R7). The Tasks page shows those tasks next to the app's
graphs: they are read with ``SHOW TASKS`` and ``SHOW TASK RUNS`` in the
caller's own gateway session, under their active role, so the gateway decides
which tasks and runs the caller sees. A graph is a root task with every task
that runs after it or finalizes it; its id is the root's
``database.schema.name``.

Changes (run, resume, suspend, drop) are statements on the governed SQL path,
like any worksheet statement; this module only reads.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from app.modules.access_control.security_context import SecurityContext

logger = logging.getLogger(__name__)

#: Gateway run states as the Tasks page shows them.
_RUN_STATES = {
    "pending": "pending", "running": "running", "succeeded": "success",
    "failed": "failed", "timed_out": "failed", "interrupted": "failed",
    "cancelled": "cancelled", "skipped": "cancelled",
}
#: Node states for a node's last run.
_NODE_STATES = {
    "pending": "pending", "running": "running", "succeeded": "success",
    "failed": "failed", "timed_out": "failed", "interrupted": "failed",
    "cancelled": "skipped", "skipped": "skipped",
}


@dataclass(frozen=True)
class GatewayTask:
    """One ``SHOW TASKS`` row."""

    name: str
    database_name: str
    schema_name: str
    state: str
    schedule: str | None
    condition: str | None
    overlap: str
    owner_role: str | None
    definition: str
    created_at: datetime | None
    next_run_at: datetime | None
    last_run_state: str | None
    after: tuple[str, ...] = ()
    finalizer_of: str | None = None

    @property
    def qualified(self) -> str:
        return f"{self.database_name}.{self.schema_name}.{self.name}"


@dataclass
class GatewayGraph:
    """A root task and the tasks that run after it or finalize it."""

    graph_id: str
    root: GatewayTask
    tasks: list[GatewayTask] = field(default_factory=list)


def split_names(text: str | None) -> list[str]:
    """``db.schema.name`` of each entry of a ``SHOW TASKS`` name list.

    The gateway writes ``a.b.c, d."e f".g``: identifiers quoted only when
    needed, entries separated by commas.
    """
    names: list[str] = []
    parts: list[str] = []
    current: list[str] = []
    quoted = False
    chars = iter(text or "")
    for char in chars:
        if quoted:
            if char == '"':
                following = next(chars, None)
                if following == '"':
                    current.append('"')
                    continue
                quoted = False
                if following is None:
                    break
                char = following
            else:
                current.append(char)
                continue
        if char == '"':
            quoted = True
        elif char == ".":
            parts.append("".join(current))
            current = []
        elif char == ",":
            parts.append("".join(current))
            names.append(".".join(parts))
            parts, current = [], []
        elif not char.isspace():
            current.append(char)
    if current or parts:
        parts.append("".join(current))
        names.append(".".join(parts))
    return [name for name in names if name]


def quoted(qualified: str) -> str:
    """A ``db.schema.name`` as a quoted SQL reference."""
    return ".".join('"' + part.replace('"', '""') + '"' for part in qualified.split("."))


def schedule_of(task: GatewayTask) -> tuple[str, str | None, str | None]:
    """``(schedule_kind, schedule_expr, timezone)`` of a gateway task."""
    schedule = (task.schedule or "").strip()
    upper = schedule.upper()
    if upper.startswith("CRON "):
        rest = schedule[5:].strip()
        expression, _, tail = rest.partition("'")[2].partition("'")
        zone = None
        if "TIMEZONE" in tail.upper():
            zone = tail.split("'")[1] if tail.count("'") >= 2 else None
        return "cron", expression or None, zone
    if upper.startswith("EVERY "):
        return "interval", schedule[6:].strip() or None, None
    if task.condition:
        return "stream", task.condition, None
    return "manual", None, None


def run_state(state: Any) -> str:
    return _RUN_STATES.get(str(state or "").lower(), "pending")


def node_state(state: Any) -> str | None:
    if not state:
        return None
    return _NODE_STATES.get(str(state).lower(), "pending")


def _row(columns: list[str], values: Any) -> dict[str, Any]:
    return dict(zip(columns, values, strict=False))


async def _show(user: dict[str, Any], statements: list[str]) -> list[list[dict[str, Any]]]:
    """Each statement's rows, run in one caller session under the active role."""
    from app.sql_frontend.engine import current_engine

    actor = SecurityContext.from_session(user)
    results: list[list[dict[str, Any]]] = []
    # The gateway signs the caller in by identity assertion, never a password.
    async with current_engine().connect_as_caller(actor.principal, "", identity=actor) as session:
        for statement in statements:
            result = await session.execute(statement, role=actor.active_role)
            results.append([_row(list(result.columns), row) for row in result.rows])
    return results


def _task(record: dict[str, Any]) -> GatewayTask:
    return GatewayTask(
        name=str(record.get("name") or ""),
        database_name=str(record.get("database_name") or ""),
        schema_name=str(record.get("schema_name") or ""),
        state=str(record.get("state") or "STARTED").upper(),
        schedule=record.get("schedule"),
        condition=record.get("condition"),
        overlap=str(record.get("overlap") or "SKIP").lower(),
        owner_role=record.get("owner_role"),
        definition=str(record.get("definition") or ""),
        created_at=record.get("created_at"),
        next_run_at=record.get("next_run_at"),
        last_run_state=record.get("last_run_state"),
        after=tuple(split_names(record.get("after"))),
        finalizer_of=next(iter(split_names(record.get("finalizer_of"))), None),
    )


def group(tasks: list[GatewayTask]) -> dict[str, GatewayGraph]:
    """Tasks grouped by root; a task whose predecessor is not visible stands alone."""
    by_name = {task.qualified.lower(): task for task in tasks}

    def root_of(task: GatewayTask) -> GatewayTask:
        seen: set[str] = set()
        current = task
        while current.qualified.lower() not in seen:
            seen.add(current.qualified.lower())
            parents = list(current.after)
            if not parents and current.finalizer_of:
                parents = [current.finalizer_of]
            parent = next((by_name[p.lower()] for p in parents if p.lower() in by_name), None)
            if parent is None:
                return current
            current = parent
        return current

    graphs: dict[str, GatewayGraph] = {}
    for task in tasks:
        root = root_of(task)
        graph = graphs.setdefault(root.qualified, GatewayGraph(root.qualified, root))
        graph.tasks.append(task)
    return graphs


def _run(record: dict[str, Any]) -> dict[str, Any]:
    qualified = ".".join(
        str(record.get(key) or "") for key in ("database_name", "schema_name", "name")
    )
    return {
        "id": str(record.get("run_id") or ""),
        "task": qualified,
        "state": run_state(record.get("state")),
        "node_state": node_state(record.get("state")) or "pending",
        "trigger_type": "manual" if record.get("trigger") == "execute" else "schedule",
        "execution_user": record.get("run_as_user"),
        "execution_role": record.get("run_as_role"),
        "requested_by": record.get("requested_by"),
        "scheduled_at": record.get("scheduled_at"),
        "started_at": record.get("started_at") or record.get("scheduled_at"),
        "finished_at": record.get("finished_at"),
        "error": ": ".join(
            str(part) for part in (record.get("error_code"), record.get("reason")) if part
        ) or None,
    }


@dataclass
class GatewayView:
    """The caller's gateway graphs and the recorded runs of their tasks."""

    graphs: dict[str, GatewayGraph]
    runs: list[dict[str, Any]]

    def graph(self, graph_id: str) -> GatewayGraph | None:
        return next(
            (graph for key, graph in self.graphs.items() if key.lower() == graph_id.lower()),
            None,
        )

    def runs_of(self, graph: GatewayGraph) -> list[dict[str, Any]]:
        """A graph's runs: its root's runs, newest first."""
        root = graph.root.qualified.lower()
        return [run for run in self.runs if run["task"].lower() == root]

    def run(self, run_id: str) -> tuple[GatewayGraph, dict[str, Any]] | None:
        for run in self.runs:
            if run["id"] != run_id:
                continue
            for graph in self.graphs.values():
                if any(task.qualified.lower() == run["task"].lower() for task in graph.tasks):
                    return graph, run
        return None


async def read(user: dict[str, Any], *, app_tasks: set[str], with_runs: bool = True) -> GatewayView:
    """The caller's gateway graphs, leaving out the tasks the app scheduler owns.

    ``app_tasks`` holds the lower-cased ``db.schema.name`` of the app's tasks,
    which the app's own graphs already show.
    """
    statements = ["SHOW TASKS IN ACCOUNT"]
    if with_runs:
        statements.append("SHOW TASK RUNS IN ACCOUNT")
    results = await _show(user, statements)
    tasks = [_task(record) for record in results[0]]
    tasks = [task for task in tasks if task.name and task.qualified.lower() not in app_tasks]
    runs = [_run(record) for record in results[1]] if with_runs else []
    runs.sort(key=lambda run: str(run["scheduled_at"] or ""), reverse=True)
    return GatewayView(group(tasks), runs)
