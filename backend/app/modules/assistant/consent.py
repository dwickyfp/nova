"""Consent broker — bridges the SSE stream and the separate decision request.

The stream pauses on a proposed tool call; the client resolves it with
``POST /tool-calls/{id}/decision``. SSE is one-way, so the two directions are
joined here: the loop awaits a future, the decision route resolves it.

Approval requests are durable (``consent_ledger``, PostgreSQL). The broker
records each one before its card is shown, the decision route records the
answer there first (compare-and-swap from ``pending``), and the process that
holds the paused turn learns of a decision either from its own future or, when
the decision reached another process, from a Redis wakeup and a PG poll. The
holder claims an approval (``consumed``) in the statement that lets the tool
run, so a call executes at most once. Secure input and uploaded files stay in
the holder's memory: a decision carrying them that reaches another process is
refused, with the reason recorded, never stored.

Human-input questions (``request=...``) and brokers built without a ledger
(unit tests) stay process-local.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import threading
from collections.abc import Callable, Coroutine
from dataclasses import dataclass, field
from typing import IO, TYPE_CHECKING, Any, Literal, Protocol, TypeAlias
from uuid import uuid4

from app.core.exceptions import InvalidCredentialsError
from app.modules.assistant.consent_ledger import (
    APPROVED,
    CONSUMED,
    DENIED,
    EXPIRED,
    PENDING,
    SECURE_INPUT_ELSEWHERE,
    UPLOAD_ELSEWHERE,
    ConsentLedgerConflict,
    ConsentRecord,
    ConsentRequest,
    DecisionOutcome,
)

if TYPE_CHECKING:
    from app.modules.access_control.security_context import SecurityContext
    from app.modules.assistant.human_input import HumanAnswer

logger = logging.getLogger(__name__)

#: How often a waiting holder reads its request when no wakeup arrives.
CONSENT_POLL_SECONDS = 2.0
#: The Redis stream that carries "a decision was recorded" (transport only).
CONSENT_WAKEUP_STREAM = "lakespace:assistant:consent:wakeup"
#: A request recorded without a tool name (an older caller) is summarised as this.
_UNNAMED_TOOL = "tool"


@dataclass(repr=False)
class ConsentApproval:
    """Approved input kept only in the paused request's in-memory future."""

    secure_input: dict[str, str] | None = None
    upload: tuple[str, IO[bytes], str] | None = None


Decision: TypeAlias = "bool | None | ConsentApproval | HumanAnswer"


def stamp(user: dict[str, Any]) -> dict[str, Any] | None:
    """The login a pending request belongs to: principal, role, version, session.

    A request cannot be answered across a login or active-role boundary.
    """
    from app.modules.access_control.security_context import SecurityContext

    try:
        security = SecurityContext.from_session(user)
    except (TypeError, ValueError):
        return None
    session_id = security.session_id
    if not isinstance(session_id, str) or not session_id.strip() or len(session_id) > 64:
        return None
    return {
        "principal": security.principal,
        "role": security.active_role,
        "version": security.security_context_version,
        "session_id": session_id,
    }


class ConsentLedgerPort(Protocol):
    """The durable store the broker records requests and decisions in."""

    lease_seconds: float

    async def record(self, request: ConsentRequest, *, actor: SecurityContext) -> None: ...

    async def find(
        self, tool_call_id: str, *, actor: SecurityContext,
    ) -> ConsentRecord | None: ...

    async def observe(
        self, consent_id: str, *, actor: SecurityContext, renew: bool,
    ) -> ConsentRecord | None: ...

    async def decide(
        self,
        tool_call_id: str,
        *,
        actor: SecurityContext,
        approve: bool,
        scope: str | None = None,
        always_allow_read_only: bool = False,
        consent_id: str | None = None,
    ) -> DecisionOutcome: ...

    async def refuse(
        self, tool_call_id: str, *, actor: SecurityContext, reason: str,
    ) -> ConsentRecord | None: ...

    async def claim(self, consent_id: str, *, actor: SecurityContext) -> bool: ...

    async def expire(self, consent_id: str, *, actor: SecurityContext) -> None: ...


