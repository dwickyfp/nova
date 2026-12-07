"""Role-scoped task metadata and manual run API.

A caller can read a graph when every node belongs to their active role.
Active task administrators can inspect every graph, but running still requires
activating its common owner role. Role membership is checked on each request.
Legacy definitions without a role remain private to their creator and cannot
run until an administrator assigns ownership.

Manual runs persist the caller, role, and exact session reference before queue
publication. The worker authenticates from that session; scheduled runs use a
separate role-bound service identity. Creators are retained as audit metadata.
Unknown and unauthorized graphs both return 404. SQL and errors are redacted.
"""

from __future__ import annotations

import json
import logging
from datetime import UTC, datetime
from typing import Any, get_args
from uuid import UUID

import redis.asyncio as aioredis
from fastapi import APIRouter, Depends, HTTPException, Query

from app.common.audit import write_audit_log
from app.common.sql_guard import redact_sql_credentials
from app.core.config import settings
from app.core.deps import get_current_user

from . import gateway_graphs, schemas
from .access import graph_role, is_task_admin, owns_task, verify_active_role
from .dag import finalizer_targets
from .repository import TaskOrchestrationRepository, graph_ids_from
from .repository import task_orchestration_repository as _repository
from .scheduler import should_enqueue
from .transport import RedisGraphRunTransport

router = APIRouter()
logger = logging.getLogger(__name__)

#: Roles that may read every graph. Mirrors `modules/users/router.py:ADMIN_ROLES`
#: — `ACCOUNTADMIN` is the LakeSpace super user; the rest are the StarRocks security
#: roles. Kept as a local constant rather than importing the users module, so a
#: change there is a deliberate decision here too.
ADMIN_ROLES = ("ACCOUNTADMIN", "user_admin", "security_admin")

# Module-level dependency so route signatures avoid a `Depends()` call in an
# argument default (ruff B008).
current_user = Depends(get_current_user)


def _is_admin(user: dict[str, Any]) -> bool:
    return is_task_admin(user)


def _qualified_name(task: dict[str, Any]) -> str:
    """``database.schema.name`` for a task row, or its bare name if unscoped."""
    parts = [
        str(part)
        for part in (task.get("database_name"), task.get("schema_name"), task.get("name"))
        if part
    ]
    return ".".join(parts)


def _scope_of_graph(graph_id: str) -> tuple[str, ...]:
    """The ``(database, schema)`` scope encoded in a qualified graph id."""
    parts = graph_id.split(".")
    return tuple(parts[:2]) if len(parts) == 3 and all(parts) else ()


def _owned_by_caller(task: dict[str, Any], user: dict[str, Any]) -> bool:
    """Whether ``user`` owns ``task`` — the per-node predicate, not a graph rule.

    A graph is visible only when this is true for **every** node in it
    (``all(...)`` in :meth:`_GraphAccess.visible_graph_ids`); one unowned node
    makes the whole graph fail closed. See the module docstring for why.

    ``owner_role`` is compared with the active role. Legacy tasks without a
    role remain private to the creator; active administrators can inspect them.
    """
    if _is_admin(user):
        return True
    return owns_task(task, user)


class _GraphAccess:
    """Per-request view of which graphs the caller may read.

    Built once per request from the repository rather than per endpoint, so the
    list and the detail endpoints cannot disagree about ownership.
    """

    def __init__(self, repository: TaskOrchestrationRepository, user: dict[str, Any]):
        self._repository = repository
        self._user = user
        self._graph_ids: list[str] | None = None
        # Keyed by (database, schema, name): a task name alone is ambiguous
        # because two schemas may each hold a task of the same name.
        self._tasks_by_qualified: dict[str, dict[str, Any]] = {}
        self._tasks_by_id: dict[str, dict[str, Any]] = {}
        # Bare-name fallback; see `_task_by_name` for when it is the only match.
        self._tasks_by_name_only: dict[str, dict[str, Any]] = {}
        self._edges_by_graph: dict[str, list[dict[str, Any]]] = {}
        self._visible: list[str] | None = None

    async def _load(self) -> None:
        """Read the whole read model once per request.

        All edges and all tasks in a bounded number of queries, not one query per
        graph. The orchestration tables are small (config-plane, not fact-plane),
        so one sweep is the right shape and it keeps the list and detail
        endpoints consistent.
        """
        if self._graph_ids is not None:
            return
        await verify_active_role(self._user)
        edges = await self._repository.list_all_edges()
        tasks = await self._repository.list_tasks()
        graph_ids = graph_ids_from(edges, tasks)
        for task in tasks:
            self._tasks_by_qualified[_qualified_name(task)] = task
            self._tasks_by_id[str(task["id"])] = task
            # Last write wins on a duplicate bare name; the scoped lookup is
            # consulted first, so this fallback only ever serves a row the
            # qualified map could not resolve.
            self._tasks_by_name_only[str(task["name"])] = task
        # Edges arrive ordered by graph and id, so grouping keeps each graph's order.
        for edge in edges:
            self._edges_by_graph.setdefault(str(edge["graph_id"]), []).append(edge)
        self._graph_ids = graph_ids

    def _tasks_for(self, graph_id: str) -> list[dict[str, Any]]:
        edges = self._edges_by_graph.get(graph_id, [])
        if edges:
            scope = _scope_of_graph(graph_id)
            names = {
                str(endpoint)
                for edge in edges
                for endpoint in (edge["parent_task"], edge["child_task"])
            }
            found: list[dict[str, Any]] = []
            for name in sorted(names):
                task = self._task_by_name(name, scope)
                if task is not None:
                    found.append(task)
            return found
        # Standalone graph: its id is the task's qualified name (or, for a
        # legacy row, the task id).
        task = (
            self._tasks_by_qualified.get(graph_id)
            or self._tasks_by_id.get(graph_id)
            or self._task_by_name(graph_id.rpartition(".")[2], _scope_of_graph(graph_id))
        )
        return [task] if task else []

    def _task_by_name(self, name: str, scope: tuple[str, ...]) -> dict[str, Any] | None:
        """Resolve an edge endpoint to its task row.

        An edge stores a **bare** task name, but the task row is scoped. The
        qualified lookup is the precise one; the bare-name fallback covers a row
        whose scope is incomplete (``schema_name`` NULL) while the edge's graph
        id still carries both parts — a state the data holds today (legacy and
        test rows), where the strict lookup would silently render zero nodes.
        """
        if scope:
            scoped = self._tasks_by_qualified.get(".".join((*scope, name)))
            if scoped is not None:
                return scoped
        return self._tasks_by_name_only.get(name)

    async def visible_graph_ids(self) -> list[str]:
        await self._load()
        if self._visible is not None:
            return self._visible
        assert self._graph_ids is not None
        visible: list[str] = []
        for graph_id in self._graph_ids:
            tasks = self._tasks_for(graph_id)
            # A graph with no resolvable task is not a graph the UI can render:
            # it is an orphan (its task rows were dropped while edges remained),
            # and showing it as an empty flow is worse than hiding it. This holds
            # for admins too — "admin sees everything" means every graph that
            # exists, not every dangling edge.
            if not tasks:
                continue
            # A pipe's schedule is shown with its pipe, not as a task graph.
            if any(task.get("handler") == "pipe.load" for task in tasks):
                continue
            if all(_owned_by_caller(task, self._user) for task in tasks):
                visible.append(graph_id)
        self._visible = visible
        return visible

    def edges_for(self, graph_id: str) -> list[dict[str, Any]]:
        """Edges for a graph, from the per-request read model."""
        return self._edges_by_graph.get(graph_id, [])

    async def qualified_task_names(self) -> list[str]:
        """``database.schema.name`` of every app task, visible to the caller or not."""
        await self._load()
        return list(self._tasks_by_qualified)

    async def require(self, graph_id: str) -> list[dict[str, Any]]:
        """The graph's tasks, or 404 when absent **or** not the caller's.

        A single 404 for both cases is deliberate: distinguishing them would tell
        an unauthorized caller that a graph id exists.
        """
        if graph_id not in await self.visible_graph_ids():
            raise HTTPException(status_code=404, detail=f"Graph '{graph_id}' not found")
        return self._tasks_for(graph_id)


