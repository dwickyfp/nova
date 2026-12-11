"""Read a bounded policy preview as the signed-in person."""

from typing import Any

from app.common.identifiers import check_identifier
from app.core.security import session_password
from app.modules.access_control.role_activation import RoleActivationError
from app.modules.access_control.row_conditions import named_predicate
from app.modules.access_control.security_context import SecurityContext
from app.modules.access_control.service import DEFAULT_CATALOG, _relation
from app.modules.query.service import query_service
from app.sql_frontend.engine import current_engine


async def live_rows(
    user: dict,
    principal: str,
    role: str,
    database: str,
    table: str,
    *,
    schema: str | None = None,
    include_count: bool = False,
    condition: str | None = None,
) -> dict[str, Any] | None:
    actor = SecurityContext.from_session(user)
    if principal != actor.principal or role not in user.get(
        "assigned_roles", user.get("roles", [])
    ):
        return None
    if not role or role.upper() in {"ALL", "NONE", "DEFAULT"}:
        return None
    db = check_identifier(database, field="database")
    relation = check_identifier(table, field="table")
    # ``database.schema.table``; without a schema, ``database.table`` as an
    # earlier caller names it (a schema of the session's database).
    if schema is None:
        target = _relation(DEFAULT_CATALOG, db, relation)
    else:
        target = _relation(db, check_identifier(schema, field="schema"), relation)
    predicate = named_predicate(condition)[1] if condition is not None else None
    where = f" WHERE {predicate}" if predicate else ""
    requested = actor if role == actor.active_role else actor.switched(role)
    encrypted = user.get("encrypted_password", "")
    async with current_engine().connect_as_caller(
        actor.principal, session_password(encrypted), identity=requested
    ) as connection:
        try:
            active, _ = await connection.activate_role(role)
        except RoleActivationError:
            return None
        if active != role:
            return None
        options: dict[str, Any] = dict(
            username=actor.principal,
            role=role,
            database=database,
            encrypted_password=encrypted,
            connection=connection,
            session_id=actor.session_id,
            security_context_version=requested.security_context_version,
        )
        rows = await query_service.execute(
            f"SELECT * FROM {target}{where} LIMIT 3", max_rows=3, **options
        )
        if rows.error:
            return None
        result: dict[str, Any] = {"columns": rows.columns, "rows": rows.rows[:3]}
        if include_count:
            counts = (
                f"COUNT(*), COUNT(CASE WHEN {predicate} THEN 1 END)" if predicate else "COUNT(*)"
            )
            count = await query_service.execute(
                f"SELECT {counts} FROM {target}", max_rows=1, **options
            )
            if not count.error and count.rows:
                result["count"] = int(count.rows[0][0])
                if predicate:
                    result["matching"] = int(count.rows[0][1])
        return result
