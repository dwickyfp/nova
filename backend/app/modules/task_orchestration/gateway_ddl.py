"""Tasks the app scheduler owns, from the LakeSpace engine's analysis (W5 R11).

What: on the LakeSpace engine the gateway parses every task statement. The
app keeps the tasks its scheduler owns (decided for R7): a Python body, a
task ``AFTER`` an app task (a mixed graph) and ``ALTER``, ``DROP`` or
``EXECUTE TASK`` of one of those. ``app.modules.query.native`` hands such a
statement here with the analysis's ``task`` or ``task_alter`` detail, and this
module applies it through the scheduler's own lowering, without the app's
SQL grammar.

How: :func:`lower_definition` maps a ``CREATE TASK`` detail to the same
:class:`LoweredTask` the StarRocks path builds, and
:func:`apply_task_statement` persists it, changes the lifecycle, the schedule
or the overlap policy, drops the task or queues a manual run, with the
ownership rules every task API uses. A property the app scheduler has no
place for (``RETRIES``, ``TIMEOUT``, ``RUN_AS_USER``, ``COMMENT``) is refused
rather than dropped.
"""

from __future__ import annotations

from typing import Any

from app.modules.task_orchestration.ddl import (
    DEFAULT_PYTHON_RUNTIME,
    LoweredTask,
    TaskDDLError,
    _python_body,
    _validate_own_edges,
)
from app.modules.task_orchestration.lowering import TaskLoweringError
from app.sql_frontend.engine.analysis import TaskAlteration, TaskDefinition

#: ``CREATE TASK`` properties the app scheduler stores.
_CREATE_PROPERTIES = frozenset(
    {"SCHEDULE", "OVERLAP", "FINALIZER_OF", "LANGUAGE", "RUNTIME_VERSION", "PACKAGES"}
)
#: ``ALTER TASK ... SET`` properties the app scheduler changes.
_SET_PROPERTIES = frozenset({"SCHEDULE", "OVERLAP"})


def _parts(name: str) -> tuple[str, ...]:
    """The parts of a name as the engine prints it: unquoted parts folded to
    lower case, ``"quoted"`` parts kept."""
    parts: list[str] = []
    current: list[str] = []
    quoted = False
    in_quotes = False
    index = 0
    while index < len(name):
        char = name[index]
        if char == '"':
            if in_quotes and index + 1 < len(name) and name[index + 1] == '"':
                current.append('"')
                index += 2
                continue
            in_quotes = not in_quotes
            quoted = True
        elif char == "." and not in_quotes:
            parts.append("".join(current) if quoted else "".join(current).lower())
            current, quoted = [], False
        else:
            current.append(char)
        index += 1
    parts.append("".join(current) if quoted else "".join(current).lower())
    if any(not part for part in parts) or len(parts) > 3:
        raise TaskDDLError(f"{name} is not a task name")
    return tuple(parts)


def task_scope(
    name: str | tuple[str, ...], database: str | None, schema: str | None,
) -> tuple[str, str | None, str]:
    """``(name, database, schema)`` of a task name as printed, or of a name's
    resolved parts, with the session's defaults."""
    parts = _parts(name) if isinstance(name, str) else tuple(name)
    if not parts or len(parts) > 3:
        raise TaskDDLError("not a task name")
    if len(parts) == 3:
        return parts[2], parts[0], parts[1]
    if len(parts) == 2:
        return parts[1], database, parts[0]
    return parts[0], database, schema or "default"


def _parent(name: str, database: str | None, schema: str) -> str:
    """A parent or finalizer: a task of the same ``database.schema``."""
    bare, parent_database, parent_schema = task_scope(name, database, schema)
    if (parent_database, parent_schema) != (database, schema):
        raise TaskDDLError(
            f"{name} is in another schema; a task graph is scoped to one database.schema"
        )
    return bare