@router.get("/ownership-transfers")
async def list_ownership_transfers(user: dict = current_user):
    from . import transfers

    await verify_active_role(user)
    return await transfers.list_pending(user)


@router.post("/graphs/{graph_id}/ownership-transfers", status_code=201)
async def start_ownership_transfer(
    graph_id: str, body: schemas.StartOwnershipTransfer, user: dict = current_user
):
    from . import transfers

    return await transfers.initiate(graph_id, body.target_role, user)


@router.get("/ownership-transfers/{transfer_id}")
async def review_ownership_transfer(transfer_id: UUID, user: dict = current_user):
    from . import transfers

    return await transfers.review(transfer_id, user)


@router.post("/ownership-transfers/{transfer_id}/accept")
async def accept_ownership_transfer(transfer_id: UUID, user: dict = current_user):
    from . import transfers

    return await transfers.decide(transfer_id, True, user)


@router.post("/ownership-transfers/{transfer_id}/cancel")
async def cancel_ownership_transfer(transfer_id: UUID, user: dict = current_user):
    from . import transfers

    return await transfers.decide(transfer_id, False, user)


@router.get("/schedule-preview")
def schedule_preview(cron: str, timezone: str, user: dict = current_user) -> list[datetime]:
    """Preview the next three instants using the scheduler's DST policy."""
    from .schedule import ScheduleError, next_fire

    if len(cron) > 128 or len(timezone) > 64:
        raise HTTPException(422, "Schedule or time zone is too long.")
    dates = []
    after = datetime.now(UTC)
    try:
        for _ in range(3):
            instant = next_fire("cron", cron, timezone, after)
            if instant is None:
                break
            dates.append(instant)
            after = instant
    except ScheduleError as exc:
        raise HTTPException(422, str(exc)) from None
    return dates


@router.post("/definitions", status_code=201)
async def create_task_definition(req: schemas.CreateTaskDefinition, user: dict = current_user):
    from app.common.sql_guard import split_sql_statements
    from app.modules.query.router import QueryRequest, execute_query
    from app.modules.task_orchestration.access import verify_active_role
    from app.modules.task_orchestration.ddl import is_create_task

    if req.role != user.get("active_role") or req.security_context_version != user.get(
        "security_context_version"
    ):
        raise HTTPException(409, "Your active role changed. Review the task before creating it.")
    statements = split_sql_statements(req.sql)
    if len(statements) != 1 or not is_create_task(statements[0]):
        raise HTTPException(422, "Create one task at a time.")
    await verify_active_role(user)
    return await execute_query(QueryRequest(sql=statements[0]), user)


@router.get("/tasks", response_model=schemas.TaskListResponse)
async def list_tasks(
    database: str | None = None,
    schema: str | None = None,
    user: dict = current_user,
) -> schemas.TaskListResponse:
    """List LakeSpace tasks, optionally scoped to one ``database.schema``.

    Tasks are owned by a ``database.schema`` like a stage. Without the query
    parameters the caller sees every task they own; with both, only that
    schema's tasks. Ownership is the same rule the graph endpoints use: a caller
    sees a task they created, and an admin sees everything. The task **body** is
    never returned — it can name a stage whose credentials LakeSpace injects at
    execution time.
    """
    access = _GraphAccess(_repository, user)
    visible = set(await access.visible_graph_ids())
    tallies = await _repository.count_graph_runs_by_graph()
    tasks: list[schemas.TaskSummary] = []
    for task in await _repository.list_tasks():
        if database is not None and str(task.get("database_name") or "") != database:
            continue
        if schema is not None and str(task.get("schema_name") or "") != schema:
            continue
        graph_id = _task_graph_id(task)
        # A task is visible when its graph is visible (same ownership rule the
        # graph endpoints enforce), so the list cannot leak a task the graph
        # view would hide.
        if graph_id not in visible and not _owned_by_caller(task, user):
            continue
        tasks.append(
            schemas.TaskSummary(
                id=str(task["id"]),
                name=str(task["name"]),
                database_name=task.get("database_name"),
                schema_name=task.get("schema_name"),
                schedule_kind=_narrow(
                    task.get("schedule_kind"), get_args(schemas.ScheduleKind), "manual"
                ),
                schedule_expr=task.get("schedule_expr"),
                timezone=task.get("timezone"),
                overlap_policy=_narrow(task.get("overlap_policy"), _OVERLAP_POLICIES, "skip"),
                created_by=task.get("created_by"),
                graph_id=graph_id,
                created_at=task.get("created_at"),
                run_counts=_run_counts(tallies.get(graph_id)),
            )
        )
    tasks.sort(key=lambda task: (task.database_name or "", task.schema_name or "", task.name))
    return schemas.TaskListResponse(tasks=tasks, count=len(tasks))


def _task_graph_id(task: dict[str, Any]) -> str:
    """The graph id a task belongs to: its qualified name (or bare name)."""
    parts = [
        str(part)
        for part in (task.get("database_name"), task.get("schema_name"), task.get("name"))
        if part
    ]
    return ".".join(parts)


async def failed_graph_runs(user: dict[str, Any], start: datetime, end: datetime) -> int:
    """Failed runs in ``[start, end)`` of the graphs ``user`` may see (Home figure).

    Visibility is the graph rule of every endpoint here, so the count never
    includes a graph the caller could not open.
    """
    access = _GraphAccess(_repository, user)
    failed = 0
    page = 100
    for graph_id in await access.visible_graph_ids():
        offset = 0
        while True:
            runs = await _repository.list_graph_runs_page(graph_id, limit=page, offset=offset)
            older = False
            for run in runs:
                started = _as_instant(run.get("started_at"))
                if started is None:
                    continue
                if started < start:
                    older = True
                    break
                if started < end and str(run.get("state") or "").lower() == "failed":
                    failed += 1
            if older or len(runs) < page:
                break
            offset += page
    return failed


def _as_instant(value: Any) -> datetime | None:
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=UTC)
    if isinstance(value, str) and value:
        try:
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return None
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)
    return None


