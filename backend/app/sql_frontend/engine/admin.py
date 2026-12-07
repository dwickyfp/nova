"""The Engine Port's administration interface (ADR-001 S4, owner decision 2026-11-30).

Administration is separate from caller and service-principal sessions and is
explicitly privileged: it runs as the engine's administrative account, for
engine administration and LakeSpace system metadata, never for a caller's data
access. Every use names a purpose from ``ADMIN_PURPOSES``; an unknown purpose
is refused before any connection is opened. Every use is counted per purpose
and operation (``lakespace_engine_admin_uses_total``) and logged at debug level
without SQL text, which can carry credentials. State-changing access
administration and migration-target statements also write a persistent
``audit_log`` row through ``change``; reads do not.

StarRocks is the only implementation: the LakeSpace engine delegates
administration to it while ``NOVA_SYSTEM`` stays on StarRocks. Each method
delegates to the code that already owned the behavior, so routing a caller
through this interface changes no SQL, pool, connection option or error.
"""

from __future__ import annotations

import logging
from contextlib import AbstractAsyncContextManager
from typing import Any

from prometheus_client import Counter

from app import mysql_driver_guard  # noqa: F401 - refuse mapping parameters

logger = logging.getLogger(__name__)

#: Why LakeSpace administers the engine. A new purpose is a reviewed change here.
ADMIN_PURPOSES = frozenset({
    "engine_lifecycle",        # system pool start and stop, readiness, global time zone
    "capability_detection",    # engine version and run mode
    "system_metadata",         # LakeSpace system metadata kept in the engine (NOVA_SYSTEM)
    "catalog_metadata",        # descriptive catalog metadata, filtered for the caller elsewhere
    "engine_monitoring",       # cluster, query and load monitoring
    "access_administration",   # users, roles, grants and privileges
    "object_lifecycle",        # routine loads, streams, tasks, functions
    "query_administration",    # system statements issued by the query owner
    "ai_functions",            # AI_* function setup
    "migration_target",        # schema migration into this engine
    "metadata_export",         # the metadata export command-line tool
})

#: Purposes whose state-changing statements write a persistent audit row, and
#: the event type each row uses (owner decision, 2026-11-30). Reads are counted
#: only.
AUDITED_PURPOSES = {
    "access_administration": "security_admin",
    "migration_target": "migration",
}

ENGINE_ADMIN_USES = Counter(
    "lakespace_engine_admin_uses_total",
    "Uses of the Engine Port administration interface.",
    ("purpose", "operation"),
)


class StarRocksAdmin:
    """Administration of the StarRocks engine for one stated purpose."""

    __slots__ = ("_purpose",)

    def __init__(self, purpose: str) -> None:
        if purpose not in ADMIN_PURPOSES:
            raise ValueError(f"Unknown engine administration purpose: {purpose!r}")
        self._purpose = purpose

    @property
    def purpose(self) -> str:
        return self._purpose

    def _record(self, operation: str) -> None:
        ENGINE_ADMIN_USES.labels(self._purpose, operation).inc()
        logger.debug("engine administration: %s %s", self._purpose, operation)

    def connection(self) -> AbstractAsyncContextManager[Any]:
        """A pooled administrative session (``StarRocksConnectionFactory.system_conn``)."""
        from app.core.database import db

        self._record("connection")
        return db.system_conn()

    async def execute(self, sql: str, params: list | tuple | None = None) -> dict:
        """One administrative statement (``StarRocksConnectionFactory.execute_system``).

        For reads and lifecycle statements. A state-changing statement whose
        purpose is audited goes through ``change``.
        """
        self._record("execute")
        return await self._execute(sql, params)

    async def change(
        self, sql: str, *, action: str, object_type: str, object_name: str,
        params: list | tuple | None = None,
    ) -> dict:
        """One state-changing administrative statement, audited when its purpose is.

        ``access_administration`` and ``migration_target`` changes write one
        ``audit_log`` row each, under the request's bound actor, with the
        declared action and object but never the SQL text (it can carry a
        password). The row records ERROR, with only the error type, when the
        statement fails. An audit write that fails after the change is logged
        and does not turn a completed change into a reported failure.
        """
        self._record("change")
        try:
            result = await self._execute(sql, params)
        except Exception as error:
            await self._audit(action, object_type, object_name, "ERROR", type(error).__name__)
            raise
        await self._audit(action, object_type, object_name, "SUCCESS", None)
        return result

    async def _execute(self, sql: str, params: list | tuple | None) -> dict:
        from app.core.database import db

        if params is None:  # the call shape the owners used before
            return await db.execute_system(sql)
        return await db.execute_system(sql, params)

    async def _audit(
        self, action: str, object_type: str, object_name: str, status: str, error: str | None
    ) -> None:
        event_type = AUDITED_PURPOSES.get(self._purpose)
        if event_type is None:
            return
        from app.common.audit import write_audit_log
        from app.core.metadata_actor import bound_actor

        actor = bound_actor()
        try:
            await write_audit_log(
                event_type=event_type,
                user_name=actor.principal if actor is not None else "root",
                action=action,
                object_type=object_type,
                object_name=object_name,
                status=status,
                error_message=error,
                active_role=actor.active_role if actor is not None else None,
                session_id=actor.session_id if actor is not None else None,
                security_context_version=(
                    actor.security_context_version if actor is not None else None
                ),
            )
        except Exception as audit_error:  # the change already happened
            logger.error(
                "engine administration audit failed: %s %s (%s)",
                self._purpose, action, type(audit_error).__name__,
            )

    async def open_root_connection(self, **options: Any) -> Any:
        """A dedicated administrative connection with the owner's own options.

        For owners that need a connection outside the pool (their own timeout,
        a long DDL session, a command-line tool). The caller closes it.
        """
        import asyncmy  # type: ignore[import-untyped]

        from app.core.config import settings

        self._record("root_connection")
        return await asyncmy.connect(
            host=settings.STARROCKS_HOST,
            port=settings.STARROCKS_FE_MYSQL_PORT,
            user=settings.STARROCKS_ROOT_USER,
            password=settings.STARROCKS_ROOT_PASSWORD,
            **options,
        )

    async def start(self) -> None:
        """Open the administrative pool and nothing else."""
        from app.core.database import db

        self._record("start")
        await db.init_system_pool()

    async def session_time_zone(self) -> str | None:
        result = await self.execute("SELECT @@time_zone AS time_zone")
        value = result["rows"][0][0] if result["rows"] else None
        return str(value) if value else None

    async def apply_global_time_zone(self) -> None:
        from app.core.database import db

        self._record("global_time_zone")
        await db.apply_global_time_zone()

    async def stop(self) -> None:
        from app.core.database import db

        self._record("stop")
        await db.close_system_pool()

    def __repr__(self) -> str:
        return f"StarRocksAdmin(purpose={self._purpose!r})"