def _when_tree(
    when: Any, database: str | None, schema: str | None,
) -> dict[str, Any] | None:
    """``STREAM a HAS DATA AND STREAM b HAS DATA OR ...`` as the scheduler's tree:
    ``AND`` binds before ``OR``, as in SQL. Each stream is a gateway stream,
    named ``database.schema.stream`` with the session's defaults, as the
    gateway resolves the name (W5 R7)."""
    if not when:
        return None
    streams, connectives = list(when["streams"]), list(when["connectives"])
    leaves = []
    for stream in streams:
        parts = _parts(stream)
        stream_database = parts[0] if len(parts) == 3 else database
        stream_schema = parts[-2] if len(parts) >= 2 else schema
        if not stream_database or not stream_schema:
            raise TaskDDLError(f"{stream}: name the stream database.schema.stream")
        leaves.append({
            "op": "has_data", "stream": f"{stream_database}.{stream_schema}.{parts[-1]}",
        })
    groups: list[list[dict[str, Any]]] = [[leaves[0]]]
    for connective, leaf in zip(connectives, leaves[1:], strict=True):
        if connective == "and":
            groups[-1].append(leaf)
        else:
            groups.append([leaf])
    terms = [group[0] if len(group) == 1 else {"op": "and", "args": group} for group in groups]
    return terms[0] if len(terms) == 1 else {"op": "or", "args": terms}


def _schedule(value: Any) -> tuple[str, str | None, str | None]:
    """``(schedule_kind, schedule_expr, timezone)`` of a ``SCHEDULE`` property."""
    from app.modules.task_orchestration.schedule import (
        ScheduleError,
        parse_cron,
        parse_interval,
    )

    if value is None:
        return "manual", None, None
    try:
        if isinstance(value, dict) and "every" in value:
            parse_interval(str(value["every"]))
            return "interval", str(value["every"]), None
        if isinstance(value, dict) and "cron" in value:
            parse_cron(str(value["cron"]))
            return "cron", str(value["cron"]), value.get("timezone")
    except ScheduleError as exc:
        raise TaskDDLError(str(exc)) from None
    raise TaskDDLError("SCHEDULE is EVERY <duration> or CRON '<expression>'")


def _overlap(value: Any) -> str:
    policy = str(value or "SKIP").lower()
    if policy not in {"skip", "queue", "allow"}:
        raise TaskDDLError("OVERLAP is SKIP, QUEUE or ALLOW")
    return policy


def _script(statements: tuple[str, ...]) -> tuple[str, ...]:
    """A SQL body the gateway already parsed: the guard and no stored credential."""
    from app.common.sql_guard import guard_sql, redact_sql_credentials
    from app.core.exceptions import ForbiddenSQLError

    for index, text in enumerate(statements, start=1):
        try:
            guard_sql(text)
        except ForbiddenSQLError as exc:
            raise TaskDDLError(f"statement {index}: {exc.message}") from None
        if redact_sql_credentials(text) != text:
            raise TaskDDLError(f"statement {index}: a task must not store credentials")
    return statements


def lower_definition(
    definition: TaskDefinition, *, database: str | None, schema: str | None, timezone: str,
) -> LoweredTask:
    """The scheduler's task for a ``CREATE TASK`` the gateway analysed."""
    unknown = sorted(set(definition.properties) - _CREATE_PROPERTIES)
    if unknown:
        raise TaskDDLError(
            f"{', '.join(unknown)} is not available for a task the app scheduler runs "
            "(a Python task or a task after one)"
        )
    name, task_database, task_schema = task_scope(definition.name, database, schema)
    properties = definition.properties
    after = tuple(_parent(a, task_database, task_schema) for a in definition.after)
    if len(set(after)) != len(after):
        raise TaskDDLError("AFTER lists the same parent more than once")
    finalize = properties.get("FINALIZER_OF")
    finalize = None if finalize is None else _parent(str(finalize), task_database, task_schema)
    when_tree = _when_tree(definition.when, database, schema)
    schedule_kind, schedule_expr, zone = _schedule(properties.get("SCHEDULE"))
    if when_tree is not None and schedule_kind == "manual" and not after and finalize is None:
        schedule_kind = "stream"
    language = definition.language
    runtime_version = properties.get("RUNTIME_VERSION")
    packages = tuple(str(p) for p in properties.get("PACKAGES") or ())
    if language != "python" and (runtime_version is not None or packages):
        raise TaskDDLError("RUNTIME_VERSION and PACKAGES need LANGUAGE = PYTHON")
    statements: tuple[str, ...] = ()
    if language == "python":
        body, handler = _python_body(definition.body[0]), "python"
        runtime_version = str(runtime_version or DEFAULT_PYTHON_RUNTIME)
    elif len(definition.body) == 1:
        body, handler = _script(definition.body)[0], "sql"
    else:
        statements = _script(definition.body)
        body, handler = ";\n".join(statements) + ";", "sql_script"
    _validate_own_edges(name, after, finalize)
    return LoweredTask(
        name=name,
        body=body,
        database_name=task_database,
        schema_name=task_schema,
        schedule_kind=schedule_kind,
        schedule_expr=schedule_expr,
        when_expr=None,
        overlap_policy=_overlap(properties.get("OVERLAP")),  # type: ignore[arg-type]
        timezone=zone or timezone,
        after=after,
        finalize=finalize,
        handler=handler,
        statements=statements,
        runtime_version=runtime_version if language == "python" else None,
        packages=packages,
        when_tree=when_tree,
    )