@router.get("/graphs", response_model=schemas.GraphListResponse)
async def list_graphs(user: dict = current_user) -> schemas.GraphListResponse:
    """List the graphs the caller may see, with each graph's last run and tallies."""
    access = _GraphAccess(_repository, user)
    tallies = await _repository.count_graph_runs_by_graph()
    latest_runs = await _repository.latest_graph_runs()
    now = datetime.now(UTC)
    summaries: list[schemas.GraphSummary] = []
    for graph_id in await access.visible_graph_ids():
        graph_tasks = await access.require(graph_id)
        root = _root_task(access.edges_for(graph_id), graph_tasks)
        last_run = latest_runs.get(graph_id)
        scope_task = root or (graph_tasks[0] if graph_tasks else None)
        summaries.append(
            schemas.GraphSummary(
                graph_id=graph_id,
                root_task=root["name"] if root else None,
                owner_role=graph_role(graph_tasks),
                can_run=bool(graph_role(graph_tasks))
                and graph_role(graph_tasks) == user.get("active_role"),
                database_name=(scope_task or {}).get("database_name"),
                schema_name=(scope_task or {}).get("schema_name"),
                node_count=len(graph_tasks),
                schedule_kind=(root or {}).get("schedule_kind"),
                schedule_expr=(root or {}).get("schedule_expr"),
                timezone=(root or {}).get("timezone"),
                overlap_policy=(root or {}).get("overlap_policy") or "skip",
                last_run=_run_summary(last_run),
                run_counts=_run_counts(tallies.get(graph_id)),
                # The anchor node's creation time represents the graph's; a
                # graph has no row of its own.
                created_at=(root or scope_task or {}).get("created_at"),
                lifecycle_state=_narrow(
                    (root or {}).get("lifecycle_state"), ("STARTED", "SUSPENDED"), "STARTED"
                ),
                next_run_at=_next_run(root, last_run, now),
            )
        )
    view = await _gateway_view(access, user)
    if view is not None:
        listed = {summary.graph_id.lower() for summary in summaries}
        for graph_id, graph in sorted(view.graphs.items()):
            if graph_id.lower() not in listed:
                summaries.append(_gateway_summary(view, graph, user, now))
    return schemas.GraphListResponse(graphs=summaries, count=len(summaries))


