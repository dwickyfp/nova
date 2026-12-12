"""Durable record of tool-call consent requests (``lakespace_meta``, revision 0133).

The in-process broker (``consent.py``) joins the paused stream and the decision
request; this ledger is the authority on what was decided. Every statement runs
in an actor-bound transaction for the login that asked, and row security lets
only that login (principal, active role, security version and session) see or
change its requests.

* ``record`` persists a pending request before its card is shown.
* ``decide`` records approve/deny with a compare-and-swap from ``pending`` while
  the request is unexpired and its holder's lease is live.
* ``claim`` is the holder's single statement that lets the tool run:
  ``approved`` (or its own still-pending request) becomes ``consumed``, so a
  call executes at most once however many decisions or wakeups arrive.
* ``expire`` closes a request whose stream ended, timed out or was cancelled.

No argument, secure value or uploaded file is ever written here.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from app.core.metadata_actor import metadata_transaction
from app.core.metadata_db import MetadataConflict
from app.modules.access_control.security_context import SecurityContext

#: How long a holder's lease lasts without renewal. The holder renews it while
#: it waits; after a restart the lease lapses and the request reads as expired.
CONSENT_LEASE_SECONDS = 30.0

PENDING = "pending"
APPROVED = "approved"
DENIED = "denied"
EXPIRED = "expired"
CONSUMED = "consumed"

#: Why a decision was refused without being recorded as one.
SECURE_INPUT_ELSEWHERE = "secure_input_elsewhere"
UPLOAD_ELSEWHERE = "upload_elsewhere"

_TABLE = "lakespace_meta.assistant_tool_consents"
_COLUMNS = (
    "consent_id::text AS consent_id, tool_call_id, thread_id, run_id, principal, tool_name, "
    "classification, secure_fields, upload_required, chat_scope_offered, state, "
    "decision_scope, always_allow_read_only, refusal_reason, revision, "
    "(state='pending' AND clock_timestamp()<expires_at AND clock_timestamp()<holder_until) "
    "AS live, clock_timestamp()<expires_at AS unexpired"
)


class ConsentLedgerConflict(RuntimeError):
    """A pending request with this tool call id already exists for this login."""


@dataclass(frozen=True, slots=True)
class ConsentRequest:
    """What is recorded for one pending approval: identifiers and names only."""

    consent_id: str
    tool_call_id: str
    thread_id: str
    tool_name: str
    classification: str
    summary: str
    holder: str
    timeout_seconds: float
    run_id: str | None = None
    secure_fields: tuple[str, ...] = ()
    upload_required: bool = False
    chat_scope_offered: bool = False


@dataclass(frozen=True, slots=True)
class ConsentRecord:
    consent_id: str
    tool_call_id: str
    thread_id: str
    run_id: str | None
    principal: str
    tool_name: str
    classification: str
    secure_fields: tuple[str, ...]
    upload_required: bool
    chat_scope_offered: bool
    state: str
    decision_scope: str | None
    always_allow_read_only: bool
    refusal_reason: str | None
    revision: int
    live: bool
    unexpired: bool

    @property
    def effective_state(self) -> str:
        """The state a reader sees: a lapsed pending or unclaimed approval is expired."""
        if self.state == PENDING and not self.live:
            return EXPIRED
        if self.state == APPROVED and not self.unexpired:
            return EXPIRED
        return self.state

    @classmethod
    def from_row(cls, row: dict[str, Any]) -> ConsentRecord:
        return cls(
            consent_id=str(row["consent_id"]),
            tool_call_id=row["tool_call_id"],
            thread_id=row["thread_id"],
            run_id=row["run_id"],
            principal=row["principal"],
            tool_name=row["tool_name"],
            classification=row["classification"],
            secure_fields=tuple(row["secure_fields"] or ()),
            upload_required=bool(row["upload_required"]),
            chat_scope_offered=bool(row["chat_scope_offered"]),
            state=row["state"],
            decision_scope=row["decision_scope"],
            always_allow_read_only=bool(row["always_allow_read_only"]),
            refusal_reason=row["refusal_reason"],
            revision=int(row["revision"]),
            live=bool(row["live"]),
            unexpired=bool(row["unexpired"]),
        )


@dataclass(frozen=True, slots=True)
class DecisionOutcome:
    """``record`` after the attempt; ``applied`` when this call made the change."""

    record: ConsentRecord | None
    applied: bool


class ConsentLedgerRepository:
    """SQL for one actor-bound transaction; the service owns the transaction."""

    def __init__(self, connection: Any) -> None:
        self._connection = connection

    async def _one(self, statement: str, parameters: tuple[Any, ...]) -> ConsentRecord | None:
        cursor = await self._connection.execute(statement, parameters)
        row = await cursor.fetchone()
        return ConsentRecord.from_row(row) if row else None

    async def expire_lapsed(self, tool_call_id: str) -> None:
        """Close this login's lapsed requests for ``tool_call_id`` (a reused id after restart)."""
        await self._connection.execute(
            f"UPDATE {_TABLE} SET state='expired' WHERE tool_call_id=%s "
            "AND state IN ('pending','approved') "
            "AND (clock_timestamp()>=expires_at OR "
            "(state='pending' AND clock_timestamp()>=holder_until))",
            (tool_call_id,),
        )

    async def insert(self, request: ConsentRequest, *, lease_seconds: float) -> None:
        await self._connection.execute(
            f"INSERT INTO {_TABLE} (consent_id,tool_call_id,thread_id,run_id,tool_name,"
            "classification,summary,secure_fields,upload_required,chat_scope_offered,holder,"
            "holder_until,expires_at) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,"
            "clock_timestamp()+make_interval(secs=>%s),clock_timestamp()+make_interval(secs=>%s))",
            (
                request.consent_id, request.tool_call_id, request.thread_id, request.run_id,
                request.tool_name, request.classification, request.summary,
                list(request.secure_fields), request.upload_required,
                request.chat_scope_offered, request.holder, lease_seconds,
                request.timeout_seconds,
            ),
        )

    async def latest(self, tool_call_id: str) -> ConsentRecord | None:
        return await self._one(
            f"SELECT {_COLUMNS} FROM {_TABLE} WHERE tool_call_id=%s "
            "ORDER BY created_at DESC LIMIT 1",
            (tool_call_id,),
        )

    async def get(self, consent_id: str) -> ConsentRecord | None:
        return await self._one(
            f"SELECT {_COLUMNS} FROM {_TABLE} WHERE consent_id=%s", (consent_id,),
        )

    async def renew(self, consent_id: str, *, lease_seconds: float) -> ConsentRecord | None:
        renewed = await self._one(
            f"UPDATE {_TABLE} SET holder_until=clock_timestamp()+make_interval(secs=>%s) "
            "WHERE consent_id=%s AND state='pending' AND clock_timestamp()<expires_at "
            f"RETURNING {_COLUMNS}",
            (lease_seconds, consent_id),
        )
        return renewed or await self.get(consent_id)

    async def decide(
        self,
        tool_call_id: str,
        *,
        state: str,
        scope: str | None,
        always_allow_read_only: bool,
        consent_id: str | None,
    ) -> ConsentRecord | None:
        target = (
            "consent_id=%s" if consent_id is not None else
            f"consent_id=(SELECT consent_id FROM {_TABLE} WHERE tool_call_id=%s "
            "AND state='pending' ORDER BY created_at DESC LIMIT 1)"
        )
        return await self._one(
            f"UPDATE {_TABLE} SET state=%s, decision_scope=%s, always_allow_read_only=%s "
            f"WHERE {target} AND tool_call_id=%s AND state='pending' "
            "AND clock_timestamp()<expires_at AND clock_timestamp()<holder_until "
            f"RETURNING {_COLUMNS}",
            (
                state, scope, always_allow_read_only,
                consent_id if consent_id is not None else tool_call_id, tool_call_id,
            ),
        )

    async def close_if_lapsed(self, consent_id: str) -> ConsentRecord | None:
        return await self._one(
            f"UPDATE {_TABLE} SET state='expired' WHERE consent_id=%s "
            "AND ((state='pending' AND (clock_timestamp()>=expires_at "
            "OR clock_timestamp()>=holder_until)) "
            "OR (state='approved' AND clock_timestamp()>=expires_at)) "
            f"RETURNING {_COLUMNS}",
            (consent_id,),
        )

    async def refuse(self, consent_id: str, *, reason: str) -> ConsentRecord | None:
        return await self._one(
            f"UPDATE {_TABLE} SET refusal_reason=%s WHERE consent_id=%s AND state='pending' "
            f"RETURNING {_COLUMNS}",
            (reason, consent_id),
        )

    async def claim(self, consent_id: str) -> bool:
        cursor = await self._connection.execute(
            f"UPDATE {_TABLE} SET state='consumed' WHERE consent_id=%s "
            "AND clock_timestamp()<expires_at AND (state='approved' OR "
            "(state='pending' AND clock_timestamp()<holder_until)) RETURNING consent_id",
            (consent_id,),
        )
        return await cursor.fetchone() is not None

    async def expire(self, consent_id: str) -> None:
        await self._connection.execute(
            f"UPDATE {_TABLE} SET state='expired' WHERE consent_id=%s "
            "AND state IN ('pending','approved')",
            (consent_id,),
        )


