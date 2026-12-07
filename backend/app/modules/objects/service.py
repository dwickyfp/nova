"""Object Browser service — tree navigation + detail views.

Orchestrates metadata queries for the Snowsight-style sidebar:
  Catalog → Database → Schema → Tables/Views/MVs
"""

from typing import Any

from app.core.exceptions import InsufficientRoleError, StarRocksError
from app.core.metadata_actor import actor_for
from app.core.metadata_db import MetadataPermissionDenied
from app.core.security import session_password
from app.modules.explorer.repository import caller_metadata, on_gateway
from app.modules.objects.repository import ObjectRepository
from app.modules.stages.access import StageAccessDenied, check_stage_access
from app.modules.stages.service import caller_actor, discover_stages
from app.modules.task_orchestration.repository import TaskOrchestrationRepository


async def _stage_identities(
    database: str, username: str, role: str | None, *, schema: str | None = None,
) -> list[dict]:
    """Stage ids and names in ``database`` (no payload); none without an active role."""
    try:
        actor = caller_actor(username, role)
    except StageAccessDenied:
        return []
    return await discover_stages(actor, database=database, schema=schema)


async def _stage_schemas(database: str, username: str, role: str | None) -> list[str]:
    rows = await _stage_identities(database, username, role)
    return sorted({row["schema_name"] for row in rows if row["schema_name"]})

#: The schema a gateway table is in when the request names none.
DEFAULT_GATEWAY_SCHEMA = "public"


async def _gateway_tables(user: dict | None, role: str | None) -> list[Any]:
    """The tables and views the caller's gateway session lists.

    The gateway fixes a session's role at sign-in, so a role other than the
    session's active role is refused, never switched to. One ``GetTables``
    listing on the caller's own session answers it, as in the Explorer, with
    each relation's columns as a ``SELECT *`` returns them under its policy.
    """
    if user is None or not user.get("active_role"):
        raise InsufficientRoleError("An active role is required")
    if role and role != user["active_role"]:
        raise InsufficientRoleError(
            "The object browser lists what the active role may read; switch roles first"
        )
    async with caller_metadata(user) as caller:
        tables = await caller.tables()
        if caller.unreachable:
            raise StarRocksError("The catalog could not be listed; try again", status_code=503)
    return tables


async def _gateway_objects(
    database: str, schema: str | None, user: dict | None, role: str | None,
) -> dict[str, list[dict]]:
    """A database's tables and views as the caller's gateway session lists them.

    Entries keep the StarRocks shape (``name``, ``database``, ``type``) and add
    ``schema``, since a gateway database holds schemas; ``schema`` narrows the
    listing to one of them. The gateway has no materialized views.
    """
    tables: list[dict] = []
    views: list[dict] = []
    for t in sorted(await _gateway_tables(user, role), key=lambda t: (t.schema, t.name)):
        if t.database != database or (schema and t.schema != schema):
            continue
        view = t.table_type == "VIEW"
        entry = {"name": t.name, "database": database, "schema": t.schema,
                 "type": "VIEW" if view else "TABLE"}
        (views if view else tables).append(entry)
    return {"tables": tables, "views": views, "materialized_views": []}


async def _gateway_tree(user: dict | None, role: str | None) -> list[dict]:
    """Gateway databases the caller's session lists, with their relation counts."""
    tables = await _gateway_tables(user, role)
    counts: dict[str, dict[str, int]] = {}
    for table in tables:
        if not table.database:
            continue
        kinds = counts.setdefault(table.database, {"tables": 0, "views": 0})
        kinds["views" if table.table_type == "VIEW" else "tables"] += 1
    return [
        {
            "name": name,
            "table_count": kinds["tables"],
            "view_count": kinds["views"],
            "mv_count": 0,
            "total_objects": kinds["tables"] + kinds["views"],
        }
        for name, kinds in sorted(counts.items())
    ]


async def _gateway_schema_tree(
    database: str, schema: str, user: dict | None, role: str | None
) -> dict:
    """The tables and views of ``database.schema`` the caller's role may read.

    Stages and tasks are the gateway's own objects on LakeSpace and are not
    listed here; ``SHOW STAGES`` and ``SHOW TASKS`` list them in a worksheet.
    """
    relations = sorted(
        (t for t in await _gateway_tables(user, role)
         if t.database == database and t.schema == schema),
        key=lambda t: t.name,
    )

    def items(view: bool) -> list[dict]:
        kind = "VIEW" if view else "TABLE"
        return [
            {"name": t.name, "database": database, "type": kind}
            for t in relations if (t.table_type == "VIEW") == view
        ]
    return {
        "database": database,
        "schema": schema,
        "tables": items(view=False),
        "views": items(view=True),
        "materialized_views": [],
        "stages": [],
        "tasks": [],
    }