class ConsentWakeupPort(Protocol):
    async def publish(self, consent_id: str) -> None: ...

    async def wait(self, timeout_seconds: float) -> bool: ...


class RedisConsentWakeups:
    """Best-effort "decision recorded" signal between web processes.

    Transport only: a lost or duplicated wakeup changes latency, never the
    outcome, because the holder always reads the request from PostgreSQL.
    """

    def __init__(self) -> None:
        self._client: Any | None = None
        self._listener: Any | None = None

    def _redis(self) -> Any:
        if self._client is None:
            import redis.asyncio as aioredis

            from app.core.config import settings

            self._client = aioredis.from_url(settings.REDIS_URL, decode_responses=True)
        return self._client

    async def publish(self, consent_id: str) -> None:
        from app.common.job_wakeups import publish_wakeup

        try:
            async with asyncio.timeout(1.0):
                await publish_wakeup(
                    self._redis(), {"consent_id": consent_id}, stream=CONSENT_WAKEUP_STREAM,
                )
        except Exception:  # noqa: BLE001 - the holder still polls PostgreSQL
            logger.debug("consent wakeup not published; the holder polls PostgreSQL")

    async def wait(self, timeout_seconds: float) -> bool:
        from app.common.job_wakeups import WakeupListener

        if self._listener is None:
            try:
                client = self._redis()
            except Exception:  # noqa: BLE001 - Redis is a latency aid only
                client = None
            self._listener = WakeupListener(client, stream=CONSENT_WAKEUP_STREAM)
        return bool(await self._listener.wait(timeout_seconds))


class ConsentExpiredError(RuntimeError):
    """The request expired (timeout, stream gone, restart) before this decision."""


class ConsentDecisionConflictError(RuntimeError):
    """A different decision was already recorded for this request."""

    def __init__(self, state: str) -> None:
        super().__init__(f"the request is already {state}")
        self.state = state


class ConsentHeldElsewhereError(RuntimeError):
    """A decision with secure input or a file reached a process without the turn."""


@dataclass(frozen=True, slots=True)
class PendingConsentView:
    """What the decision route may know about a pending request (no secrets)."""

    thread_id: str
    principal: str
    classification: str
    secure_fields: tuple[str, ...]
    upload_required: bool
    chat_scope_offered: bool
    local: bool
    run_id: str | None = None


@dataclass(frozen=True, slots=True)
class DecisionResult:
    status: Literal["approved", "denied", "cancelled"]
    applied: bool


#: Called on the holder when an approval grants more than this call:
#: ``(scope, always_allow_read_only)`` with scope ``"once"`` or ``"chat"``.
GrantHook: TypeAlias = Callable[[str, bool], None]


@dataclass
class _PendingConsent:
    future: asyncio.Future[Decision]
    loop: asyncio.AbstractEventLoop
    thread_id: str
    identity: dict[str, Any]
    classification: str = "read_only"
    secure_fields: tuple[str, ...] = ()
    upload_required: bool = False
    #: The run that asked; an answer posted for another run is refused.
    run_id: str | None = None
    #: The human-input request this entry waits on (``kind`` and its spec).
    request: dict[str, Any] | None = None
    #: What "Allow for this chat" would grant for this call (P9); empty when
    #: the call can't be scoped, so only "Allow once" applies.
    chat_scopes: frozenset[str] = frozenset()
    #: Durable state: the ledger row, the actor its statements run as, the
    #: task that records it and the wakeup that makes the holder read it.
    consent_id: str | None = None
    actor: SecurityContext | None = None
    recorded: asyncio.Task[None] | None = None
    wake: asyncio.Event = field(default_factory=asyncio.Event)
    on_grant: GrantHook | None = None


