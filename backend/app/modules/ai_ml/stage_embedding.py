"""Role-specific permissions for sending stage file text to an embedding provider."""

from app.common.audit import write_audit_log
from app.core.metadata_scope import metadata_transaction
from app.modules.access_control.security_context import SecurityContext
from app.modules.ai_ml.repository import AIRegistryRepository, lock_ai_configuration


async def allowed_roles(provider_id: str, actor: SecurityContext) -> list[str]:
    async with metadata_transaction(actor, read_only=True) as scope:
        cursor = await scope.connection.execute(
            "SELECT role_name FROM lakespace_meta.stage_embedding_grants "
            "WHERE provider_id=%s ORDER BY role_name", (provider_id,),
        )
        return [row["role_name"] for row in await cursor.fetchall()]


async def change_allowance(
    provider_id: str, role: str, actor: SecurityContext, *, allow: bool,
) -> bool:
    async with metadata_transaction(actor) as scope:
        await lock_ai_configuration(scope.connection)
        provider = await AIRegistryRepository(scope.connection).provider(provider_id)
        if not provider or provider["is_deleted"]:
            return False
        statement = (
            "INSERT INTO lakespace_meta.stage_embedding_grants (provider_id,role_name) "
            "VALUES (%s,%s) ON CONFLICT DO NOTHING"
            if allow else
            "DELETE FROM lakespace_meta.stage_embedding_grants WHERE provider_id=%s AND "
            "role_name=%s"
        )
        cursor = await scope.connection.execute(statement, (provider_id, role))
        if cursor.rowcount:
            await write_audit_log(
                event_type="AI_PROVIDER", user_name=actor.principal,
                action="GRANT" if allow else "REVOKE", object_type="STAGE_EMBEDDING_PROVIDER",
                object_name=f"{provider_id}/{role}", status="SUCCESS", session_id=actor.session_id,
                active_role=actor.active_role,
                security_context_version=actor.security_context_version,
            )
        return True
