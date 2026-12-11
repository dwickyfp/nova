"""Run a node as its owner on the LakeSpace gateway.

Every node runs as statements on a gateway session (W5 R7): a manual run on
the exact triggering session, signed in by identity; a scheduled run through
the task worker's service principal acting as the owner under the task's
role. The gateway checks the role and every statement's privileges; LakeSpace
never switches the role or falls back to a service identity. No credential is
logged or persisted.
"""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Any, Protocol
from uuid import NAMESPACE_URL, uuid5

from app.common import legacy_principals
from app.common.identifiers import check_identifier
from app.core.redis import session_store
from app.modules.access_control.security_context import SecurityContext, SecurityContextError
from app.modules.task_orchestration.credentials import (
    CredentialUnavailable,
    OwnerCredentialProvider,
)
from app.sql_frontend.engine import current_engine
from app.sql_frontend.engine.port import ActingAs, ServicePrincipalRefused

logger = logging.getLogger(__name__)


class NodeExecutionError(RuntimeError):
    """A node's delegated run did not succeed.

    ``message`` is engine-supplied and has already been stripped of anything
    credential-shaped; ``query_id`` is the native run identifier when known.
    """

    def __init__(self, message: str, *, query_id: str | None = None) -> None:
        super().__init__(message)
        self.query_id = query_id


class NodeOutcomeUnknown(NodeExecutionError):
    """Submission may have taken effect, but no terminal receipt is available."""

    def __init__(self, *, query_id: str | None = None) -> None:
        super().__init__(
            "Task outcome is unknown; verify the native run before starting replacement work",
            query_id=query_id,
        )


class NodeConnection(Protocol):
    """What the executor uses of a connection: cursors.

    Owner connections are Engine Port sessions (``EngineSession``), injected
    rather than constructed so the path can be tested without a real engine
    and the executor can never open a root connection itself.
    """

    def cursor(self, *args: Any, **kwargs: Any) -> Any: ...


@dataclass(frozen=True)
class TaskSpec:
    """The engine-facing shape of one node's execution."""

    name: str
    body: str
    database: str | None = None
    active_role: str | None = None
    schema: str | None = None
    native_name: str | None = None
    execution_session_id: str | None = None
    #: The typed work reference the task worker acts for: ``task:<id>``.
    work: str | None = None


def native_attempt_name(run_id: str) -> str:
    """The reconciler's lookup name for one durable node attempt."""
    return f"lakespace_{uuid5(NAMESPACE_URL, f'lakespace/task-run/{run_id}').hex}"


def _dict_cursor(conn: NodeConnection) -> Any:
    """A rows-as-mappings cursor on an owner's gateway session."""
    return conn.cursor(dicts=True)


def _redact(message: str) -> str:
    """Strip anything credential-shaped from an engine error.

    The engine echoes the rejected statement, which can contain storage
    credentials after ``@stage`` rewriting. The worker must never surface those.
    """
    from app.common.sql_guard import redact_sql_credentials

    return redact_sql_credentials(message)


