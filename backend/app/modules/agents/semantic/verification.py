"""Verified semantic examples, checked by the engine as the caller."""

from __future__ import annotations

from app.modules.agents.semantic.planning import SemanticPlanError


async def verify_as_caller(expected: str, supplied: str, user: dict | None,
                           database: str | None) -> None:
    from app.modules.access_control.security_context import SecurityContext
    from app.sql_frontend.engine import current_engine

    if not user or not database:
        raise SemanticPlanError("Semantic verification requires a caller and database.")
    try:
        identity = user.get("security")
        if not isinstance(identity, SecurityContext):
            identity = SecurityContext.from_session(user, database=database)
        if (identity.principal_type != "USER" or identity.principal != user["username"]
                or identity.active_role != user["active_role"]):
            raise SemanticPlanError("Semantic verification requires the current caller role.")
        async with current_engine().connect_as_caller(
            identity.principal, "", identity=identity, database=database,
        ) as session:
            equivalent = await session.verify_semantic_query(expected, supplied)
    except Exception as exc:
        raise SemanticPlanError("The active role could not verify the semantic query.") from exc
    if equivalent is not True:
        raise SemanticPlanError("Verified SQL does not match the bound semantic plan.")
