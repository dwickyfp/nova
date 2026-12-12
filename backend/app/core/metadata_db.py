"""Transactional PostgreSQL access for LakeSpace's control plane.

Repositories receive a connection only inside an actor-bound transaction. This
module does not initialize schemas or retry transactions with uncertain outcomes.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import re
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from math import isfinite
from typing import Any

import psycopg
from psycopg.conninfo import conninfo_to_dict
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool, PoolClosed, PoolTimeout, TooManyRequests

from app.core.exceptions import LakeSpaceException
from app.core.metadata_logging import logging_is_private
from app.core.metadata_schema import (
    SchemaManifestError,
    SchemaMigration,
    load_migrations,
    metadata_database,
    verify_applied_migrations,
)
from app.modules.access_control.security_context import SecurityContext

# Operators take the exclusive transaction lock before changing schema or
# epoch. Application transactions hold the shared lock through their last read.
METADATA_DEPLOYMENT_LOCK = 0x4E4F56414D455441
logger = logging.getLogger(__name__)

# PostgreSQL text cannot hold NUL, and jsonb refuses the escaped ``\u0000``
# (SQLSTATE 22P05). A lone UTF-16 surrogate cannot be encoded as UTF-8 at all.
_UNSTORABLE = re.compile("[\x00\ud800-\udfff]")


def storable_text(value: Any) -> Any:
    """Replace characters PostgreSQL text and jsonb cannot store with U+FFFD.

    Recurses through dict keys and values, lists and tuples; other values pass
    through unchanged. Call it on generated content (agent replies, tool output,
    run frames) before writing it, so one stray character from a data source or
    a model cannot cost the whole write. It is not a validator: identifiers and
    credentials must still reject NUL instead of being rewritten.
    """
    if isinstance(value, str):
        return _UNSTORABLE.sub("\ufffd", value)
    if isinstance(value, dict):
        return {storable_text(key): storable_text(item) for key, item in value.items()}
    if isinstance(value, list | tuple):
        return [storable_text(item) for item in value]
    return value


def _log_database_failure(category: str, error: BaseException) -> None:
    state = getattr(error, "sqlstate", None)
    if not isinstance(state, str) or len(state) != 5 or any(
        char not in "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ" for char in state
    ):
        state = "unknown"
    logger.warning("Metadata transaction failed: category=%s sqlstate=%s", category, state)


class MetadataConflict(LakeSpaceException):
    def __init__(self) -> None:
        super().__init__("Metadata changed concurrently; reload and try again", status_code=409)


class MetadataUnavailable(LakeSpaceException):
    def __init__(self) -> None:
        super().__init__("Metadata service is unavailable", status_code=503)


class MetadataOutcomeUnknown(LakeSpaceException):
    def __init__(self) -> None:
        super().__init__("Metadata outcome requires reconciliation before retry", status_code=503)


class MetadataSchemaMismatch(LakeSpaceException):
    def __init__(self) -> None:
        super().__init__("Metadata schema or epoch does not match this deployment", status_code=503)


class MetadataPermissionDenied(LakeSpaceException):
    def __init__(self) -> None:
        super().__init__("Metadata operation is not authorized", status_code=403)


class MetadataTimeout(MetadataUnavailable):
    def __init__(self) -> None:
        LakeSpaceException.__init__(
            self, "Metadata operation exceeded its deadline", status_code=503
        )


class MetadataIntegrityViolation(LakeSpaceException):
    def __init__(self) -> None:
        super().__init__("Metadata operation violates a record constraint", status_code=409)


class MetadataReadOnlyMaintenance(LakeSpaceException):
    def __init__(self) -> None:
        super().__init__("Metadata writes are paused for maintenance", status_code=503)


class MetadataOperationFailed(LakeSpaceException):
    def __init__(self) -> None:
        super().__init__("Metadata operation failed", status_code=500)


@dataclass(frozen=True, slots=True)
class MetadataPoolConfig:
    dsn: str = field(repr=False)
    max_size: int = 10
    max_waiting: int = 40
    acquire_timeout: float = 5
    statement_timeout_ms: int = 15000
    lock_timeout_ms: int = 3000
    idle_transaction_timeout_ms: int = 30000

    def __post_init__(self) -> None:
        try:
            parameters = conninfo_to_dict(self.dsn)
        except psycopg.Error:
            raise ValueError("Invalid metadata connection configuration") from None
        if parameters.get("sslmode") != "verify-full":
            raise ValueError("Metadata connections require sslmode=verify-full")
        hostname = parameters.get("host")
        if not isinstance(hostname, str) or any(
            not host or host.startswith(("/", "@")) for host in hostname.split(",")
        ):
            raise ValueError("Metadata connections require an explicit TLS hostname")
        if parameters.get("dbname") != metadata_database():
            raise ValueError("Metadata connections must select the metadata database")
        budgets = (
            self.max_size,
            self.max_waiting,
            self.acquire_timeout,
            self.statement_timeout_ms,
            self.lock_timeout_ms,
            self.idle_transaction_timeout_ms,
        )
        if any(not isfinite(value) or value <= 0 for value in budgets):
            raise ValueError("Metadata pool and transaction budgets must be positive and finite")


class MetadataDatabase:
    def __init__(self, config: MetadataPoolConfig) -> None:
        self._config = config
        self._pool = self._new_pool()
        # Replaces a pool left with no connections after an outage (D1).
        self._recovery: asyncio.Task[None] | None = None
        self._last_recovery = float("-inf")
        self._ready = False
        self._schema_version: int | None = None
        self._metadata_epoch: str | None = None

    def _new_pool(self) -> AsyncConnectionPool[psycopg.AsyncConnection[dict[str, Any]]]:
        config = self._config
        return AsyncConnectionPool(
            config.dsn,
            open=False,
            min_size=1,
            max_size=config.max_size,
            timeout=config.acquire_timeout,
            max_waiting=config.max_waiting,
            name="lakespace-metadata",
            reconnect_timeout=config.acquire_timeout,
            check=AsyncConnectionPool.check_connection,
            kwargs={
                "autocommit": True,
                "prepare_threshold": None,
                "row_factory": dict_row,
                "connect_timeout": max(1, int(config.acquire_timeout)),
                "options": (
                    f"-c statement_timeout={config.statement_timeout_ms} "
                    f"-c lock_timeout={config.lock_timeout_ms} "
                    "-c idle_in_transaction_session_timeout="
                    f"{config.idle_transaction_timeout_ms} "
                    "-c synchronous_commit=on -c timezone=UTC"
                ),
            },
        )

    async def open(self, *, schema_version: int, metadata_epoch: str) -> None:
        """Admit this process only after an explicit migrator published its epoch."""
        if schema_version < 1 or not metadata_epoch:
            raise MetadataSchemaMismatch()
        self._ready = False
        try:
            migrations = load_migrations()
            if schema_version != len(migrations):
                raise MetadataSchemaMismatch()
            await self._pool.open(wait=True, timeout=self._config.acquire_timeout)
            await self._admit(self._pool, schema_version, metadata_epoch, migrations)
            self._schema_version = schema_version
            self._metadata_epoch = metadata_epoch
            self._ready = True
        except SchemaManifestError:
            await self._pool.close()
            raise MetadataSchemaMismatch() from None
        except (TimeoutError, psycopg.errors.QueryCanceled, psycopg.errors.LockNotAvailable):
            await self._pool.close()
            raise MetadataTimeout() from None
        except (psycopg.Error, PoolTimeout):
            await self._pool.close()
            raise MetadataUnavailable() from None
        except BaseException:
            await self._pool.close()
            raise

    async def _admit(
        self,
        pool: AsyncConnectionPool[psycopg.AsyncConnection[dict[str, Any]]],
        schema_version: int,
        metadata_epoch: str,
        migrations: tuple[SchemaMigration, ...],
    ) -> None:
        """Check the server, this login's privileges and the published epoch."""
        # Transaction poolers can ignore startup timeout options. Bound the
        # entire validation, including waits on the migration ledger.
        async with (
            asyncio.timeout(self._config.acquire_timeout),
            pool.connection() as conn,
        ):
            if conn.info.server_version // 10000 != 17:
                raise MetadataSchemaMismatch()
            if not await logging_is_private(conn):
                raise MetadataSchemaMismatch()
            cursor = await conn.execute(
                "SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication "
                "FROM pg_catalog.pg_roles WHERE rolname = current_user"
            )
            privileges = await cursor.fetchone()
            if not privileges or any(privileges.values()):
                raise MetadataSchemaMismatch()
            cursor = await conn.execute(
                "SELECT has_database_privilege(current_user, current_database(), 'CREATE') "
                "OR EXISTS(SELECT 1 FROM pg_catalog.pg_roles r WHERE "
                "(r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole "
                "OR r.rolreplication OR r.rolname IN "
                "('pg_read_all_data', 'pg_write_all_data', 'pg_read_server_files', "
                "'pg_write_server_files', 'pg_execute_server_program', 'pg_signal_backend')) "
                "AND pg_has_role(current_user, r.oid, 'MEMBER')) AS unsafe_membership"
            )
            membership = await cursor.fetchone()
            if not membership or membership["unsafe_membership"]:
                raise MetadataSchemaMismatch()
            cursor = await conn.execute(
                "SELECT pg_has_role(current_user, n.nspowner, 'MEMBER') "
                "OR has_schema_privilege(current_user, n.oid, 'CREATE') AS owns_schema "
                "FROM pg_catalog.pg_namespace n WHERE n.nspname = 'lakespace_meta'"
            )
            owner = await cursor.fetchone()
            if not owner or owner["owns_schema"]:
                raise MetadataSchemaMismatch()
            cursor = await conn.execute(
                "SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_class c "
                "JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace "
                "WHERE n.nspname = 'lakespace_meta' "
                "AND pg_has_role(current_user, c.relowner, 'MEMBER')) "
                "OR EXISTS(SELECT 1 FROM pg_catalog.pg_database "
                "WHERE datname = current_database() "
                "AND pg_has_role(current_user, datdba, 'MEMBER')) AS owns_objects"
            )
            ownership = await cursor.fetchone()
            if not ownership or ownership["owns_objects"]:
                raise MetadataSchemaMismatch()
            cursor = await conn.execute(
                "SELECT version, name, checksum FROM lakespace_meta.schema_migrations "
                "ORDER BY version"
            )
            applied = await cursor.fetchall()
            if verify_applied_migrations(migrations, applied) != schema_version:
                raise MetadataSchemaMismatch()
            cursor = await conn.execute(
                "SELECT schema_version, metadata_epoch FROM lakespace_meta.deployment_state "
                "WHERE singleton = TRUE"
            )
            state = await cursor.fetchone()
            if (
                not state
                or state["schema_version"] != schema_version
                or str(state["metadata_epoch"]) != metadata_epoch
            ):
                raise MetadataSchemaMismatch()

    async def close(self) -> None:
        self._ready = False
        if self._recovery is not None:
            self._recovery.cancel()
            with contextlib.suppress(BaseException):
                await self._recovery
            self._recovery = None
        await self._pool.close()

    def _recover_if_empty(self) -> None:
        """Start replacing the pool when it holds no connection at all.

        After PostgreSQL is unreachable for longer than ``reconnect_timeout``,
        psycopg_pool gives up its connections and keeps the requests that
        timed out in its waiting queue, so every later request is refused
        (``TooManyRequests``) and the pool never grows again, even once
        PostgreSQL is back. A fresh pool, admitted with the startup checks,
        replaces it; until then requests fail as unavailable. At most one
        attempt runs at a time, one per ``acquire_timeout``.
        """
        if not self._ready or (self._recovery is not None and not self._recovery.done()):
            return
        if self._pool.get_stats().get("pool_size", 0) > 0:
            return
        now = time.monotonic()
        if now - self._last_recovery < self._config.acquire_timeout:
            return
        self._last_recovery = now
        self._recovery = asyncio.get_running_loop().create_task(
            self._replace_pool(), name="lakespace-metadata-recovery"
        )

    async def _replace_pool(self) -> None:
        schema_version, metadata_epoch = self._schema_version, self._metadata_epoch
        if schema_version is None or metadata_epoch is None:
            return
        pool = self._new_pool()
        try:
            await pool.open(wait=True, timeout=self._config.acquire_timeout)
            await self._admit(pool, schema_version, metadata_epoch, load_migrations())
        except MetadataSchemaMismatch:
            await pool.close()
            # The epoch or login changed while PostgreSQL was away: this
            # process may no longer serve. Readiness reports it.
            logger.error("Metadata pool not replaced: the deployment no longer matches")
            self._ready = False
            return
        except (Exception, asyncio.CancelledError) as exc:
            await pool.close()
            _log_database_failure("unavailable", exc)
            if isinstance(exc, asyncio.CancelledError):
                raise
            return
        old, self._pool = self._pool, pool
        logger.warning("Metadata pool replaced after it lost every connection")
        with contextlib.suppress(Exception):
            await old.close(timeout=1)

    async def probe(self) -> bool:
        """Confirm this process can still serve its epoch; return whether writes are paused.

        Readiness only: it reads deployment state without an actor and never
        changes it. Raises the same redacted categories as a transaction.
        """
        if not self._ready:
            raise MetadataUnavailable()
        try:
            async with (
                asyncio.timeout(self._config.acquire_timeout),
                self._pool.connection() as conn,
            ):
                cursor = await conn.execute(
                    "SELECT schema_version, metadata_epoch, maintenance "
                    "FROM lakespace_meta.deployment_state WHERE singleton = TRUE"
                )
                state = await cursor.fetchone()
        except (TimeoutError, PoolTimeout, psycopg.errors.QueryCanceled) as exc:
            _log_database_failure("timeout", exc)
            self._recover_if_empty()
            raise MetadataTimeout() from None
        except (psycopg.Error, PoolClosed, TooManyRequests) as exc:
            _log_database_failure("unavailable", exc)
            self._recover_if_empty()
            raise MetadataUnavailable() from None
        if (
            not state
            or state["schema_version"] != self._schema_version
            or str(state["metadata_epoch"]) != self._metadata_epoch
        ):
            raise MetadataSchemaMismatch()
        return bool(state["maintenance"])

    @asynccontextmanager
    async def transaction(
        self,
        actor: SecurityContext,
        *,
        read_only: bool = False,
        request_id: str = "",
    ) -> AsyncIterator[psycopg.AsyncConnection[dict[str, Any]]]:
        if not isinstance(actor, SecurityContext):
            raise ValueError("An explicit metadata actor is required")
        session_id = actor.session_id
        if session_id is not None and (
            not isinstance(session_id, str)
            or not session_id.strip()
            or len(session_id) > 64
            or "\0" in session_id
        ):
            raise ValueError("Invalid metadata login context")
        if not self._ready:
            raise MetadataUnavailable()
        try:
            async with self._pool.connection() as conn, conn.transaction():
                if read_only:
                    await conn.execute("SET TRANSACTION READ ONLY")
                # A transaction pooler can select a different backend after
                # readiness. Check before sending any actor or domain values.
                if not await logging_is_private(conn):
                    raise MetadataSchemaMismatch()
                await conn.execute(
                    "SELECT set_config('lakespace.principal', %s, true), "
                    "set_config('lakespace.active_role', %s, true), "
                    "set_config('lakespace.security_context_version', %s, true), "
                    "set_config('lakespace.principal_type', %s, true), "
                    "set_config('lakespace.session_id', %s, true), "
                    "set_config('lakespace.request_id', %s, true), "
                    "set_config('lakespace.service_identity', current_user, true), "
                    "set_config('synchronous_commit', 'on', true), "
                    "set_config('TimeZone', 'UTC', true), "
                    "set_config('statement_timeout', %s, true), "
                    "set_config('lock_timeout', %s, true), "
                    "set_config('idle_in_transaction_session_timeout', %s, true)",
                    (
                        actor.principal,
                        actor.active_role,
                        str(actor.security_context_version),
                        actor.principal_type,
                        session_id or "",
                        request_id,
                        str(self._config.statement_timeout_ms),
                        str(self._config.lock_timeout_ms),
                        str(self._config.idle_transaction_timeout_ms),
                    ),
                )
                await conn.execute(
                    "SELECT pg_advisory_xact_lock_shared(%s)", (METADATA_DEPLOYMENT_LOCK,)
                )
                cursor = await conn.execute(
                    "SELECT schema_version, metadata_epoch, maintenance "
                    "FROM lakespace_meta.deployment_state WHERE singleton = TRUE"
                )
                state = await cursor.fetchone()
                if (
                    not state
                    or state["schema_version"] != self._schema_version
                    or str(state["metadata_epoch"]) != self._metadata_epoch
                ):
                    raise MetadataSchemaMismatch()
                if not read_only and state["maintenance"]:
                    raise MetadataReadOnlyMaintenance()
                yield conn
        except (
            psycopg.errors.UniqueViolation,
            psycopg.errors.SerializationFailure,
            psycopg.errors.DeadlockDetected,
        ) as exc:
            _log_database_failure("conflict", exc)
            raise MetadataConflict() from None
        except (PoolTimeout, psycopg.errors.QueryCanceled, psycopg.errors.LockNotAvailable) as exc:
            _log_database_failure("timeout", exc)
            if isinstance(exc, PoolTimeout):
                self._recover_if_empty()
            raise MetadataTimeout() from None
        except (TooManyRequests, PoolClosed) as exc:
            _log_database_failure("unavailable", exc)
            self._recover_if_empty()
            raise MetadataUnavailable() from None
        except psycopg.OperationalError as exc:
            _log_database_failure("outcome_unknown", exc)
            # A connection lost during COMMIT cannot be retried without a receipt.
            raise MetadataOutcomeUnknown() from None
        except psycopg.errors.InsufficientPrivilege as exc:
            _log_database_failure("permission", exc)
            raise MetadataPermissionDenied() from None
        except psycopg.errors.ReadOnlySqlTransaction as exc:
            _log_database_failure("read_only", exc)
            raise MetadataReadOnlyMaintenance() from None
        except psycopg.IntegrityError as exc:
            _log_database_failure("integrity", exc)
            raise MetadataIntegrityViolation() from None
        except psycopg.Error as exc:
            _log_database_failure("sql_error", exc)
            # Driver diagnostics can contain bind values; expose only the category.
            raise MetadataOperationFailed() from None