def _not_found(name: str) -> TaskLoweringError:
    return TaskLoweringError(f"Task {name} does not exist or is not owned by your role")


def _gateway_stream_binder(user: dict[str, Any]) -> Any:
    """Binds a ``WHEN``'s gateway streams in the creator's own gateway session:
    each stream exists and the creator's role may read it (W5 R7)."""

    async def bind(task: LoweredTask) -> str | None:
        if task.when_tree is None:
            return None
        from app.core.metadata_scope import actor_for
        from app.modules.streams.schemas import StreamError
        from app.modules.task_orchestration import gateway_streams
        from app.modules.task_orchestration.stream_when import dump
        from app.sql_frontend.engine import current_engine

        identity = actor_for(user)
        bound: dict[str, str] = {}
        async with current_engine().connect_as_caller(
            identity.principal, "", identity=identity,
        ) as session:
            for text in task.stream_names:
                try:
                    bound[text] = await gateway_streams.bind(
                        session, identity.active_role, text
                    )
                except StreamError as exc:
                    raise TaskLoweringError(f"WHEN reads stream {text}: {exc}") from None
        return dump(task.when_tree, bound)

    return bind


async def _create(
    definition: TaskDefinition, *, user: dict[str, Any], role: str | None,
    database: str | None, schema: str | None,
) -> str:
    from app.modules.task_orchestration.lowering import persist_lowered_task
    from app.modules.task_orchestration.repository import task_orchestration_repository

    if not role:
        raise TaskLoweringError("CREATE TASK requires an explicit execution role")
    if definition.or_replace:
        raise TaskLoweringError("CREATE OR REPLACE TASK: drop the task first with DROP TASK")
    timezone = await task_orchestration_repository.get_engine_timezone()
    if not timezone:
        raise TaskLoweringError(
            "LakeSpace cannot determine the server time zone, so the task was not saved"
        )
    task = lower_definition(definition, database=database, schema=schema, timezone=timezone)
    if not task.database_name:
        raise TaskLoweringError(
            "CREATE TASK needs a database: select one, or name the task database.schema.task"
        )
    if definition.if_not_exists and await task_orchestration_repository.find_task(
        task.name, task.database_name, task.schema_name
    ) is not None:
        return f"Task {task.qualified_name} already exists"
    await persist_lowered_task(
        task, created_by=user["username"], owner_role=role, route_stream_body=False,
        bind_streams=_gateway_stream_binder(user),
    )
    return (
        f"Task {task.qualified_name} saved. It has not run yet: run it with EXECUTE TASK, "
        "or resume it with ALTER TASK ... RESUME"
    )


