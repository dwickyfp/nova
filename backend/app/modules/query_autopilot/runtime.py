"""Delegated Autopilot I/O through the shared query service and task identity owner."""

from __future__ import annotations

from contextlib import asynccontextmanager

from app.core.config import settings
from app.core.redis import session_store
from app.modules.access_control.security_context import SecurityContext
from app.modules.query_autopilot.models import Enrollment, Policy, Scope
from app.modules.query_autopilot.repository import current_lease, repository
from app.modules.query_autopilot.telemetry import purpose
from app.modules.task_orchestration.credentials import CredentialUnavailable
from app.modules.task_orchestration.execution import DelegateExecutor
from app.sql_frontend.engine.port import ActingAs


class AuthorizationUnavailable(ValueError):
    pass


class EvidenceUnavailable(ValueError):
    pass


class EvidenceUnsupported(ValueError):
    pass


async def current_policy_revision() -> str | None:
    """The policy store revision, as the acting Autopilot principal reads it."""
    try:
        return str(await repository.policy_revision())
    except Exception:
        raise AuthorizationUnavailable("policy_revision_unavailable") from None


async def validate_policy_revision(scope: Scope) -> None:
    if scope.policy_revision != await current_policy_revision():
        raise AuthorizationUnavailable("policy_revision_changed")


class AuthorizedSQL:
    def __init__(self, executor: DelegateExecutor | None = None) -> None:
        self.executor = executor

    async def job_binding(self, scope: Scope, *, sandbox: bool = False) -> ActingAs:
        async with repository.transaction():
            job = await repository.delegated_job()
            if not job or not job.get("enrollment_id"):
                raise AuthorizationUnavailable("job_enrollment_unavailable")
            raw = await repository.get("enrollments", job["enrollment_id"])
            if not raw:
                raise AuthorizationUnavailable("job_enrollment_unavailable")
            enrollment = Enrollment.model_validate(raw)
            policy = Policy.model_validate(await repository.get("policies", "default") or {})
        expected = enrollment.scope
        if sandbox:
            expected = Scope(
                principal=enrollment.execution_principal, active_role=enrollment.execution_role,
                database=enrollment.sandbox_database, security_context_version=enrollment.version,
                policy_revision=enrollment.scope.policy_revision,
            )
        if (not enrollment.enabled or not policy.collection_enabled
                or job.get("enrollment_revision") != enrollment.version
                or job.get("policy_version") != policy.version
                or scope != expected or job.get("cohort_id") != enrollment.scope.cohort_id):
            raise AuthorizationUnavailable("job_enrollment_changed")
        kind = "autopilot-sandbox" if sandbox else "autopilot"
        return ActingAs(
            owner=scope.principal, role=scope.active_role, work=f"{kind}:{job['id']}",
            sandbox_database=enrollment.sandbox_database if sandbox else None,
            enrollment_id=enrollment.id, enrollment_revision=enrollment.version,
            security_context_version=scope.security_context_version,
        )

    async def capabilities(self):
        """The selected engine's capabilities; LakeSpace answers without StarRocks."""
        from app.sql_frontend.engine import current_engine

        return await current_engine().capabilities()

    @asynccontextmanager
    async def connection(self, scope: Scope, *, session_id: str | None = None,
                         sandbox: bool = False):
        from app.sql_frontend.engine import current_engine

        if not scope.active_role:
            raise AuthorizationUnavailable("explicit_active_role_required")
        if scope.catalog != "default_catalog":
            raise EvidenceUnsupported("external_catalog_replay_not_enrolled")
        await validate_policy_revision(scope)
        if sandbox and session_id:
            raise AuthorizationUnavailable("sandbox_worker_binding_required")
        if session_id:
            session = await session_store.get(session_id)
            if not session:
                raise AuthorizationUnavailable("session_expired")
            context = SecurityContext.from_session(session, database=scope.database)
            if (context.principal, context.active_role, context.security_context_version) != (
                scope.principal,
                scope.active_role,
                scope.security_context_version,
            ):
                raise AuthorizationUnavailable("security_context_changed")
            from app.core.security import session_password

            async with current_engine().connect_as_caller(
                scope.principal, session_password(session["encrypted_password"]),
                identity=context, database=scope.database
            ) as engine_session:
                yield engine_session
        elif self.executor is not None:
            try:
                if current_engine().signs_in_by_identity:
                    binding = await self.job_binding(scope, sandbox=sandbox)
                    connection = self.executor.autopilot_connection(binding)
                else:
                    connection = self.executor.owner_connection(scope.principal)
                async with connection as conn:
                    if current_engine().analyzes_autopilot and not sandbox:
                        await conn.select_database(scope.database)
                    yield conn
            except CredentialUnavailable:
                raise AuthorizationUnavailable("delegated_credential_unavailable") from None
        else:
            raise AuthorizationUnavailable("delegated_identity_unavailable")

    async def execute(
        self,
        sql: str,
        scope: Scope,
        *,
        connection,
        category: str,
        max_rows: int = 2000,
        confirm: bool = False,
    ):
        from app.modules.query.service import query_service
        from app.sql_frontend.engine import current_engine

        if current_lease() is not None and current_engine().signs_in_by_identity:
            sandbox = bool(getattr(connection, "sandbox_database", None))
            await self.job_binding(scope, sandbox=sandbox)
        await validate_policy_revision(scope)
        try:
            with purpose(category):
                result = await query_service.execute(
                    sql=sql,
                    username=scope.principal,
                    encrypted_password="",
                    database=scope.database,
                    role=scope.active_role,
                    security_context_version=scope.security_context_version,
                    connection=connection,
                    max_rows=max_rows,
                    confirm_destructive=confirm,
                )
        except Exception as exc:
            cause = exc.__cause__ or exc
            code = cause.args[0] if cause.args and isinstance(cause.args[0], int) else None
            if getattr(exc, "status_code", None) in {401, 403} or code in {
                1044,
                1045,
                1142,
                1143,
                5203,
                5204,
            }:
                raise AuthorizationUnavailable("engine_authorization_refused") from None
            raise EvidenceUnavailable("engine_operation_unavailable") from None
        if result.needs_confirmation:
            raise AuthorizationUnavailable("explicit_execution_consent_required")
        if result.error:
            raise EvidenceUnavailable("engine_operation_unavailable")
        return result


def worker_sql() -> AuthorizedSQL:
    if not settings.WORKER_IMPERSONATION_USER or not settings.WORKER_IMPERSONATION_PASSWORD:
        return AuthorizedSQL()
    return AuthorizedSQL(
        DelegateExecutor(
            None,
            impersonation_user=settings.WORKER_IMPERSONATION_USER,
            impersonation_password=settings.WORKER_IMPERSONATION_PASSWORD,
            impersonation_role=settings.WORKER_IMPERSONATION_ROLE,
        )
    )