class ObjectService:
    """High-level object browsing operations."""

    def __init__(self):
        self._repo = ObjectRepository()

    async def browse_tree(
        self,
        *,
        username: str,
        encrypted_password: str,
        role: str | None = None,
        user: dict | None = None,
    ) -> list[dict]:
        """Full tree: all databases with their table/view counts.

        Used for the sidebar root expansion. On the gateway engine the tree
        comes from the caller's gateway session (``user`` is required there).
        """
        if on_gateway():
            return await _gateway_tree(user, role)
        databases = await self._repo.list_databases(
            username=username,
            encrypted_password=encrypted_password,
            role=role,
        )
        result = []
        by_database = await self._repo.table_types_by_database(
            [database["name"] for database in databases],
            username=username,
            encrypted_password=encrypted_password,
            role=role,
        )

        for database in databases:
            name = database["name"]
            types = by_database[name]
            result.append({
                "name": name,
                "table_count": len(types["tables"]),
                "view_count": len(types["views"]),
                "mv_count": len(types["materialized_views"]),
                "total_objects": (
                    len(types["tables"])
                    + len(types["views"])
                    + len(types["materialized_views"])
                ),
            })

        return result

    async def list_databases(
        self,
        *,
        username: str,
        encrypted_password: str,
        role: str | None = None,
    ) -> list[dict]:
        """List all databases."""
        return await self._repo.list_databases(
            username=username,
            encrypted_password=encrypted_password,
            role=role,
        )

    async def get_database_detail(
        self,
        name: str,
        *,
        username: str,
        encrypted_password: str,
        role: str | None = None,
        user: dict | None = None,
    ) -> dict | None:
        """Get database detail with object counts.

        On the gateway engine the counts are what the caller's session lists;
        a database it lists nothing in is not found, as in the Explorer, and
        there is no database DDL.
        """
        if on_gateway():
            found = await _gateway_objects(name, None, user, role)
            if not found["tables"] and not found["views"]:
                return None
            return {"name": name, "ddl": None, "table_count": len(found["tables"]),
                    "view_count": len(found["views"]), "mv_count": 0}
        db_info = await self._repo.get_database(
            name,
            username=username,
            encrypted_password=encrypted_password,
            role=role,
        )
        if not db_info:
            return None

        types = await self._repo.list_table_types(
            name,
            username=username,
            encrypted_password=encrypted_password,
            role=role,
        )
        db_info["table_count"] = len(types["tables"])
        db_info["view_count"] = len(types["views"])
        db_info["mv_count"] = len(types["materialized_views"])
        return db_info

    async def list_objects(
        self,
        database: str,
        object_type: str = "all",
        *,
        username: str,
        encrypted_password: str,
        role: str | None = None,
        schema: str | None = None,
        user: dict | None = None,
    ) -> dict:
        """List objects in a database, optionally filtered by type.

        Args:
            database: Database name
            object_type: "all", "table", "view", "materialized_view"
            schema: On the gateway engine, narrows the listing to one schema

        Returns:
            {"tables": [...], "views": [...], "materialized_views": [...]}
        """
        if on_gateway():
            found = await _gateway_objects(database, schema, user, role)
            keep = {"table": "tables", "view": "views",
                    "materialized_view": "materialized_views"}.get(object_type)
            return {key: (rows if keep in (None, key) else [])
                    for key, rows in found.items()}
        if object_type == "table":
            tables = await self._repo.list_tables(
                database,
                username=username,
                encrypted_password=encrypted_password,
                role=role,
            )
            return {"tables": tables, "views": [], "materialized_views": []}
        elif object_type == "view":
            views = await self._repo.list_views(
                database,
                username=username,
                encrypted_password=encrypted_password,
                role=role,
            )
            return {"tables": [], "views": views, "materialized_views": []}
        elif object_type == "materialized_view":
            mvs = await self._repo.list_materialized_views(
                database,
                username=username,
                encrypted_password=encrypted_password,
                role=role,
            )
            return {"tables": [], "views": [], "materialized_views": mvs}
        else:
            return await self._repo.list_table_types(
                database,
                username=username,
                encrypted_password=encrypted_password,
                role=role,
            )

    async def get_table_detail(
        self,
        database: str,
        table: str,
        *,
        username: str,
        encrypted_password: str,
        role: str | None = None,
    ) -> dict | None:
        """Get full table detail — columns, DDL, status."""
        return await self._repo.get_table_detail(
            database,
            table,
            username=username,
            encrypted_password=encrypted_password,
            role=role,
        )

    async def get_view_detail(
        self,
        database: str,
        view: str,
        *,
        username: str,
        encrypted_password: str,
        role: str | None = None,
    ) -> dict | None:
        """Get view detail — definition, columns."""
        return await self._repo.get_view_detail(
            database,
            view,
            username=username,
            encrypted_password=encrypted_password,
            role=role,
        )

    async def get_columns(
        self,
        database: str,
        table: str,
        *,
        username: str,
        encrypted_password: str,
        role: str | None = None,
        schema: str | None = None,
        user: dict | None = None,
    ) -> list[dict]:
        """Get column list for a table or view.

        On the gateway engine the columns are those a ``SELECT *`` returns
        under the caller's policy, from the caller's own session; ``schema``
        names the table's schema there (``public`` when empty).
        """
        if on_gateway():
            from app.sql_frontend.engine.lakespace import column_type

            for table_ in await _gateway_tables(user, role):
                if (table_.database, table_.schema, table_.name) == (
                    database, schema or DEFAULT_GATEWAY_SCHEMA, table,
                ):
                    return [
                        {
                            "name": field.name,
                            "type": column_type(field),
                            "null": "YES" if field.nullable else "NO",
                            "key": "",
                            "default": None,
                            "extra": "",
                        }
                        for field in table_.columns
                    ]
            return []
        result = await self._repo._execute_user(
            f"DESC `{database}`.`{table}`",
            username=username,
            encrypted_password=encrypted_password,
            role=role,
            database=database,
        )
        columns = []
        for row in result["rows"]:
            columns.append({
                "name": row[0],
                "type": row[1],
                "null": row[2],
                "key": row[3],
                "default": row[4],
                "extra": row[5] if len(row) > 5 else "",
            })
        return columns

    async def list_schemas(
        self,
        database: str,
        *,
        username: str,
        encrypted_password: str,
        role: str | None = None,
        user: dict | None = None,
    ) -> list[dict]:
        if on_gateway():
            # The schemas holding a relation the caller's role may read.
            return [
                {"name": name}
                for name in sorted({
                    t.schema for t in await _gateway_tables(user, role)
                    if t.database == database and t.schema
                })
            ]
        database_info = await self._repo.get_database(
            database,
            username=username,
            encrypted_password=encrypted_password,
            role=role,
        )
        if not database_info:
            return []

        password = session_password(encrypted_password)
        schemas = []
        for schema_name in await _stage_schemas(database, username, role):
            try:
                await check_stage_access(
                    {"database_name": database, "schema_name": schema_name},
                    action="read", username=username, password=password, active_role=role,
                )
            except StageAccessDenied:
                continue
            schemas.append({"name": schema_name})
        if not schemas:
            schemas.append({"name": "default"})
        return schemas

    async def get_schema_tree(
        self,
        database: str,
        schema: str,
        *,
        username: str,
        encrypted_password: str,
        role: str | None = None,
        user: dict | None = None,
    ) -> dict:
        if on_gateway():
            return await _gateway_schema_tree(database, schema, user, role)
        # StarRocks objects are database-scoped in LakeSpace today, while stages are
        # schema-scoped. To avoid rendering the same table/view list under every
        # schema node, only surface database objects under the default schema.
        objects: dict[str, list[dict]] = {"tables": [], "views": [], "materialized_views": []}
        if schema == "default":
            objects = await self.list_objects(
                database,
                username=username,
                encrypted_password=encrypted_password,
                role=role,
            )
        stage_rows = sorted(
            await _stage_identities(database, username, role, schema=schema),
            key=lambda row: (row["name"], row["id"]),
        )
        if stage_rows:
            try:
                await check_stage_access(
                    {"database_name": database, "schema_name": schema},
                    action="read", username=username,
                    password=session_password(encrypted_password), active_role=role,
                )
            except StageAccessDenied:
                stage_rows = []
        tasks = await self._schema_tasks(
            database,
            schema,
            username=username,
            encrypted_password=encrypted_password,
            role=role,
        )
        return {
            "database": database,
            "schema": schema,
            "tables": objects["tables"],
            "views": objects["views"],
            "materialized_views": objects["materialized_views"],
            "stages": [
                {"id": row["id"], "name": row["name"], "type": "STAGE"}
                for row in stage_rows
            ],
            "tasks": tasks,
        }

    async def _schema_tasks(
        self,
        database: str,
        schema: str,
        *,
        username: str,
        encrypted_password: str,
        role: str | None = None,
    ) -> list[dict]:
        """Tasks scoped to ``database.schema``, filtered by the caller's access.

        Tasks are LakeSpace metadata, not engine objects, so StarRocks' own privilege
        filter does not apply. Authorization is enforced by asking the engine what
        databases the **caller** can see (``SHOW DATABASES`` runs as the caller);
        a database the caller cannot access yields no tasks, the same fail-closed
        behaviour as a table they cannot read. Only ids/names/states are returned
        — never the task body or any credential.
        """
        visible = await self._repo.list_databases(
            username=username,
            encrypted_password=encrypted_password,
            role=role,
        )
        if database not in {row["name"] for row in visible}:
            return []
        actor = actor_for(username)
        if actor.active_role != role:
            raise MetadataPermissionDenied()
        tasks = await TaskOrchestrationRepository(actor).list_tasks()
        columns = ("id", "name", "schedule_kind", "schedule_expr", "timezone", "overlap_policy")
        return [
            {**{column: task.get(column) for column in columns}, "type": "TASK"}
            for task in sorted(tasks, key=lambda task: task["name"])
            if task["database_name"] == database and task["schema_name"] == schema
        ]


object_service = ObjectService()
