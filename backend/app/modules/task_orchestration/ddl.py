"""Shared task definition types: the lowered task, its handlers and its checks.

The LakeSpace engine parses ``CREATE TASK``, ``ALTER TASK`` and ``DROP TASK``;
``gateway_ddl`` turns the engine's analysis into a :class:`LoweredTask`. This
module holds what that lowering, the worker and the metadata store share. It
has no database and no connection.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from app.modules.task_orchestration.graph import (
    Edge,
    Graph,
    GraphValidationError,
    validate_graph,
)
from app.modules.task_orchestration.schemas import OverlapPolicy

#: How a task's body runs. ``sql`` is one statement submitted as a native
#: one-shot ``SUBMIT TASK``; ``sql_script`` is a statement block LakeSpace runs in
#: order through the governed SQL path; ``python`` runs in a sandbox runtime.
USER_HANDLERS = frozenset({"sql", "sql_script", "python"})

#: The user handlers LakeSpace executes itself rather than as a native engine task.
SCRIPT_HANDLERS = frozenset({"sql_script", "python"})

#: The ``handler_config`` key holding the LakeSpace database and schema of a
#: task the app scheduler kept through the W5 cutover (``task_scope``).
GATEWAY_SCOPE = "gateway_scope"

#: Python versions a task may ask for: the notebook runtime image's interpreter.
PYTHON_RUNTIME_VERSIONS = ("3.12",)

DEFAULT_PYTHON_RUNTIME = PYTHON_RUNTIME_VERSIONS[0]

MAX_PYTHON_SOURCE_BYTES = 512 * 1024



class TaskDDLError(ValueError):
    """``CREATE TASK`` is syntactically valid but semantically unusable.

    Raised for a bad clause order, a duplicate clause, an unknown overlap
    policy, an invalid cron expression, or a graph cycle. The message is
    user-facing and carries no credential.
    """



@dataclass(frozen=True)
class LoweredTask:
    """A ``CREATE TASK`` statement lowered to LakeSpace metadata.

    ``body`` is the engine-facing body for one run of the node (the ``AS``
    fragment, e.g. an ``INSERT INTO …``), matching what ``TaskSpec.body`` and
    ``execution.build_submit_task`` consume at execution time. The remaining
    fields are the normalised metadata.

    ``database_name`` / ``schema_name`` scope the task, exactly like a stage
    (``CONFIG_STAGES``): a task belongs to one ``database.schema``, and the
    explorer lists it under that schema. ``name`` is the bare task name, not the
    qualified spelling.
    """

    name: str
    body: str
    database_name: str | None = None
    schema_name: str | None = None
    schedule_kind: str = "manual"
    schedule_expr: str | None = None
    when_expr: str | None = None
    overlap_policy: OverlapPolicy = "skip"
    timezone: str | None = None
    #: Parent task names for a normal ``AFTER`` dependency, in source order.
    after: tuple[str, ...] = ()
    #: Target of a ``FINALIZE`` edge, if present.
    finalize: str | None = None
    #: ``sql`` (native one-shot), ``sql_script`` or ``python``.
    handler: str = "sql"
    #: ``sql_script``: the statements in run order, sliced from the source.
    statements: tuple[str, ...] = ()
    #: ``python``: interpreter version and ``name[==version]`` package pins.
    runtime_version: str | None = None
    packages: tuple[str, ...] = ()
    #: A ``WHEN`` over streams, compiled (``stream_when.py``); ``None`` otherwise.
    when_tree: dict | None = None
    #: ``SUBMIT TASK`` without a schedule: the task runs once, now, as the caller.
    run_once: bool = False
    #: ``SUBMIT TASK``: the statement form the task came from.
    submitted: bool = False

    @property
    def stream_names(self) -> tuple[str, ...]:
        """Streams the ``WHEN`` reads, as ``database.name``."""
        from app.modules.task_orchestration.stream_when import streams_in

        return tuple(dict.fromkeys(streams_in(self.when_tree))) if self.when_tree else ()

    @property
    def language(self) -> str:
        return "python" if self.handler == "python" else "sql"

    @property
    def handler_config(self) -> dict | None:
        """What the worker needs beyond ``definition``; never a credential."""
        if self.handler == "sql_script":
            return {"version": 1, "language": "sql", "statements": list(self.statements)}
        if self.handler == "python":
            return {
                "version": 1,
                "language": "python",
                "runtime_version": self.runtime_version or DEFAULT_PYTHON_RUNTIME,
                "packages": list(self.packages),
            }
        return None

    @property
    def qualified_name(self) -> str:
        """The ``database.schema.name`` spelling, for messages and graph keys."""
        parts = [p for p in (self.database_name, self.schema_name, self.name) if p]
        return ".".join(parts)



def is_create_task(sql: str) -> bool:
    """Return True when ``sql`` is LakeSpace's ``CREATE TASK`` surface.

    A cheap prefix test; leading whitespace and case are ignored.
    """
    return bool(re.match(r"^\s*CREATE\s+TASK\b", sql, re.IGNORECASE))



def _python_body(text: str) -> str:
    """Python source of a ``LANGUAGE PYTHON`` task, checked for syntax only."""
    source = text.strip("\n")
    if not source.strip():
        raise TaskDDLError("the Python task has no code")
    if len(source.encode()) > MAX_PYTHON_SOURCE_BYTES:
        raise TaskDDLError(
            f"a Python task holds at most {MAX_PYTHON_SOURCE_BYTES // 1024} KB of code"
        )
    import textwrap

    source = textwrap.dedent(source)
    try:
        compile(source, "<task>", "exec", dont_inherit=True)
    except SyntaxError as exc:
        raise TaskDDLError(
            f"Python syntax error on line {exc.lineno}: {exc.msg}"
        ) from None
    return source



def script_statements(task: LoweredTask) -> tuple[str, ...]:
    """The statements a script task runs, for effect analysis."""
    return task.statements if task.handler == "sql_script" else ()



def _validate_own_edges(task_name: str, after: tuple[str, ...], finalize: str | None) -> None:
    """Reject a self-edge and validate this statement's edge shape.

    Cross-task cycles (``a AFTER b`` while ``b AFTER a``) need the whole graph,
    which the caller validates after merging with stored rows.
    """
    if task_name in after:
        raise TaskDDLError(f"task {task_name!r} cannot depend on itself (AFTER)")
    if finalize == task_name:
        raise TaskDDLError(f"task {task_name!r} cannot finalize itself")

    graph = Graph.from_edges(
        [task_name, *after, *([finalize] if finalize else [])],
        [Edge(parent=parent, child=task_name) for parent in after],
    )
    try:
        validate_graph(graph)
    except GraphValidationError as exc:  # pragma: no cover - self-cycle caught above
        raise TaskDDLError(f"invalid task graph: {exc}") from exc