class ConsentConflictError(RuntimeError):
    """A ``tool_call_id`` was opened while an entry with that id was pending.

    ``open`` refuses a duplicate rather than overwriting the earlier entry: a
    clobbered entry orphans the first turn's future, which then hangs until the
    loop's wall-clock budget expires. The id is model-supplied and a provider
    that reuses one (or a buggy client) must fail cleanly, not silently drop a
    pending decision.
    """

    def __init__(self, tool_call_id: str) -> None:
        super().__init__(f"a consent request for tool_call_id {tool_call_id!r} is already pending")
        self.tool_call_id = tool_call_id


class ConsentBroker:
    """Per-tool-call futures, created by the loop and resolved by the router.

    The pending entry records the thread and the complete login identity:

    * ``thread_id`` binds an answer to the conversation that asked.
    * The principal, login, active role and security version must all match. A caller who
      is not the thread's owner must not be able to approve or deny someone
      else's pending call (NOVA-70: the route previously resolved on
      ``tool_call_id`` alone, which is an IDOR — the id is model-supplied and
      not a secret).
    * ``classification`` is the class the loop computed for the pending call;
      the client's view of it is never trusted (NOVA-122, spec §6.1).
    """

    def __init__(
        self,
        ledger: ConsentLedgerPort | None = None,
        *,
        wakeups: ConsentWakeupPort | None = None,
        poll_seconds: float = CONSENT_POLL_SECONDS,
        holder: str | None = None,
    ) -> None:
        self._pending: dict[str, _PendingConsent] = {}
        self._lock = threading.Lock()
        self._ledger = ledger
        self._wakeups = wakeups
        self._poll_seconds = poll_seconds
        #: This process, as recorded on the requests it holds.
        self.holder = holder or uuid4().hex
        self._listener: asyncio.Task[None] | None = None
        self._background: set[asyncio.Task[Any]] = set()

    @property
    def durable(self) -> bool:
        return self._ledger is not None

    def open(
        self,
        tool_call_id: str,
        *,
        thread_id: str,
        user: dict[str, Any],
        classification: str = "read_only",
        secure_fields: tuple[str, ...] = (),
        upload_required: bool = False,
        run_id: str | None = None,
        request: dict[str, Any] | None = None,
        chat_scopes: frozenset[str] = frozenset(),
        tool_name: str = "",
        summary: str = "",
        timeout_seconds: float = 300.0,
        on_grant: GrantHook | None = None,
    ) -> asyncio.Future[Decision]:
        """Register a pending decision and return the future to await.

        With a ledger, an approval request is recorded in PostgreSQL first and
        the returned future settles only after the outcome is durable: an
        approval resolves to the decision once this holder has claimed it, a
        request that could not be recorded or claimed resolves to ``None``.

        Raises:
            ConsentConflictError: if ``tool_call_id`` is already pending. The
                existing entry is left untouched, so its owner can still resolve
                it; the colliding caller is told to stop rather than silently
                orphaning the first stream. A conflict found in the ledger is
                raised from the returned future.
        """
        identity = stamp(user)
        if identity is None:
            raise InvalidCredentialsError("Sign in again before requesting tool approval")
        loop = asyncio.get_running_loop()
        future: asyncio.Future[Decision] = loop.create_future()
        with self._lock:
            if tool_call_id in self._pending:
                raise ConsentConflictError(tool_call_id)
            self._pending[tool_call_id] = _PendingConsent(
                future=future,
                loop=loop,
                thread_id=thread_id,
                identity=identity,
                classification=classification,
                secure_fields=secure_fields,
                upload_required=upload_required,
                run_id=run_id,
                request=request,
                chat_scopes=chat_scopes,
                on_grant=on_grant,
            )
            entry = self._pending[tool_call_id]
        future.add_done_callback(lambda completed: self._forget_completed(tool_call_id, completed))
        if self._ledger is None or request is not None:
            return future
        from app.modules.access_control.security_context import SecurityContext

        entry.actor = SecurityContext.from_session(user)
        entry.consent_id = str(uuid4())
        entry.recorded = loop.create_task(self._ledger.record(
            ConsentRequest(
                consent_id=entry.consent_id,
                tool_call_id=tool_call_id,
                thread_id=thread_id,
                run_id=run_id,
                tool_name=(tool_name or _UNNAMED_TOOL)[:128],
                classification=classification[:32] or "unknown",
                summary=(summary or f"Run {tool_name or _UNNAMED_TOOL}")[:300],
                holder=self.holder,
                timeout_seconds=timeout_seconds,
                secure_fields=secure_fields,
                upload_required=upload_required,
                chat_scope_offered=bool(chat_scopes),
            ),
            actor=entry.actor,
        ))
        settled = loop.create_task(self._settle(tool_call_id, entry))
        self._ensure_listener(loop)
        return settled

    # ── Durable settlement (holder side) ────────────────────────

    async def _settle(self, tool_call_id: str, entry: _PendingConsent) -> Decision:
        assert self._ledger is not None and entry.recorded is not None
        assert entry.consent_id is not None and entry.actor is not None
        try:
            try:
                await asyncio.shield(entry.recorded)
            except ConsentLedgerConflict:
                self._drop(tool_call_id, entry)
                raise ConsentConflictError(tool_call_id) from None
            except Exception:  # noqa: BLE001 - fail closed, never run unrecorded
                logger.warning("A tool approval request could not be recorded; it is refused")
                self._drop(tool_call_id, entry)
                return None
            decision = await self._await_decision(entry)
        except asyncio.CancelledError:
            self._drop(tool_call_id, entry)
            self._spawn(self._expire_quietly(entry))
            raise
        if decision is None:
            await self._expire_quietly(entry)
            return None
        if decision is False:
            # A local denial that did not pass through ``decide`` is recorded now.
            with contextlib.suppress(Exception):
                await self._ledger.decide(
                    tool_call_id, actor=entry.actor, approve=False, consent_id=entry.consent_id,
                )
            return False
        if decision is True or isinstance(decision, ConsentApproval):
            try:
                claimed = await self._ledger.claim(entry.consent_id, actor=entry.actor)
            except Exception:  # noqa: BLE001 - an unknown claim never runs the tool
                logger.warning("A tool approval could not be claimed; the call is cancelled")
                claimed = False
            if not claimed:
                if isinstance(decision, ConsentApproval) and decision.upload is not None:
                    with contextlib.suppress(Exception):
                        decision.upload[1].close()
                return None
            return decision
        return decision

    async def _await_decision(self, entry: _PendingConsent) -> Decision:
        """The local future's answer, or a decision another process recorded."""
        assert self._ledger is not None and entry.consent_id is not None
        assert entry.actor is not None
        loop = asyncio.get_running_loop()
        renew_every = max(self._ledger.lease_seconds / 3, self._poll_seconds)
        renewed_at = loop.time()
        while True:
            if entry.future.done():
                return _outcome(entry.future)
            waker: asyncio.Future[Any] = asyncio.ensure_future(entry.wake.wait())
            watched: set[asyncio.Future[Any]] = {entry.future, waker}
            try:
                await asyncio.wait(
                    watched, timeout=self._poll_seconds,
                    return_when=asyncio.FIRST_COMPLETED,
                )
            finally:
                waker.cancel()
            if entry.future.done():
                return _outcome(entry.future)
            entry.wake.clear()
            renew = loop.time() - renewed_at >= renew_every
            try:
                record = await self._ledger.observe(
                    entry.consent_id, actor=entry.actor, renew=renew,
                )
            except Exception:  # noqa: BLE001 - keep waiting; the loop bounds the wait
                logger.debug("consent request unreadable; retrying")
                continue
            if renew:
                renewed_at = loop.time()
            if entry.future.done():
                return _outcome(entry.future)
            if record is None:
                return None
            state = record.effective_state
            if state == APPROVED:
                if entry.on_grant is not None:
                    entry.on_grant(record.decision_scope or "once", record.always_allow_read_only)
                self._resolve_entry(entry, True)
                return True
            if state == DENIED:
                self._resolve_entry(entry, False)
                return False
            if state in (EXPIRED, CONSUMED):
                self._resolve_entry(entry, None)
                return None

    async def _expire_quietly(self, entry: _PendingConsent) -> None:
        if self._ledger is None or entry.recorded is None:
            return
        if not entry.recorded.done():
            await asyncio.wait({entry.recorded})
        if entry.recorded.cancelled() or entry.recorded.exception() is not None:
            return
        assert entry.consent_id is not None and entry.actor is not None
        try:
            await self._ledger.expire(entry.consent_id, actor=entry.actor)
        except Exception:  # noqa: BLE001 - it lapses with its lease anyway
            logger.debug("consent request not closed; its lease will lapse")

    def _drop(self, tool_call_id: str, entry: _PendingConsent) -> None:
        with self._lock:
            if self._pending.get(tool_call_id) is entry:
                self._pending.pop(tool_call_id)
        if not entry.future.done():
            entry.future.cancel()

    def _resolve_entry(self, entry: _PendingConsent, value: Decision) -> None:
        with self._lock:
            for key, pending in list(self._pending.items()):
                if pending is entry:
                    self._pending.pop(key)
        if not entry.future.done():
            entry.loop.call_soon_threadsafe(_set_future, entry.future, value)

    def _spawn(self, coroutine: Coroutine[Any, Any, None]) -> None:
        task = asyncio.ensure_future(coroutine)
        self._background.add(task)
        task.add_done_callback(self._background.discard)

    def _ensure_listener(self, loop: asyncio.AbstractEventLoop) -> None:
        if self._wakeups is None or (self._listener is not None and not self._listener.done()):
            return
        self._listener = loop.create_task(self._listen())

    async def _listen(self) -> None:
        assert self._wakeups is not None
        while True:
            with self._lock:
                waiting = [entry for entry in self._pending.values() if entry.consent_id]
            if not waiting:
                return
            try:
                woke = await self._wakeups.wait(self._poll_seconds)
            except Exception:  # noqa: BLE001 - polling continues without wakeups
                await asyncio.sleep(self._poll_seconds)
                continue
            if woke:
                with self._lock:
                    waiting = [entry for entry in self._pending.values() if entry.consent_id]
                for entry in waiting:
                    entry.loop.call_soon_threadsafe(entry.wake.set)

    # ── Decisions (route side) ─────────────────────────────────

    async def pending(
        self, tool_call_id: str, *, user: dict[str, Any],
    ) -> PendingConsentView | None:
        """The pending request this caller may decide, here or in another process."""
        identity = stamp(user)
        if identity is None:
            return None
        with self._lock:
            local = self._pending.get(tool_call_id)
        if local is not None and local.identity == identity and not local.future.done():
            return PendingConsentView(
                thread_id=local.thread_id,
                principal=local.identity["principal"],
                classification=local.classification,
                secure_fields=local.secure_fields,
                upload_required=local.upload_required,
                chat_scope_offered=bool(local.chat_scopes),
                local=True,
                run_id=local.run_id,
            )
        record = await self._find(tool_call_id, user=user)
        if record is None or record.effective_state != PENDING:
            return None
        return PendingConsentView(
            thread_id=record.thread_id,
            principal=record.principal,
            classification=record.classification,
            secure_fields=record.secure_fields,
            upload_required=record.upload_required,
            chat_scope_offered=record.chat_scope_offered,
            local=False,
            run_id=record.run_id,
        )

    async def status(self, tool_call_id: str, *, user: dict[str, Any]) -> str | None:
        """The recorded state of this caller's latest request for ``tool_call_id``."""
        identity = stamp(user)
        if identity is None:
            return None
        if self._ledger is None:
            with self._lock:
                local = self._pending.get(tool_call_id)
            if local is not None and local.identity == identity and not local.future.done():
                return PENDING
            return None
        record = await self._find(tool_call_id, user=user)
        return record.effective_state if record is not None else None

    async def _find(self, tool_call_id: str, *, user: dict[str, Any]) -> ConsentRecord | None:
        if self._ledger is None:
            return None
        from app.modules.access_control.security_context import SecurityContext

        return await self._ledger.find(tool_call_id, actor=SecurityContext.from_session(user))

    async def decide(
        self,
        tool_call_id: str,
        decision: bool | ConsentApproval,
        *,
        user: dict[str, Any],
        scope: str | None = None,
        always_allow_read_only: bool = False,
    ) -> DecisionResult | None:
        """Record an approval or denial, then apply it where the turn waits.

        ``None`` when this caller has no such request (unknown, foreign login,
        role or security version): the router answers 404 for it. A repeated
        identical decision returns the recorded state without applying it
        again; a different one raises :class:`ConsentDecisionConflictError`;
        an expired request raises :class:`ConsentExpiredError`. Secure input or
        a file reaching a process that does not hold the turn raises
        :class:`ConsentHeldElsewhereError` after the reason is recorded; the
        values themselves are never stored.
        """
        identity = stamp(user)
        if identity is None:
            return None
        approve = decision is True or isinstance(decision, ConsentApproval)
        if not approve and decision is not False:
            raise ValueError("Only an approval or a denial decides a tool call")
        scope = (scope or "once") if approve else None
        always = bool(always_allow_read_only and approve)
        with self._lock:
            local = self._pending.get(tool_call_id)
        if local is not None and (local.identity != identity or local.future.done()):
            local = None
        if self._ledger is None or (local is not None and local.consent_id is None):
            if local is None:
                return None
            if approve and local.on_grant is not None:
                local.on_grant(scope or "once", always)
            applied = self.resolve(tool_call_id, decision, user=user)
            status: Literal["approved", "denied", "cancelled"] = (
                ("approved" if approve else "denied") if applied else "cancelled"
            )
            return DecisionResult(status, applied)

        from app.modules.access_control.security_context import SecurityContext

        actor = SecurityContext.from_session(user)
        consent_id: str | None = None
        if local is not None:
            assert local.recorded is not None
            try:
                await asyncio.shield(local.recorded)
            except Exception:  # noqa: BLE001 - an unrecorded request is not decidable
                return None
            consent_id = local.consent_id
        elif isinstance(decision, ConsentApproval) and (
            decision.secure_input is not None or decision.upload is not None
        ):
            reason = UPLOAD_ELSEWHERE if decision.upload is not None else SECURE_INPUT_ELSEWHERE
            record = await self._ledger.refuse(tool_call_id, actor=actor, reason=reason)
            if record is None:
                return None
            if record.effective_state == PENDING:
                raise ConsentHeldElsewhereError(reason)
            return settled_result(record.effective_state, approve=approve)

        outcome = await self._ledger.decide(
            tool_call_id, actor=actor, approve=approve, scope=scope,
            always_allow_read_only=always, consent_id=consent_id,
        )
        if outcome.record is None:
            return None
        if not outcome.applied:
            return settled_result(outcome.record.effective_state, approve=approve)
        if local is not None:
            if approve and local.on_grant is not None:
                local.on_grant(scope or "once", always)
            if not self.resolve(tool_call_id, decision, user=user):
                # The turn stopped meanwhile; the holder closes the request.
                return DecisionResult("cancelled", applied=True)
        elif self._wakeups is not None:
            await self._wakeups.publish(outcome.record.consent_id)
        return DecisionResult("approved" if approve else "denied", applied=True)

    def _forget_completed(
        self, tool_call_id: str, future: asyncio.Future[Decision]
    ) -> None:
        with self._lock:
            pending = self._pending.get(tool_call_id)
            if pending is not None and pending.future is future:
                self._pending.pop(tool_call_id)

    def owner_of(self, tool_call_id: str, *, user: dict[str, Any]) -> tuple[str, str] | None:
        """``(thread_id, user_name)`` of a still-pending call, or ``None``."""
        with self._lock:
            pending = self._pending.get(tool_call_id)
        if pending is None or pending.identity != stamp(user):
            return None
        return pending.thread_id, pending.identity["principal"]

    def request_for(
        self, request_id: str, *, user: dict[str, Any], run_id: str, thread_id: str,
    ) -> dict[str, Any] | None:
        """The pending request ``request_id`` when this caller may answer it.

        The caller's login, principal, active role and security-context version
        must be the ones that opened it, and the run and conversation must match.
        Anything else is ``None`` — indistinguishable from no request at all.
        """
        with self._lock:
            pending = self._pending.get(request_id)
        if (
            pending is None
            or pending.future.done()
            or pending.identity != stamp(user)
            or pending.run_id != run_id
            or pending.thread_id != thread_id
        ):
            return None
        if pending.request is not None:
            return pending.request
        return {"kind": "approval", "classification": pending.classification}

    def classification_of(self, tool_call_id: str) -> str | None:
        """The classification of a still-pending call, or ``None``."""
        with self._lock:
            pending = self._pending.get(tool_call_id)
        return pending.classification if pending is not None else None

    def chat_scopes_of(self, tool_call_id: str) -> frozenset[str]:
        """What "Allow for this chat" grants for a still-pending call."""
        with self._lock:
            pending = self._pending.get(tool_call_id)
        return pending.chat_scopes if pending is not None else frozenset()

    def secure_fields_of(self, tool_call_id: str) -> tuple[str, ...] | None:
        with self._lock:
            pending = self._pending.get(tool_call_id)
        return pending.secure_fields if pending is not None else None

    def upload_required_of(self, tool_call_id: str) -> bool:
        with self._lock:
            pending = self._pending.get(tool_call_id)
        return bool(pending and pending.upload_required)

    def thread_for(self, tool_call_id: str, *, user: dict[str, Any]) -> str | None:
        """The conversation that owns a still-pending call, if any."""
        owner = self.owner_of(tool_call_id, user=user)
        return owner[0] if owner is not None else None

    def resolve(
        self,
        tool_call_id: str,
        allowed: Decision,
        *,
        user: dict[str, Any],
    ) -> bool:
        """Resolve a pending decision only within its original login and security context.

        Returns ``False`` when nothing was waiting **or** the caller is not the
        owner. A foreign caller does not consume the entry: it is left for the
        real owner to resolve. The router turns ``False`` into a 404, matching
        the module's rule that a foreign id must not leak existence.
        """
        with self._lock:
            pending = self._pending.get(tool_call_id)
            if pending is None or pending.identity != stamp(user):
                return False
            self._pending.pop(tool_call_id, None)
        if pending.future.done():
            return False
        pending.loop.call_soon_threadsafe(_set_future, pending.future, allowed)
        return True

    def cancel_all(self) -> None:
        """Resolve every waiter with ``None`` (client gone / shutdown)."""
        with self._lock:
            pending = list(self._pending.items())
            self._pending.clear()
        for _, entry in pending:
            if not entry.future.done():
                entry.loop.call_soon_threadsafe(_set_future, entry.future, None)

    def clear(self) -> None:
        """Test helper."""
        with self._lock:
            self._pending.clear()


def settled_result(state: str, *, approve: bool) -> DecisionResult:
    """A repeated decision on a request that is no longer pending.

    The same answer returns the recorded state (``consumed`` is an approval
    that ran); a different answer, or an expired request, is refused.
    """
    if state == EXPIRED:
        raise ConsentExpiredError("the request expired")
    if approve and state in (APPROVED, CONSUMED):
        return DecisionResult("approved", applied=False)
    if not approve and state == DENIED:
        return DecisionResult("denied", applied=False)
    raise ConsentDecisionConflictError(state)


def _outcome(future: asyncio.Future[Decision]) -> Decision:
    if future.cancelled():
        return None
    return future.result()


def _set_future(future: asyncio.Future[Decision], value: Decision) -> None:
    if not future.done():
        future.set_result(value)


def _durable_broker() -> ConsentBroker:
    from app.modules.assistant.consent_ledger import ConsentLedger

    return ConsentBroker(ConsentLedger(), wakeups=RedisConsentWakeups())


consent_broker = _durable_broker()