class DelegateExecutor:
    """Opens the owner's gateway session a node runs on."""

    def __init__(
        self,
        credentials: OwnerCredentialProvider | None,
        *,
        impersonation_user: str | None = None,
        impersonation_password: str | None = None,
        impersonation_role: str | None = None,
    ) -> None:
        if bool(impersonation_user) != bool(impersonation_password):
            raise ValueError("worker impersonation user and password must both be configured")
        if credentials is None and not impersonation_user:
            raise ValueError("task executor requires an owner credential source")
        if impersonation_role and not impersonation_user:
            raise ValueError("worker impersonation role requires a worker account")
        if impersonation_user:
            check_identifier(impersonation_user, field="worker impersonation user")
            if impersonation_user.lower() in legacy_principals.PRIVILEGED:
                raise ValueError("the task worker needs a dedicated unprivileged account")
        self._credentials = credentials
        self._impersonation_user = impersonation_user
        self._impersonation_password = impersonation_password
        self._impersonation_role = (
            check_identifier(impersonation_role, field="worker impersonation role")
            if impersonation_role
            else None
        )

    async def evaluate_when(self, expression: str, *, spec: TaskSpec, owner: str) -> bool:
        """Evaluate a node's ``WHEN`` expression on the owner's connection.

        Snowflake semantics: ``WHEN`` decides whether the node runs, not
        whether the graph succeeds. A false result skips the node and every
        node below it (design: "``WHEN`` FALSE → node dan turunannya tidak
        jalan").

        Evaluated on the owner's connection so the expression only sees data
        the owner may read. A non-boolean or failing expression is **not**
        silently treated as "no data": an error is raised so the node is
        recorded as failed rather than skipped (design §6).
        """
        async with (
            self._owner_conn(
                owner, spec.execution_session_id, role=spec.active_role or None, work=spec.work
            ) as conn,
            _dict_cursor(conn) as cur,
        ):
            try:
                await self._prepare_task_session(cur, spec)
                await cur.execute(f"SELECT ({expression}) AS lakespace_when")
                row = await cur.fetchone()
            except Exception as exc:
                raise NodeExecutionError(
                    f"WHEN evaluation failed for {spec.name!r}: {_redact(str(exc))}"
                ) from exc
        if not isinstance(row, dict) or "lakespace_when" not in row:
            raise NodeExecutionError(f"WHEN expression for {spec.name!r} did not return a value")
        return _truthy(row["lakespace_when"])

    def owner_connection(
        self, owner: str, *, role: str | None = None, work: str | None = None
    ) -> Any:
        """A verified connection that executes as ``owner`` (impersonated).

        Public for other scheduled work, such as Studio agent automations; it
        applies the same identity checks as a scheduled task.
        """
        return self._owner_conn(owner, role=role, work=work)

    def autopilot_connection(self, binding: ActingAs) -> Any:
        if not self._impersonation_user or binding.work_kind not in {
            "autopilot", "autopilot-sandbox",
        }:
            raise CredentialUnavailable("A bound Autopilot job requires the worker identity")
        return self._owner_conn(binding.owner, autopilot=binding)

    @asynccontextmanager
    async def _owner_conn(
        self,
        owner: str,
        session_id: str | None = None,
        *,
        role: str | None = None,
        work: str | None = None,
        autopilot: ActingAs | None = None,
    ) -> AsyncIterator[NodeConnection]:
        """Open a fresh, verified owner session for one task operation.

        ``role`` is the role the work records and ``work`` its typed
        reference (``task:<id>``). The task worker passes both to the engine;
        on LakeSpace a caller that names neither is refused (W5 R7).
        """
        if session_id:
            session = await session_store.get(session_id)
            if not session or session.get("username") != owner:
                raise CredentialUnavailable("The triggering session expired; sign in and run again")
            engine = current_engine()
            # The gateway signs the starter in by identity: the session's
            # own user, role and version, never a stored password.
            try:
                identity = SecurityContext.from_session(
                    {**session, "session_id": session_id}
                )
            except SecurityContextError:
                raise CredentialUnavailable(
                    "The triggering session has no active role; sign in and run again"
                ) from None
            async with engine.connect_as_caller(owner, "", identity=identity) as conn:
                yield conn
            return
        if self._impersonation_user:
            impersonation_password = self._impersonation_password
            if impersonation_password is None:
                raise CredentialUnavailable("task worker account is not configured")
            try:
                acting_as = autopilot or ActingAs(owner, role, work)
            except ServicePrincipalRefused as refused:
                raise CredentialUnavailable(str(refused)) from None
            connection = current_engine().connect_as_service_principal(
                self._impersonation_user, impersonation_password,
                purpose="task_worker_impersonation",
                role=self._impersonation_role,
                acting_as=acting_as,
            )
            try:
                conn = await connection.__aenter__()
            except ServicePrincipalRefused as refused:
                raise CredentialUnavailable(str(refused)) from None
            except Exception:
                # Connector errors can contain connection parameters. Neither
                # the public failure nor its traceback may include the secret.
                raise CredentialUnavailable("task worker account connection failed") from None
            try:
                yield conn
            finally:
                await connection.__aexit__(None, None, None)
            return

        assert self._credentials is not None
        password = await self._credentials.password_for(owner)
        async with current_engine().connect_as_caller(owner, password) as owner_session:
            del password
            yield owner_session

    async def _prepare_task_session(self, cur: Any, spec: TaskSpec) -> None:
        await self._prepare_gateway_session(cur._session, spec)

    @staticmethod
    async def _prepare_gateway_session(session: Any, spec: TaskSpec) -> None:
        """A gateway session for the task: its role checked, its database and schema selected.

        The role was fixed when the gateway signed the session in (the run's
        user, or the owner through the task worker's ``act`` claim), so it is
        verified, never switched.
        """
        from app.modules.access_control.role_activation import RoleActivationError

        if not spec.active_role:
            raise NodeExecutionError(
                f"task {spec.name!r} has no execution role; refusing service-account fallback"
            )
        try:
            await session.activate_role(spec.active_role)
        except RoleActivationError:
            raise NodeExecutionError(
                f"task execution role {spec.active_role!r} is not this run's active role"
            ) from None
        try:
            if spec.database:
                await session.select_database(spec.database)
            if spec.schema:
                await session.select_schema(spec.schema)
        except Exception as exc:
            raise NodeExecutionError(_redact(str(exc))) from None


def _truthy(value: Any) -> bool:
    """Interpret a boolean or numeric expression result."""
    if isinstance(value, bool):
        return value
    if value is None:
        return False
    if isinstance(value, (int, float)):
        return value != 0
    return str(value).strip().lower() in {"1", "true", "t", "yes"}
