"""Two-party handoff of a suspended graph between active task roles."""

from uuid import UUID, uuid4

from fastapi import HTTPException

from app.common.sql_guard import redact_sql_credentials
from app.core.metadata_scope import actor_for, metadata_transaction

from .access import graph_role, is_task_admin, verify_active_role
from .ddl import USER_HANDLERS
from .repository import TaskOrchestrationRepository

_COLUMNS = "id,graph_id,source_role,target_role,state,created_at,decided_at"


async def list_pending(user: dict) -> list[dict]:
    async with metadata_transaction(actor_for(user), read_only=True) as scope:
        cursor = await scope.connection.execute(
            f"SELECT {_COLUMNS} FROM lakespace_meta.task_owner_transfers WHERE state='pending' "
            "AND (%s OR target_role=%s) ORDER BY created_at",
            (is_task_admin(user), user["active_role"]),
        )
        return [dict(row) for row in await cursor.fetchall()]


async def initiate(graph_id: str, target: str, user: dict) -> dict:
    from .router import _GraphAccess, _root_task

    if not is_task_admin(user):
        raise HTTPException(403, "An active task administrator must start the transfer")
    actor = actor_for(user)
    async with metadata_transaction(actor) as scope:
        conn = scope.connection
        await conn.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s,101))", (graph_id,))
        access = _GraphAccess(TaskOrchestrationRepository(actor, connection=conn), user)
        tasks = await access.require(graph_id)
        root = _root_task(access.edges_for(graph_id), tasks)
        ids = sorted(str(row["id"]) for row in tasks)
        cursor = await conn.execute(
            "SELECT id,owner_role,handler FROM lakespace_meta.config_tasks WHERE id=ANY(%s) "
            "ORDER BY id FOR UPDATE",
            (ids,),
        )
        locked = [dict(row) for row in await cursor.fetchall()]
        source = graph_role(locked)
        if (
            not root
            or len(locked) != len(ids)
            or source is None
            or source == target
            or any(row["handler"] not in USER_HANDLERS for row in locked)
        ):
            raise HTTPException(
                409, "Choose a graph with one current owner and a different target role"
            )
        cursor = await conn.execute(
            "SELECT 1 FROM lakespace_meta.task_owner_transfers WHERE state='pending' "
            "AND task_ids && %s::text[] LIMIT 1",
            (ids,),
        )
        if await cursor.fetchone():
            raise HTTPException(409, "A transfer is already pending for this graph")
        current = _GraphAccess(TaskOrchestrationRepository(actor, connection=conn), user)
        if sorted(str(task["id"]) for task in await current.require(graph_id)) != ids:
            raise HTTPException(
                409, "The graph changed. Review the new graph before transferring it"
            )
        for other in await current.visible_graph_ids():
            if other != graph_id and any(
                str(node["id"]) in ids for node in await current.require(other)
            ):
                raise HTTPException(
                    409,
                    "Resolve shared graph membership before starting a transfer",
                )
        children = {edge["child_task"] for edge in access.edges_for(graph_id)}
        roots = [str(task["id"]) for task in tasks if task["name"] not in children]
        await conn.execute(
            "UPDATE lakespace_meta.config_tasks SET lifecycle_state='SUSPENDED' WHERE id=ANY(%s)",
            (roots,),
        )
        cursor = await conn.execute(
            "INSERT INTO lakespace_meta.task_owner_transfers"
            "(id,graph_id,root_id,task_ids,source_role,target_role) "
            f"VALUES (%s,%s,%s,%s,%s,%s) RETURNING {_COLUMNS}",
            (uuid4(), graph_id, str(root["id"]), ids, source, target),
        )
        row = await cursor.fetchone()
        if row is None:
            raise RuntimeError("No ownership transfer was recorded")
        return dict(row)


async def review(transfer_id: UUID, user: dict) -> dict:
    await verify_active_role(user)
    async with metadata_transaction(actor_for(user), read_only=True) as scope:
        conn = scope.connection
        cursor = await conn.execute(
            f"SELECT {_COLUMNS},task_ids FROM lakespace_meta.task_owner_transfers WHERE id=%s "
            "AND state='pending' AND (%s OR target_role=%s)",
            (transfer_id, is_task_admin(user), user["active_role"]),
        )
        row = await cursor.fetchone()
        if row is None:
            raise HTTPException(404, "Pending transfer not found")
        cursor = await conn.execute(
            "SELECT name,definition,handler FROM lakespace_meta.config_tasks "
            "WHERE id=ANY(%s) ORDER BY name",
            (row["task_ids"],),
        )
        tasks = [
            {
                "name": item["name"],
                "handler": item["handler"],
                "definition": redact_sql_credentials(item["definition"] or ""),
            }
            for item in await cursor.fetchall()
        ]
        return {**{k: row[k] for k in _COLUMNS.split(",")}, "tasks": tasks}


async def decide(transfer_id: UUID, accept: bool, user: dict) -> dict:
    await verify_active_role(user)
    async with metadata_transaction(actor_for(user)) as scope:
        conn = scope.connection
        cursor = await conn.execute(
            "SELECT graph_id FROM lakespace_meta.task_owner_transfers WHERE id=%s "
            "AND (%s OR target_role=%s)",
            (transfer_id, is_task_admin(user), user["active_role"]),
        )
        found = await cursor.fetchone()
        if found is None:
            raise HTTPException(404, "Transfer not found")
        await conn.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended(%s,101))", (found["graph_id"],)
        )
        cursor = await conn.execute(
            "SELECT * FROM lakespace_meta.task_owner_transfers WHERE id=%s",
            (transfer_id,),
        )
        transfer = await cursor.fetchone()
        if transfer is None:
            raise HTTPException(404, "Transfer not found")
        if (accept and transfer["target_role"] != user["active_role"]) or (
            not accept and not is_task_admin(user)
        ):
            raise HTTPException(403, "Activate the required role before deciding this transfer")
        state = "accepted" if accept else "cancelled"
        if transfer["state"] == state:
            return {key: transfer[key] for key in _COLUMNS.split(",")}
        if transfer["state"] != "pending":
            raise HTTPException(409, "This transfer has already been decided")
        if accept:
            cursor = await conn.execute(
                "SELECT 1 FROM lakespace_meta.config_task_graph_runs WHERE graph_id=%s "
                "AND state IN ('running','pending') LIMIT 1",
                (transfer["graph_id"],),
            )
            if await cursor.fetchone():
                raise HTTPException(409, "Wait for the existing run to settle before accepting")
        cursor = await conn.execute(
            "UPDATE lakespace_meta.task_owner_transfers SET state=%s,decided_at=clock_timestamp() "
            f"WHERE id=%s RETURNING {_COLUMNS}",
            (state, transfer_id),
        )
        row = await cursor.fetchone()
        if row is None:
            raise RuntimeError("No ownership transfer decision was recorded")
        return dict(row)
