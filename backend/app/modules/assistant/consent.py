"""Consent broker — bridges the SSE stream and the separate decision request.

The stream pauses on a proposed tool call; the client resolves it with
``POST /tool-calls/{id}/decision``. SSE is one-way, so the two directions are
joined here: the loop awaits a future, the decision route resolves it.

This is process-local like the rest of assistant state (E5a). A thread whose
stream has ended leaves no broker entry behind — the wait is bounded by the
loop's own budget.
"""

from __future__ import annotations

import asyncio
import threading
from dataclasses import dataclass
from typing import IO, TYPE_CHECKING, Any, TypeAlias

from app.core.exceptions import InvalidCredentialsError

if TYPE_CHECKING:
    from app.modules.assistant.human_input import HumanAnswer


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

    def __init__(self) -> None:
        self._pending: dict[str, _PendingConsent] = {}
        self._lock = threading.Lock()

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
    ) -> asyncio.Future[Decision]:
        """Register a pending decision and return the future to await.

        Raises:
            ConsentConflictError: if ``tool_call_id`` is already pending. The
                existing entry is left untouched, so its owner can still resolve
                it; the colliding caller is told to stop rather than silently
                orphaning the first stream.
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
            )
        future.add_done_callback(lambda completed: self._forget_completed(tool_call_id, completed))
        return future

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


def _set_future(future: asyncio.Future[Decision], value: Decision) -> None:
    if not future.done():
        future.set_result(value)


consent_broker = ConsentBroker()