async def _alter(
    alteration: TaskAlteration, *, user: dict[str, Any],
    database: str | None, schema: str | None,
) -> str:
    from app.modules.task_orchestration.access import owns_task
    from app.modules.task_orchestration.lowering import set_task_lifecycle
    from app.modules.task_orchestration.repository import task_orchestration_repository

    name, task_database, task_schema = task_scope(alteration.name, database, schema)
    qualified = f"{task_database}.{task_schema}.{name}"
    # A task the role cannot see is missing, and IF EXISTS makes that a no-op.
    missing = (
        f"Task {qualified} does not exist; nothing changed"
        if alteration.if_exists else None
    )
    if alteration.action in {"resume", "suspend"}:
        if alteration.resume_after is not None:
            raise TaskLoweringError(
                "RESUME AFTER applies to tasks the engine schedules, not to this task"
            )
        changed = await set_task_lifecycle(
            name, task_database, task_schema, alteration.action, user,
        )
        if changed is None:
            if missing:
                return missing
            raise _not_found(qualified)
        return f"Task {qualified} is {changed['lifecycle_state'].lower()}"
    if alteration.action != "set":
        raise TaskLoweringError(
            "A task the app scheduler runs takes ALTER TASK ... RESUME, SUSPEND, "
            "or SET SCHEDULE and OVERLAP; drop and create it for anything else"
        )
    unknown = sorted(set(alteration.properties) - _SET_PROPERTIES)
    if unknown:
        raise TaskLoweringError(
            f"ALTER TASK ... SET {', '.join(unknown)} is not available for this task; "
            "it takes SCHEDULE and OVERLAP"
        )
    task = await task_orchestration_repository.find_task(name, task_database, task_schema)
    if task is None or not owns_task(task, user):
        if missing:
            return missing
        raise _not_found(qualified)
    changes: dict[str, Any] = {}
    if "OVERLAP" in alteration.properties:
        changes["overlap_policy"] = _overlap(alteration.properties["OVERLAP"])
    if "SCHEDULE" in alteration.properties:
        parents = [
            edge for edge in await task_orchestration_repository.list_all_edges()
            if str(edge["child_task"]) == name
            and str(edge.get("graph_id") or "").startswith(f"{task_database}.{task_schema}.")
        ]
        if parents:
            raise TaskLoweringError(
                f"Task {qualified} runs after another task; schedule the graph's root instead"
            )
        kind, expression, zone = _schedule(alteration.properties["SCHEDULE"])
        changes.update(schedule_kind=kind, schedule_expr=expression)
        if zone:
            changes["timezone"] = zone
    await task_orchestration_repository.update_task(str(task["id"]), changes)
    return f"Task {qualified} changed"


async def _drop(
    target: tuple[str, ...], *, user: dict[str, Any],
    database: str | None, schema: str | None,
) -> str:
    from app.modules.task_orchestration.lowering import drop_lakespace_task

    name, task_database, task_schema = task_scope(target, database, schema)
    qualified = f"{task_database}.{task_schema}.{name}"
    if await drop_lakespace_task(name, task_database, task_schema, user) is None:
        raise _not_found(qualified)
    return f"Task {qualified} dropped; its run history is kept"


async def _execute(
    target: tuple[str, ...], *, user: dict[str, Any], session_id: str | None,
    database: str | None, schema: str | None,
) -> str:
    from fastapi import HTTPException

    from app.core.redis import session_store
    from app.modules.task_orchestration.router import enqueue_manual_run, resolve_execute_target

    name, task_database, task_schema = task_scope(target, database, schema)
    if not task_database:
        raise TaskLoweringError(
            "EXECUTE TASK needs a database: select one, or name database.schema.task"
        )
    session = await session_store.get(session_id) if session_id else None
    if not session or session.get("username") != user["username"]:
        raise TaskLoweringError(
            "EXECUTE TASK runs under your LakeSpace sign-in; run it from a Workspace "
            "or the Tasks page"
        )
    try:
        graph_id = await resolve_execute_target(name, task_database, task_schema, user)
        run = await enqueue_manual_run(graph_id, user)
    except HTTPException as exc:
        raise TaskLoweringError(str(exc.detail)) from None
    return f"Task {graph_id} run {run['id']} queued. Follow its progress in Tasks"


async def apply_task_statement(
    item: Any,
    *,
    user: dict[str, Any],
    session_id: str | None,
    database: str | None,
    schema: str | None,
) -> str:
    """Apply an app-owned task statement the gateway analysed; returns a summary.

    Raises :class:`TaskDDLError` or :class:`TaskLoweringError` with a message
    for the caller.
    """
    if item.task is not None:
        return await _create(
            item.task, user=user, role=user.get("active_role"),
            database=database, schema=schema,
        )
    if item.task_alter is not None:
        return await _alter(item.task_alter, user=user, database=database, schema=schema)
    target = item.target.name if item.target is not None else ()
    if item.kind == "drop task":
        return await _drop(target, user=user, database=database, schema=schema)
    if item.kind == "execute task":
        return await _execute(
            target, user=user, session_id=session_id, database=database, schema=schema,
        )
    raise TaskLoweringError("not a task statement")


__all__ = ["apply_task_statement", "lower_definition", "task_scope"]
