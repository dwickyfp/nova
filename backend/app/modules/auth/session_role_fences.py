"""Open sessions follow a ``REVOKE ROLE`` run in SQL on the gateway.

The gateway cannot reach the session store, so ``change_role_grant``
(metadata 0137) records each revoke that took a role away from users in
``lakespace_session_role_fences``, in the revoke's own transaction. The
outbox worker claims those events with a lease and fencing token, fences the
role epoch of every named user (``SessionStore.fence_role_change``) and
records the receipt. Each open session of those users then reports no active
role and re-reads the store as the user at its next request
(``session_roles.refresh_session``), exactly as after an app-side change whose
publication did not reach it. Delivery is at least once; the fence token is
the event's ID, so applying an event again changes nothing.

See USER_STORE.md, "Sessions and role changes", and POLICY_STORE.md, "Roles
granted in SQL (0136)".
"""

from __future__ import annotations

import asyncio
import logging
from typing import Any
from uuid import UUID, uuid4

import psycopg
from psycopg.pq import TransactionStatus
from redis.exceptions import RedisError

from app.common.metadata_actors import service_actor
from app.core.metadata_actor import metadata_transaction
from app.core.metadata_db import MetadataConflict
from app.core.redis import SessionStore

logger = logging.getLogger(__name__)

LEASE_SECONDS = 60
#: Under the lease, so a slow fence cannot outlive the claim that made it.
APPLY_SECONDS = 30
BATCH_SIZE = 16
#: A failing event is retried with backoff up to this delay, without end:
#: the fence must eventually apply.
MAX_RETRY_SECONDS = 30
_TABLE = "lakespace_meta.lakespace_session_role_fences"


class SessionRoleFenceRepository:
    """Claims, deferrals and receipts on the outbox login (forced RLS)."""

    def __init__(self, connection: psycopg.AsyncConnection[dict[str, Any]]) -> None:
        if connection.info.transaction_status != TransactionStatus.INTRANS:
            raise ValueError("Session fences require an active metadata transaction")
        self._connection = connection

    async def claim(self, holder: UUID, *, seconds: int = LEASE_SECONDS,
                    limit: int = BATCH_SIZE) -> list[dict[str, Any]]:
        if not 0 < seconds <= 300 or not 0 < limit <= 100:
            raise ValueError("Invalid session fence claim")
        cursor = await self._connection.execute(
            f"WITH due AS (SELECT id FROM {_TABLE} WHERE applied_at IS NULL "
            "AND next_attempt_at<=clock_timestamp() "
            "AND (lease_expires_at IS NULL OR lease_expires_at<=clock_timestamp()) "
            "ORDER BY next_attempt_at,created_at,id FOR UPDATE SKIP LOCKED LIMIT %s) "
            f"UPDATE {_TABLE} e SET lease_holder=%s,lease_token=lease_token+1,"
            "lease_expires_at=clock_timestamp()+%s*interval '1 second',attempt=attempt+1 "
            "FROM due WHERE e.id=due.id "
            "RETURNING e.id,e.user_names,e.lease_holder,e.lease_token,e.attempt",
            (limit, holder, seconds),
        )
        return list(await cursor.fetchall())

    async def applied(self, event: dict[str, Any]) -> None:
        """The receipt; refused (``MetadataConflict``) once the lease is lost."""
        cursor = await self._connection.execute(
            f"UPDATE {_TABLE} SET applied_at=clock_timestamp(),applied_lease_token=lease_token "
            "WHERE id=%s AND lease_holder=%s AND lease_token=%s "
            "AND lease_expires_at>clock_timestamp() AND applied_at IS NULL RETURNING id",
            (event["id"], event["lease_holder"], event["lease_token"]),
        )
        if await cursor.fetchone() is None:
            raise MetadataConflict()

    async def defer(self, event: dict[str, Any], *, delay_seconds: int) -> None:
        if not 0 <= delay_seconds <= 3600:
            raise ValueError("Invalid session fence delay")
        cursor = await self._connection.execute(
            f"UPDATE {_TABLE} SET next_attempt_at=clock_timestamp()+%s*interval '1 second',"
            "lease_holder=NULL,lease_expires_at=NULL "
            "WHERE id=%s AND lease_holder=%s AND lease_token=%s "
            "AND lease_expires_at>clock_timestamp() AND applied_at IS NULL RETURNING id",
            (delay_seconds, event["id"], event["lease_holder"], event["lease_token"]),
        )
        if await cursor.fetchone() is None:
            raise MetadataConflict()


def fence_token(event: dict[str, Any]) -> str:
    """The role epoch an event sets: the same on every delivery."""
    return f"sql:{UUID(str(event['id'])).hex}"


def retry_delay(attempt: int) -> int:
    return min(MAX_RETRY_SECONDS, 2 ** min(max(attempt, 1), 5))


class SessionRoleFences:
    """Applies committed SQL role revokes to open sessions (outbox worker)."""

    def __init__(self, client: Any) -> None:
        self.sessions = SessionStore(client)
        self.holder = uuid4()
        self.actor = service_actor("outbox")

    async def apply_batch(self, stop: asyncio.Event) -> int:
        async with metadata_transaction(self.actor) as (connection, _):
            events = await SessionRoleFenceRepository(connection).claim(self.holder)
        applied = 0
        for event in events:
            if stop.is_set():
                break  # the lease expires and another claim applies it
            token = fence_token(event)
            try:
                async with asyncio.timeout(APPLY_SECONDS):
                    for username in event["user_names"]:
                        await self.sessions.fence_role_change(username, token)
            except (RedisError, OSError, TimeoutError, RuntimeError):
                logger.warning("Session fence for a SQL role revoke deferred (attempt %s)",
                               event["attempt"])
                async with metadata_transaction(self.actor) as (connection, _):
                    try:
                        await SessionRoleFenceRepository(connection).defer(
                            event, delay_seconds=retry_delay(event["attempt"]))
                    except MetadataConflict:
                        logger.debug("Session fence deferral fenced by a newer claim")
                continue
            async with metadata_transaction(self.actor) as (connection, _):
                try:
                    await SessionRoleFenceRepository(connection).applied(event)
                except MetadataConflict:
                    # A newer claim owns the event; it applies the same fence.
                    logger.debug("Session fence receipt fenced by a newer claim")
                    continue
            applied += 1
        return applied
