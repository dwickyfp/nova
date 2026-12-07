"""Run synchronous SQL text work off the event loop when the SQL is large.

The SQL guard, script splitting and the editor's name normalization are pure
Python over the statement text. Below ``SQL_PARSE_OFFLOAD_MIN_CHARS`` the
hand-off costs more than the work, so it runs inline; above it, on a small
bounded thread pool, so one long script does not hold every other request.
"""

from __future__ import annotations

import asyncio
import contextvars
import threading
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from typing import Any

from app.core.config import settings

_pool_guard = threading.Lock()
_sql_pool: ThreadPoolExecutor | None = None


def _pool() -> ThreadPoolExecutor:
    global _sql_pool
    with _pool_guard:
        if _sql_pool is None:
            _sql_pool = ThreadPoolExecutor(
                max_workers=settings.SQL_PARSE_THREADS,
                thread_name_prefix="lakespace-sql-text",
            )
        return _sql_pool


async def run_sql_cpu(sql_length: int, func: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
    """Run ``func(*args, **kwargs)``, on a worker thread when the SQL is large.

    ``func`` runs in a copy of the caller's context: a context variable it
    *sets* is not seen by the caller.
    """
    threshold = settings.SQL_PARSE_OFFLOAD_MIN_CHARS
    if not threshold or sql_length < threshold:
        return func(*args, **kwargs)
    context = contextvars.copy_context()
    return await asyncio.get_running_loop().run_in_executor(
        _pool(), partial(context.run, partial(func, *args, **kwargs))
    )
