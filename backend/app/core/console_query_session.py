"""Keep Console engine work bound to the browser sign-in that started it."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager, suppress
from contextvars import ContextVar

from app.core.exceptions import SessionExpiredError
from app.core.redis import session_store

console_identity: ContextVar[tuple[str, str, str] | None] = ContextVar(
    "console_identity", default=None,
)


@asynccontextmanager
async def while_signed_in(
    username: str, stop: Callable[[str], Awaitable[None]],
) -> AsyncIterator[None]:
    identity = console_identity.get()
    if identity is None or identity[0] != username:
        yield
        return
    _, sid, role = identity
    if not await session_store.owned_by(sid, username):
        raise SessionExpiredError()
    caller = asyncio.current_task()
    assert caller is not None
    stopping = False

    async def watch() -> None:
        nonlocal stopping
        while True:
            await asyncio.sleep(1)
            try:
                if not await session_store.console_work_revoked(sid):
                    continue
            except Exception:
                # An unavailable sign-in store cannot authorize continued execution.
                pass
            stopping = True
            try:
                await stop(role)
            finally:
                caller.cancel()
            return

    watcher = asyncio.create_task(watch())
    try:
        yield
    except asyncio.CancelledError:
        if stopping:
            raise SessionExpiredError() from None
        raise
    finally:
        if not stopping:
            watcher.cancel()
        with suppress(asyncio.CancelledError):
            await watcher