def _drop_order(
    graph_tasks: list[dict[str, Any]], edges: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """Tasks ordered children first, since DROP TASK refuses a parent with dependents."""
    remaining = {str(task["name"]): task for task in graph_tasks}
    links = [(str(edge["parent_task"]), str(edge["child_task"])) for edge in edges]
    order: list[dict[str, Any]] = []
    while remaining:
        parents = {parent for parent, child in links if child in remaining and parent in remaining}
        leaves = sorted(name for name in remaining if name not in parents)
        if not leaves:  # A cycle cannot be stored; drop the rest by name.
            leaves = sorted(remaining)
        for name in leaves:
            order.append(remaining.pop(name))
    return order


def _quoted_task(task: dict[str, Any]) -> str:
    parts = [task.get("database_name"), task.get("schema_name"), task.get("name")]
    return ".".join("`" + str(part).replace("`", "``") + "`" for part in parts if part)


def _statement_failure(results: Any) -> str | None:
    """The refusal of a governed statement, or ``None`` when it ran.

    A statement that still needs confirmation did not run, so it counts as a
    refusal rather than a drop.
    """
    if not results:
        return "No result was returned"
    for result in results:
        if isinstance(result, dict):
            read = result.get
        else:
            read = lambda key, r=result: getattr(r, key, None)  # noqa: E731
        if read("error"):
            return str(read("error"))
        if read("needs_confirmation"):
            return "The statement was not confirmed"
    return None


@router.post("/graphs/{graph_id}/drop", response_model=schemas.GraphDropResponse)
async def drop_graph(graph_id: str, user: dict = current_user) -> schemas.GraphDropResponse:
    """Drop every task of a graph, children first, as the caller's active role.

    Each ``DROP TASK`` goes through the governed SQL path, so the engine and the
    task ownership rule decide; this endpoint adds only the order. It stops at
    the first refusal and reports the tasks it already dropped.
    """
    from app.modules.query.router import QueryRequest, execute_query

    access = _GraphAccess(_repository, user)
    graph_tasks = await _app_graph(access, graph_id)
    if graph_tasks is None:
        _, graph = await _gateway_graph(access, user, graph_id, with_runs=False)
        gone: list[str] = []
        for node in _gateway_drop_order(graph):
            try:
                await _gateway_statement(
                    f"DROP TASK {gateway_graphs.quoted(node.qualified)}", user, destructive=True
                )
            except HTTPException as exc:
                detail = f"Could not drop {node.name}: {exc.detail}"
                if gone:
                    detail += f" Already dropped: {', '.join(gone)}."
                raise HTTPException(409, detail) from None
            gone.append(node.name)
        return schemas.GraphDropResponse(graph_id=graph.graph_id, dropped=gone)
    await verify_active_role(user)
    dropped: list[str] = []
    for task in _drop_order(graph_tasks, access.edges_for(graph_id)):
        # The person confirmed Delete task in the UI, which is the confirmation
        # the query path asks for before a destructive statement.
        results = await execute_query(
            QueryRequest(sql=f"DROP TASK {_quoted_task(task)}", confirm_destructive=True), user,
        )
        failure = _statement_failure(results)
        if failure:
            detail = f"Could not drop {task['name']}: {failure}"
            if dropped:
                detail += f" Already dropped: {', '.join(dropped)}."
            raise HTTPException(409, detail)
        dropped.append(str(task["name"]))
    return schemas.GraphDropResponse(graph_id=graph_id, dropped=dropped)


@router.get("/graphs/{graph_id}", response_model=schemas.GraphDetailResponse)
async def get_graph(graph_id: str, user: dict = current_user) -> schemas.GraphDetailResponse:
    """A graph's definition: every node (including finalizers) and every edge."""
    access = _GraphAccess(_repository, user)
    graph_tasks = await _app_graph(access, graph_id)
    if graph_tasks is None:
        _, graph = await _gateway_graph(access, user, graph_id, with_runs=False)
        return _gateway_detail(graph)
    edges = access.edges_for(graph_id)
    finalizers = finalizer_targets(edges)
    last_states = await _last_node_states(graph_id)

    nodes = [
        schemas.GraphNode(
            name=str(task["name"]),
            task_id=str(task["id"]),
            database_name=task.get("database_name"),
            schema_name=task.get("schema_name"),
            schedule_kind=_narrow(
                task.get("schedule_kind"), get_args(schemas.ScheduleKind), "manual"
            ),
            schedule_expr=task.get("schedule_expr"),
            timezone=task.get("timezone"),
            overlap_policy=_narrow(task.get("overlap_policy"), _OVERLAP_POLICIES, "skip"),
            when_expr=task.get("when_expr"),
            created_by=task.get("created_by"),
            is_finalizer=str(task["name"]) in finalizers,
            **_body_shape(task),
            last_state=(
                _narrow(last_states.get(str(task["id"])), _TASK_RUN_STATES, "pending")
                if last_states.get(str(task["id"])) is not None
                else None
            ),
        )
        for task in graph_tasks
    ]
    # Deterministic ordering so the UI and tests see a stable list.
    nodes.sort(key=lambda node: node.name)
    return schemas.GraphDetailResponse(
        graph_id=graph_id,
        nodes=nodes,
        edges=[
            schemas.GraphEdge(
                parent_task=str(edge["parent_task"]),
                child_task=str(edge["child_task"]),
                edge_kind=_narrow(edge.get("edge_kind"), _EDGE_KINDS, "after"),
            )
            for edge in edges
        ],
        node_count=len(nodes),
    )


@router.get("/graphs/{graph_id}/nodes/{task_id}/sql", response_model=schemas.TaskSQLResponse)
async def get_task_sql(
    graph_id: str, task_id: str, user: dict = current_user
) -> schemas.TaskSQLResponse:
    access = _GraphAccess(_repository, user)
    tasks = await _app_graph(access, graph_id)
    if tasks is None:
        _, graph = await _gateway_graph(access, user, graph_id, with_runs=False)
        node = next((t for t in graph.tasks if t.qualified.lower() == task_id.lower()), None)
        if node is None:
            raise HTTPException(status_code=404, detail="Task not found")
        return schemas.TaskSQLResponse(
            task_id=node.qualified, name=node.name,
            sql=redact_sql_credentials(node.definition) if node.definition else None,
        )
    task = next((task for task in tasks if str(task["id"]) == task_id), None)
    if task is None:
        raise HTTPException(status_code=404, detail="Task not found")
    body = task.get("definition")
    shape = _body_shape(task)
    return schemas.TaskSQLResponse(
        task_id=task_id,
        name=str(task["name"]),
        sql=redact_sql_credentials(str(body)) if body else None,
        language=shape["language"],
        packages=shape["packages"],
        runtime_version=shape["runtime_version"],
    )


def _body_shape(task: dict[str, Any]) -> dict[str, Any]:
    """Language, statement count and packages of a node, from its handler config."""
    handler = task.get("handler") or "sql"
    raw = task.get("handler_config")
    try:
        config = json.loads(raw) if isinstance(raw, str) else (raw or {})
    except ValueError:
        config = {}
    if not isinstance(config, dict):
        config = {}
    if handler == "python":
        return {
            "language": "python",
            "statement_count": 1,
            "packages": [str(item) for item in config.get("packages") or []],
            "runtime_version": config.get("runtime_version"),
        }
    count = len(config.get("statements") or []) if handler == "sql_script" else 1
    return {"language": "sql", "statement_count": max(count, 1), "packages": [],
            "runtime_version": None}


async def _publish_manual_run(run: dict[str, Any], task_ids: list[str]) -> None:
    async with aioredis.from_url(settings.REDIS_URL, decode_responses=True) as client:
        await RedisGraphRunTransport(client).publish_graph_run(run, task_ids)


@router.post("/graphs/{graph_id}/lifecycle", response_model=schemas.GraphSummary)
async def set_graph_lifecycle(
    graph_id: str, body: schemas.LifecycleRequest, user: dict = current_user
) -> schemas.GraphSummary:
    """Resume or suspend a graph (its root), as ``ALTER TASK root RESUME | SUSPEND``."""
    from app.modules.task_orchestration.lowering import TaskLoweringError, set_task_lifecycle

    access = _GraphAccess(_repository, user)
    app_tasks = await _app_graph(access, graph_id)
    if app_tasks is None:
        view, graph = await _gateway_graph(access, user, graph_id)
        action = "RESUME" if body.state == "STARTED" else "SUSPEND"
        await _gateway_statement(
            f"ALTER TASK {gateway_graphs.quoted(graph.graph_id)} {action}", user
        )
        summary = _gateway_summary(view, graph, user, datetime.now(UTC))
        return summary.model_copy(update={"lifecycle_state": body.state})
    tasks = app_tasks
    root = _root_task(access.edges_for(graph_id), tasks)
    if root is None:
        raise HTTPException(status_code=409, detail="Task graph has no root")
    try:
        changed = await set_task_lifecycle(
            str(root["name"]), root.get("database_name"), root.get("schema_name") or "default",
            "resume" if body.state == "STARTED" else "suspend", user,
        )
    except TaskLoweringError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from None
    await write_audit_log(
        event_type="task", user_name=user["username"],
        action="RESUME_TASK" if body.state == "STARTED" else "SUSPEND_TASK",
        object_type="TASK_GRAPH", object_name=graph_id, status="SUCCESS",
        session_id=user.get("session_id"), active_role=user.get("active_role"),
    )
    return schemas.GraphSummary(
        graph_id=graph_id, root_task=str(root["name"]), owner_role=graph_role(tasks),
        database_name=root.get("database_name"), schema_name=root.get("schema_name"),
        node_count=len(tasks), lifecycle_state=(changed or {}).get("lifecycle_state", body.state),
    )


@router.get("/graphs/{graph_id}/triggers")
async def get_graph_triggers(graph_id: str, user: dict = current_user) -> dict[str, Any]:
    """Stream dependencies of a graph's root and its recent stream-triggered runs."""
    from app.modules.task_orchestration.views import trigger_facts

    access = _GraphAccess(_repository, user)
    tasks = await access.require(graph_id)
    root = _root_task(access.edges_for(graph_id), tasks)
    if root is None:
        raise HTTPException(status_code=409, detail="Task graph has no root")
    return await trigger_facts(root, graph_id)


@router.post("/graphs/{graph_id}/runs", response_model=schemas.GraphRunResponse, status_code=202)
async def run_graph(graph_id: str, user: dict = current_user) -> schemas.GraphRunResponse:
    access = _GraphAccess(_repository, user)
    if await _app_graph(access, graph_id) is None:
        _, graph = await _gateway_graph(access, user, graph_id, with_runs=False)
        # The gateway starts the run at the graph's root, as the caller.
        results = await _gateway_statement(
            f"EXECUTE TASK {gateway_graphs.quoted(graph.graph_id)}", user
        )
        return schemas.GraphRunResponse(
            id=_result_value(results, "run_id") or "",
            graph_id=graph.graph_id,
            trigger_type="manual",
            state="pending",
            overlap_policy=_narrow(graph.root.overlap, _OVERLAP_POLICIES, "skip"),
            execution_user=user.get("username"),
            execution_role=user.get("active_role"),
        )
    return _run_response(await enqueue_manual_run(graph_id, user))


async def resolve_execute_target(
    name: str, database: str | None, schema: str, user: dict[str, Any]
) -> str:
    """The graph ``EXECUTE TASK`` runs: the named task must be a root or standalone.

    As in Snowflake, a run starts at the top of its graph; naming a task that
    runs after another is refused with the root to execute instead. A graph is
    the unit of a run, so executing one root of a graph with several roots runs
    the whole graph. An unknown task and one the caller does not own answer the
    same way.
    """
    access = _GraphAccess(_repository, user)
    qualified = ".".join(part for part in (database, schema, name) if part)
    for graph_id in await access.visible_graph_ids():
        members = access._tasks_for(graph_id)
        if not any(
            str(task["name"]) == name
            and task.get("database_name") == database
            and (task.get("schema_name") or "default") == schema
            for task in members
        ):
            continue
        parents = [
            str(edge["parent_task"])
            for edge in access.edges_for(graph_id)
            if str(edge["child_task"]) == name
        ]
        if parents:
            root = _root_task(access.edges_for(graph_id), members)
            hint = (
                f" EXECUTE TASK {_qualified_name(root)} runs its graph." if root else ""
            )
            raise HTTPException(
                409,
                f"Task {qualified!r} runs after {', '.join(sorted(parents))}; "
                f"EXECUTE TASK starts a graph at its root.{hint}",
            )
        return graph_id
    raise HTTPException(404, f"Task {qualified!r} does not exist or is not owned by your role")


async def enqueue_manual_run(graph_id: str, user: dict[str, Any]) -> dict[str, Any]:
    """Persist and enqueue a manual run of ``graph_id`` as ``user``.

    Shared by the Run button and ``EXECUTE TASK``. Raises ``HTTPException``
    with a message safe to show.
    """
    access = _GraphAccess(_repository, user)
    tasks = await access.require(graph_id)
    if not user.get("session_id"):
        raise HTTPException(403, "Running a task needs a signed-in LakeSpace session")
    root = _root_task(access.edges_for(graph_id), tasks)
    execution_role = user.get("active_role")
    if not execution_role or execution_role not in user.get(
        "assigned_roles", user.get("roles", [])
    ):
        raise HTTPException(status_code=403, detail="Select an assigned role before running a task")
    if root is None:
        raise HTTPException(status_code=409, detail="Task graph has no root to run")
    owner_role = graph_role(tasks)
    if owner_role is None:
        raise HTTPException(
            409, "Every node must have the same owner role before this task can run"
        )
    if execution_role != owner_role:
        raise HTTPException(403, f"Activate the task owner role {owner_role!r} before running")
    policy = _narrow(root.get("overlap_policy"), _OVERLAP_POLICIES, "skip")
    active = await _repository.list_active_graph_runs(graph_id)
    if not should_enqueue(policy, len(active)):
        raise HTTPException(status_code=409, detail="This task already has an active run")

    audit = {
        "event_type": "task",
        "user_name": user["username"],
        "action": "RUN_TASK",
        "object_type": "TASK_GRAPH",
        "object_name": graph_id,
        "database_name": root.get("database_name"),
        "schema_name": root.get("schema_name"),
        "session_id": user.get("session_id"),
        "active_role": user.get("active_role"),
    }
    await write_audit_log(**audit, status="ATTEMPTED")
    try:
        run = await _repository.create_graph_run(
            {
                "graph_id": graph_id,
                "trigger_type": "manual",
                "state": "pending",
                "overlap_policy": policy,
                "execution_user": user["username"],
                "execution_role": execution_role,
                "execution_session_id": user["session_id"],
            }
        )
    except Exception:
        logger.warning("Could not persist manual task run")
        raise HTTPException(
            status_code=503, detail="Could not queue task run. Retry later."
        ) from None
    try:
        await _publish_manual_run(run, [str(task["id"]) for task in tasks])
    except Exception:
        # The reconciler delivers persisted pending runs if Redis is unavailable.
        logger.warning("Manual task run persisted; awaiting transport recovery")
    try:
        await write_audit_log(**audit, status="SUCCESS", query_id=str(run["id"]))
    except Exception:
        logger.warning("Manual task run audit outcome unavailable; attempt recorded")
    return run


@router.get("/graphs/{graph_id}/runs", response_model=schemas.GraphRunListResponse)
async def list_graph_runs(
    graph_id: str,
    limit: int = Query(10, ge=1, le=200),
    offset: int = Query(0, ge=0),
    user: dict = current_user,
) -> schemas.GraphRunListResponse:
    """One page of a graph's run history, newest first.

    Pagination is in the engine, not the client: a graph with thousands of runs
    must not serialise all of them to render ten. The response carries the
    unpaginated ``count`` so the UI can build its page controls without a second
    call.
    """
    access = _GraphAccess(_repository, user)
    if await _app_graph(access, graph_id) is None:
        view, graph = await _gateway_graph(access, user, graph_id)
        runs = view.runs_of(graph)
        return schemas.GraphRunListResponse(
            runs=[_gateway_run(graph, run) for run in runs[offset : offset + limit]],
            count=len(runs),
        )
    total = await _repository.count_graph_runs(graph_id)
    runs = await _repository.list_graph_runs_page(graph_id, limit=limit, offset=offset)
    return schemas.GraphRunListResponse(runs=[_run_response(run) for run in runs], count=total)


@router.get("/runs/{graph_run_id}", response_model=schemas.GraphRunDetailResponse)
async def get_graph_run(
    graph_run_id: str, user: dict = current_user
) -> schemas.GraphRunDetailResponse:
    """One graph run with its node runs.

    A run is reachable only through a graph the caller may see, so this endpoint
    cannot be used to enumerate someone else's runs by id.
    """
    run = await _repository.get_graph_run(graph_run_id)
    access = _GraphAccess(_repository, user)
    if run is None:
        view = await _gateway_view(access, user)
        found = view.run(graph_run_id) if view else None
        if found is None:
            raise HTTPException(status_code=404, detail=f"Run '{graph_run_id}' not found")
        graph, gateway_run = found
        error = gateway_run["error"]
        return schemas.GraphRunDetailResponse(
            run=_gateway_run(graph, gateway_run),
            node_runs=[schemas.NodeRunResponse(
                id=gateway_run["id"],
                task_id=gateway_run["task"],
                state=gateway_run["node_state"],
                error_message=redact_sql_credentials(error) if error else None,
                started_at=gateway_run["started_at"],
                finished_at=gateway_run["finished_at"],
            )],
        )
    await access.require(str(run["graph_id"]))

    node_runs = await _repository.list_node_runs(graph_run_id)
    return schemas.GraphRunDetailResponse(
        run=_run_response(run),
        node_runs=[_node_run_response(node) for node in node_runs],
    )


# ── Helpers ────────────────────────────────────────────────────────────────────


def _root_task(
    edges: list[dict[str, Any]], graph_tasks: list[dict[str, Any]]
) -> dict[str, Any] | None:
    """The graph's schedule anchor: a node with no incoming edge.

    Matches ``scheduler.plan_tick``, which anchors a run on roots only. Every
    edge kind counts here: a finalizer is still not a root, because the run it
    belongs to is anchored on its dependency graph. When several roots exist the
    first by name is reported, so the list is stable.
    """
    children = {str(edge["child_task"]) for edge in edges}
    roots = [task for task in graph_tasks if str(task["name"]) not in children]
    roots.sort(key=lambda task: str(task["name"]))
    return roots[0] if roots else None


async def _last_node_states(graph_id: str) -> dict[str, str]:
    """Latest state per task id across every run of ``graph_id``."""
    latest: dict[str, tuple[int, str]] = {}
    for run in await _repository.list_task_runs_for_graph(graph_id):
        task_id = run.get("task_id")
        if not task_id:
            continue
        attempt = int(run.get("attempt") or 1)
        state = str(run.get("state") or "")
        if task_id not in latest or attempt >= latest[task_id][0]:
            latest[str(task_id)] = (attempt, state)
    return {task_id: state for task_id, (_, state) in latest.items()}


def _narrow(value: Any, allowed: tuple[str, ...], fallback: str) -> Any:
    """Coerce a database string to one of a `Literal`'s members.

    The columns are constrained when written, but a row could predate a value
    or hold something hand-edited. Returning a known-good member keeps the
    response model valid instead of raising a validation error at serialisation
    time; an unexpected value falls back to the most conservative member rather
    than being reported as something it is not.
    """
    candidate = str(value or "")
    return candidate if candidate in allowed else fallback


_GRAPH_RUN_STATES = get_args(schemas.GraphRunState)
_TRIGGER_TYPES = get_args(schemas.TriggerType)
_OVERLAP_POLICIES = get_args(schemas.OverlapPolicy)
_TASK_RUN_STATES = get_args(schemas.TaskRunState)
_EDGE_KINDS = get_args(schemas.EdgeKind)


def _run_counts(tally: dict[str, int | None] | None) -> schemas.RunCounts:
    """Fold a repository tally (or its absence) into the response model.

    A graph with no runs has no row in the tally map, so ``None`` is a valid
    input and means ``{0, 0, 0}`` rather than an error.
    """
    tally = tally or {}
    average = tally.get("avg_duration_ms")
    return schemas.RunCounts(
        total=int(tally.get("total") or 0),
        success=int(tally.get("success") or 0),
        failed=int(tally.get("failed") or 0),
        avg_duration_ms=None if average is None else int(average),
        **{key: int(tally.get(key) or 0) for key in _RUN_WINDOWS},
    )


_RUN_WINDOWS = (
    "runs_day", "runs_prev_day", "failed_day", "failed_prev_day",
    "success_30d", "finished_30d", "success_prev_30d", "finished_prev_30d",
)


def _next_run(
    root: dict[str, Any] | None, last_run: dict[str, Any] | None, now: datetime,
) -> datetime | None:
    """The next start of a started, scheduled graph; ``None`` when it has none.

    A cron fires at its next match after now. An interval counts from the
    graph's latest run; with no run yet it is due now.
    """
    if not root or (root.get("lifecycle_state") or "STARTED") != "STARTED":
        return None
    kind = str(root.get("schedule_kind") or "")
    expr = root.get("schedule_expr")
    if kind not in {"cron", "interval"} or not expr:
        return None
    from .schedule import ScheduleError, next_fire

    after = now
    if kind == "interval":
        previous = _as_instant((last_run or {}).get("started_at"))
        if previous is None:
            return now
        after = previous
    try:
        fire = next_fire(kind, str(expr), str(root.get("timezone") or "UTC"), after)
    except ScheduleError:
        return None
    return max(fire, now) if fire is not None else None


def _run_summary(run: dict[str, Any] | None) -> schemas.GraphRunSummary | None:
    if run is None:
        return None
    return schemas.GraphRunSummary(
        id=str(run["id"]),
        state=_narrow(run.get("state"), _GRAPH_RUN_STATES, "pending"),
        trigger_type=_narrow(run.get("trigger_type"), _TRIGGER_TYPES, "manual"),
        overlap_policy=_narrow(run.get("overlap_policy"), _OVERLAP_POLICIES, "skip"),
        started_at=run.get("started_at"),
        finished_at=run.get("finished_at"),
    )


def _run_response(run: dict[str, Any]) -> schemas.GraphRunResponse:
    return schemas.GraphRunResponse(
        id=str(run["id"]),
        graph_id=str(run["graph_id"]),
        execution_user=run.get("execution_user"),
        execution_role=run.get("execution_role"),
        trigger_type=_narrow(run.get("trigger_type"), _TRIGGER_TYPES, "manual"),
        state=_narrow(run.get("state"), _GRAPH_RUN_STATES, "pending"),
        overlap_policy=_narrow(run.get("overlap_policy"), _OVERLAP_POLICIES, "skip"),
        started_at=run.get("started_at"),
        heartbeat_at=run.get("heartbeat_at"),
        finished_at=run.get("finished_at"),
    )


def _node_run_response(node: dict[str, Any]) -> schemas.NodeRunResponse:
    error = node.get("error_message")
    return schemas.NodeRunResponse(
        id=str(node["id"]),
        task_id=str(node["task_id"]) if node.get("task_id") else None,
        attempt=int(node.get("attempt") or 1),
        state=_narrow(node.get("state"), _TASK_RUN_STATES, "pending"),
        delegated=bool(node.get("delegated", True)),
        starrocks_query_id=node.get("starrocks_query_id"),
        # Redacted with the worker's helper: an engine error can echo a rewritten
        # `@stage` statement, credentials included.
        error_message=redact_sql_credentials(str(error)) if error else None,
        output=redact_sql_credentials(str(node["output"])) if node.get("output") else None,
        started_at=node.get("started_at"),
        heartbeat_at=node.get("heartbeat_at"),
        finished_at=node.get("finished_at"),
    )


def _sql_statements(task: dict[str, Any]) -> list[str]:
    """The SQL statements a node runs: its script's statements, or its one body."""
    handler = task.get("handler") or "sql"
    if handler == "python":
        return []
    raw = task.get("handler_config")
    try:
        config = json.loads(raw) if isinstance(raw, str) else (raw or {})
    except ValueError:
        config = {}
    if handler == "sql_script" and isinstance(config, dict):
        return [str(item) for item in config.get("statements") or [] if item]
    body = task.get("definition")
    return [str(body)] if body else []


async def _table_uses(
    tasks: list[dict[str, Any]], user: dict[str, Any],
) -> tuple[list[schemas.TableUse], list[schemas.TableUse]]:
    """Tables the graph's SQL reads and writes.

    Where the engine analyses statements, the gateway reads them on the
    caller's own session under the active role, one session per task
    database, and nothing is parsed in the app (W5 R11). A statement it cannot
    analyse adds nothing. Elsewhere the app's grammar reads the lineage.
    """
    from app.sql_frontend.engine import current_engine

    engine = current_engine()
    return await _gateway_table_uses(tasks, user, engine)


#: The written object kinds a graph's "Writes" shows.
_WRITTEN = frozenset({"write", "create"})


async def _gateway_table_uses(
    tasks: list[dict[str, Any]], user: dict[str, Any], engine: Any,
) -> tuple[list[schemas.TableUse], list[schemas.TableUse]]:
    from app.modules.access_control.security_context import SecurityContext

    by_database: dict[str | None, list[str]] = {}
    for task in tasks:
        by_database.setdefault(task.get("database_name") or None, []).extend(
            _sql_statements(task)
        )
    reads: dict[str, schemas.TableUse] = {}
    writes: dict[str, schemas.TableUse] = {}
    try:
        identity = SecurityContext.from_session(user)
    except Exception:  # noqa: BLE001 - a session without one valid role reads nothing
        return [], []
    for database, statements in by_database.items():
        if not statements:
            continue
        try:
            async with engine.connect_as_caller(
                identity.principal, "", identity=identity, database=database
            ) as session:
                for sql in statements:
                    analysis = await session.analyze(sql)
                    for statement in analysis.statements:
                        if statement.error is not None:
                            continue
                        for read in statement.objects_with("read"):
                            if len(read.name) == 3:
                                name = ".".join(read.name)
                                reads.setdefault(name, schemas.TableUse(name=name))
                        target = statement.target
                        if target is not None and target.access in _WRITTEN \
                                and len(target.name) == 3:
                            name = ".".join(target.name)
                            writes.setdefault(name, schemas.TableUse(name=name))
        except Exception:  # noqa: BLE001 - names only; an unanswered database adds none
            logger.warning("A task graph's table uses could not be analysed", exc_info=False)
    return list(reads.values()), list(writes.values())


@router.get("/graphs/{graph_id}/insights", response_model=schemas.GraphInsightsResponse)
async def graph_insights(graph_id: str, user: dict = current_user) -> schemas.GraphInsightsResponse:
    """The next scheduled run and the tables the graph reads and writes (Explorer 04o).

    Names only: never the SQL text, which can name a stage whose credentials
    LakeSpace injects at execution time.
    """
    from .schedule import ScheduleError, next_fire

    access = _GraphAccess(_repository, user)
    tasks = await access.require(graph_id)
    root = _root_task(access.edges_for(graph_id), tasks)
    next_run_at = None
    if root and root.get("lifecycle_state", "STARTED") != "SUSPENDED" and root.get("schedule_expr"):
        try:
            next_run_at = next_fire(
                str(root.get("schedule_kind") or "manual"), str(root["schedule_expr"]),
                str(root.get("timezone") or "UTC"), datetime.now(UTC),
            )
        except (ScheduleError, ValueError):
            next_run_at = None
    reads, writes = await _table_uses(tasks, user)
    notifications, failures = await _notifications(graph_id)
    return schemas.GraphInsightsResponse(
        graph_id=graph_id, next_run_at=next_run_at, reads=reads, writes=writes,
        notifications=notifications, failures=failures,
    )


#: How far back the failure events of a graph are shown.
FAILURE_EVENT_DAYS = 30


async def _notifications(
    graph_id: str,
) -> tuple[list[schemas.TaskNotification], list[schemas.TaskFailureEvent]]:
    """A visible graph's failure targets and recent failure events (0086)."""
    from datetime import timedelta

    targets = await _repository.notifications(graph_id)
    events = await _repository.failure_events(
        graph_id, datetime.now(UTC) - timedelta(days=FAILURE_EVENT_DAYS)
    )
    return (
        [schemas.TaskNotification(**row) for row in targets],
        [schemas.TaskFailureEvent(**row) for row in events],
    )


@router.get("/graphs/{graph_id}/notifications", response_model=schemas.NotificationsResponse)
async def get_notifications(
    graph_id: str, user: dict = current_user
) -> schemas.NotificationsResponse:
    """Who the graph notifies when a run fails, and the failures kept for them."""
    await _GraphAccess(_repository, user).require(graph_id)
    notifications, failures = await _notifications(graph_id)
    return schemas.NotificationsResponse(
        graph_id=graph_id, notifications=notifications, failures=failures
    )


@router.put("/graphs/{graph_id}/notifications", response_model=schemas.NotificationsResponse)
async def put_notifications(
    graph_id: str, body: schemas.NotificationsRequest, user: dict = current_user
) -> schemas.NotificationsResponse:
    """Replace the graph's failure targets, as the graph's owner role or an administrator.

    LakeSpace records each failed run for these targets and shows it here and
    in the Database Explorer; nothing is sent to Slack or email.
    """
    from app.core.metadata_db import MetadataIntegrityViolation
    from app.modules.access_control.security_context import SecurityContext

    tasks = await _GraphAccess(_repository, user).require(graph_id)
    owner_role = graph_role(tasks)
    if not _is_admin(user) and (owner_role is None or user.get("active_role") != owner_role):
        raise HTTPException(403, "Activate the task owner role to change its notifications")
    targets = list(dict.fromkeys(item.strip() for item in body.targets if item.strip()))
    try:
        actor = SecurityContext.from_session(user)
    except (TypeError, ValueError):
        raise HTTPException(403, "A valid active role is required") from None
    try:
        await TaskOrchestrationRepository(actor).replace_notifications(graph_id, targets)
    except MetadataIntegrityViolation:
        raise HTTPException(
            422, "Each target is a #channel or an email address"
        ) from None
    await write_audit_log(
        event_type="task", user_name=user["username"], action="SET_TASK_NOTIFICATIONS",
        object_type="TASK_GRAPH", object_name=graph_id, status="SUCCESS",
        session_id=user.get("session_id"), active_role=user.get("active_role"),
    )
    notifications, failures = await _notifications(graph_id)
    return schemas.NotificationsResponse(
        graph_id=graph_id, notifications=notifications, failures=failures
    )


@router.get("/stream-consumers", response_model=schemas.StreamConsumerListResponse)
async def stream_consumers(
    database: str, name: str, tz: str | None = None, user: dict = current_user
) -> schemas.StreamConsumerListResponse:
    """Visible graphs whose root condition reads the stream ``database.name``."""
    from zoneinfo import ZoneInfo

    from app.core.timezones import zone_name_or_utc

    from . import stream_when

    wanted = f"{database}.{name}"
    access = _GraphAccess(_repository, user)
    midnight = datetime.now(ZoneInfo(zone_name_or_utc(tz))).replace(
        hour=0, minute=0, second=0, microsecond=0
    )
    consumers: list[schemas.StreamConsumer] = []
    for graph_id in await access.visible_graph_ids():
        tasks = await access.require(graph_id)
        root = _root_task(access.edges_for(graph_id), tasks)
        if not root or not root.get("when_ast"):
            continue
        try:
            tree = stream_when.load(root["when_ast"])
        except stream_when.WhenError:
            continue
        if tree is None or wanted not in stream_when.streams_in(tree):
            continue
        runs = await _repository.list_graph_runs_page(graph_id, limit=200, offset=0)
        today = [run for run in runs if (_as_instant(run.get("started_at")) or midnight) >= midnight
                 and run.get("started_at")]
        consumers.append(
            schemas.StreamConsumer(
                graph_id=graph_id,
                task=str(root["name"]),
                schedule_kind=_narrow(
                    root.get("schedule_kind"), get_args(schemas.ScheduleKind), "manual"
                ),
                schedule_expr=root.get("schedule_expr"),
                timezone=root.get("timezone"),
                on_data=stream_when.triggers_on_data(tree),
                runs_today=len(today),
                last_run=_run_summary(runs[0]) if runs else None,
            )
        )
    return schemas.StreamConsumerListResponse(consumers=consumers)


# ── Gateway tasks ──────────────────────────────────────────────────────────────
# A task made with plain CREATE TASK is the gateway's. Its graph is read in the
# caller's gateway session (see gateway_graphs) and changed through the governed
# SQL path, so the gateway decides what the caller may see and do.


async def _gateway_view(
    access: _GraphAccess, user: dict[str, Any], *, with_runs: bool = True
) -> gateway_graphs.GatewayView | None:
    """The caller's gateway graphs, or ``None`` when the gateway cannot list them."""
    from app.modules.access_control.security_context import SecurityContextError

    app_tasks = {name.lower() for name in await access.qualified_task_names()}
    try:
        return await gateway_graphs.read(user, app_tasks=app_tasks, with_runs=with_runs)
    except SecurityContextError:
        # No valid active role: the caller sees no gateway task.
        return gateway_graphs.GatewayView({}, [])
    except Exception as exc:  # noqa: BLE001 - the app's graphs still list
        logger.warning("Could not list gateway tasks: %s", type(exc).__name__)
        return None


async def _gateway_graph(
    access: _GraphAccess, user: dict[str, Any], graph_id: str, *, with_runs: bool = True
) -> tuple[gateway_graphs.GatewayView, gateway_graphs.GatewayGraph]:
    """A gateway graph the caller may see; 404 when absent or not visible."""
    view = await _gateway_view(access, user, with_runs=with_runs)
    if view is None:
        raise HTTPException(503, "Could not read tasks from LakeSpace. Retry later.")
    graph = view.graph(graph_id)
    if graph is None:
        raise HTTPException(status_code=404, detail=f"Graph '{graph_id}' not found")
    return view, graph


async def _app_graph(access: _GraphAccess, graph_id: str) -> list[dict[str, Any]] | None:
    """The app graph's tasks, or ``None`` when the app has no such graph for the caller."""
    try:
        return await access.require(graph_id)
    except HTTPException as exc:
        if exc.status_code != 404:
            raise
        return None


def _gateway_counts(runs: list[dict[str, Any]], now: datetime) -> schemas.RunCounts:
    counts = schemas.RunCounts(total=len(runs))
    durations: list[float] = []
    for run in runs:
        state = run["state"]
        counts.success += state == "success"
        counts.failed += state == "failed"
        started = _as_instant(run["started_at"])
        finished = _as_instant(run["finished_at"])
        if state == "success" and started and finished:
            durations.append((finished - started).total_seconds() * 1000)
        if started is None:
            continue
        age_days = (now - started).total_seconds() / 86400
        done = state in {"success", "failed"}
        if age_days < 1:
            counts.runs_day += 1
            counts.failed_day += state == "failed"
        elif age_days < 2:
            counts.runs_prev_day += 1
            counts.failed_prev_day += state == "failed"
        if age_days < 30:
            counts.finished_30d += done
            counts.success_30d += state == "success"
        elif age_days < 60:
            counts.finished_prev_30d += done
            counts.success_prev_30d += state == "success"
    if durations:
        counts.avg_duration_ms = int(sum(durations) / len(durations))
    return counts


def _gateway_run(
    graph: gateway_graphs.GatewayGraph, run: dict[str, Any]
) -> schemas.GraphRunResponse:
    return schemas.GraphRunResponse(
        id=run["id"],
        graph_id=graph.graph_id,
        trigger_type=run["trigger_type"],
        state=run["state"],
        overlap_policy=_narrow(graph.root.overlap, _OVERLAP_POLICIES, "skip"),
        execution_user=run["execution_user"],
        execution_role=run["execution_role"],
        started_at=run["started_at"],
        finished_at=run["finished_at"],
    )


def _gateway_summary(
    view: gateway_graphs.GatewayView,
    graph: gateway_graphs.GatewayGraph,
    user: dict[str, Any],
    now: datetime,
) -> schemas.GraphSummary:
    root = graph.root
    kind, expr, zone = gateway_graphs.schedule_of(root)
    runs = view.runs_of(graph)
    last = runs[0] if runs else None
    started = root.state == "STARTED"
    return schemas.GraphSummary(
        graph_id=graph.graph_id,
        root_task=root.name,
        owner_role=root.owner_role,
        can_run=bool(root.owner_role) and root.owner_role == user.get("active_role"),
        database_name=root.database_name,
        schema_name=root.schema_name,
        node_count=len(graph.tasks),
        schedule_kind=_narrow(kind, get_args(schemas.ScheduleKind), "manual"),
        schedule_expr=expr,
        timezone=zone,
        overlap_policy=_narrow(root.overlap, _OVERLAP_POLICIES, "skip"),
        last_run=schemas.GraphRunSummary(
            id=last["id"], state=last["state"], trigger_type=last["trigger_type"],
            overlap_policy=_narrow(root.overlap, _OVERLAP_POLICIES, "skip"),
            started_at=last["started_at"], finished_at=last["finished_at"],
        ) if last else None,
        run_counts=_gateway_counts(runs, now),
        created_at=root.created_at,
        lifecycle_state="STARTED" if started else "SUSPENDED",
        next_run_at=root.next_run_at if started else None,
    )


def _gateway_detail(graph: gateway_graphs.GatewayGraph) -> schemas.GraphDetailResponse:
    names = {task.qualified.lower(): task.name for task in graph.tasks}
    nodes: list[schemas.GraphNode] = []
    edges: list[schemas.GraphEdge] = []
    for task in graph.tasks:
        kind, expr, zone = gateway_graphs.schedule_of(task)
        nodes.append(schemas.GraphNode(
            name=task.name,
            task_id=task.qualified,
            database_name=task.database_name,
            schema_name=task.schema_name,
            schedule_kind=_narrow(kind, get_args(schemas.ScheduleKind), "manual"),
            schedule_expr=expr,
            timezone=zone,
            overlap_policy=_narrow(task.overlap, _OVERLAP_POLICIES, "skip"),
            is_finalizer=task.finalizer_of is not None,
            last_state=_narrow(
                gateway_graphs.node_state(task.last_run_state), _TASK_RUN_STATES, "pending"
            ) if task.last_run_state else None,
        ))
        for parent in task.after:
            if parent.lower() in names:
                edges.append(schemas.GraphEdge(
                    parent_task=names[parent.lower()], child_task=task.name, edge_kind="after",
                ))
        if task.finalizer_of and task.finalizer_of.lower() in names:
            edges.append(schemas.GraphEdge(
                parent_task=names[task.finalizer_of.lower()], child_task=task.name,
                edge_kind="finalize",
            ))
    nodes.sort(key=lambda node: node.name)
    return schemas.GraphDetailResponse(
        graph_id=graph.graph_id, nodes=nodes, edges=edges, node_count=len(nodes)
    )


def _gateway_drop_order(graph: gateway_graphs.GatewayGraph) -> list[gateway_graphs.GatewayTask]:
    """Finalizers and children before the tasks they follow."""
    remaining = {task.qualified.lower(): task for task in graph.tasks}
    order: list[gateway_graphs.GatewayTask] = []
    while remaining:
        parents = {
            parent.lower()
            for task in remaining.values()
            for parent in (*task.after, *([task.finalizer_of] if task.finalizer_of else []))
        }
        leaves = sorted(name for name in remaining if name not in parents) or sorted(remaining)
        order.extend(remaining.pop(name) for name in leaves)
    return order


async def _gateway_statement(sql: str, user: dict[str, Any], *, destructive: bool = False) -> Any:
    """Run one task statement on the governed SQL path; 409 with its refusal."""
    from app.modules.query.router import QueryRequest, execute_query

    results = await execute_query(QueryRequest(sql=sql, confirm_destructive=destructive), user)
    failure = _statement_failure(results)
    if failure:
        raise HTTPException(409, failure)
    return results


def _result_value(results: Any, column: str) -> str | None:
    for result in results or ():
        columns = result.get("columns") if isinstance(result, dict) else getattr(
            result, "columns", None)
        rows = result.get("rows") if isinstance(result, dict) else getattr(result, "rows", None)
        if columns and rows and column in columns:
            value = rows[0][list(columns).index(column)]
            return None if value is None else str(value)
    return None