class ConsentLedger:
    """Service boundary: one short actor-bound transaction per operation."""

    def __init__(self, *, lease_seconds: float = CONSENT_LEASE_SECONDS) -> None:
        self.lease_seconds = lease_seconds

    async def record(self, request: ConsentRequest, *, actor: SecurityContext) -> None:
        """Persist a pending request; a live request with this id is a conflict."""
        try:
            async with metadata_transaction(actor) as (connection, _):
                repository = ConsentLedgerRepository(connection)
                await repository.expire_lapsed(request.tool_call_id)
                await repository.insert(request, lease_seconds=self.lease_seconds)
        except MetadataConflict as exc:
            raise ConsentLedgerConflict(request.tool_call_id) from exc

    async def find(self, tool_call_id: str, *, actor: SecurityContext) -> ConsentRecord | None:
        """The login's latest request for ``tool_call_id``, or ``None`` (also for others')."""
        async with metadata_transaction(actor, read_only=True) as (connection, _):
            return await ConsentLedgerRepository(connection).latest(tool_call_id)

    async def observe(
        self, consent_id: str, *, actor: SecurityContext, renew: bool,
    ) -> ConsentRecord | None:
        """The holder's view of its request, renewing its lease when asked."""
        async with metadata_transaction(actor, read_only=not renew) as (connection, _):
            repository = ConsentLedgerRepository(connection)
            if renew:
                return await repository.renew(consent_id, lease_seconds=self.lease_seconds)
            return await repository.get(consent_id)

    async def decide(
        self,
        tool_call_id: str,
        *,
        actor: SecurityContext,
        approve: bool,
        scope: str | None = None,
        always_allow_read_only: bool = False,
        consent_id: str | None = None,
    ) -> DecisionOutcome:
        """Compare-and-swap ``pending`` to the answer; report the state either way."""
        state = APPROVED if approve else DENIED
        async with metadata_transaction(actor) as (connection, _):
            repository = ConsentLedgerRepository(connection)
            changed = await repository.decide(
                tool_call_id,
                state=state,
                scope=(scope or "once") if approve else None,
                always_allow_read_only=bool(always_allow_read_only and approve),
                consent_id=consent_id,
            )
            if changed is not None:
                return DecisionOutcome(changed, applied=True)
            current = (
                await repository.get(consent_id) if consent_id is not None
                else await repository.latest(tool_call_id)
            )
            if current is not None and current.effective_state == EXPIRED and (
                current.state in (PENDING, APPROVED)
            ):
                current = await repository.close_if_lapsed(current.consent_id) or current
            return DecisionOutcome(current, applied=False)

    async def refuse(
        self, tool_call_id: str, *, actor: SecurityContext, reason: str,
    ) -> ConsentRecord | None:
        """Record why a decision could not be applied here; the request stays pending."""
        async with metadata_transaction(actor) as (connection, _):
            repository = ConsentLedgerRepository(connection)
            current = await repository.latest(tool_call_id)
            if current is None or current.effective_state != PENDING:
                return current
            return await repository.refuse(current.consent_id, reason=reason) or current

    async def claim(self, consent_id: str, *, actor: SecurityContext) -> bool:
        """Mark the approval consumed; ``True`` only for the one caller that may run it."""
        async with metadata_transaction(actor) as (connection, _):
            return await ConsentLedgerRepository(connection).claim(consent_id)

    async def expire(self, consent_id: str, *, actor: SecurityContext) -> None:
        async with metadata_transaction(actor) as (connection, _):
            await ConsentLedgerRepository(connection).expire(consent_id)
