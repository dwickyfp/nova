"""``python -m app.proxy`` — run the MySQL proxy as its own process.

The embedded path (FastAPI's lifespan) and this one share
``MySQLProxyServer``; the only thing this module adds is process lifecycle:
signal handling that turns ``SIGINT``/``SIGTERM`` into a graceful shutdown so
in-flight queries finish and the port is released before the process exits.

The system connection pool is initialised here because ``QueryService`` writes
audit rows through it and reads ``@stage`` configs from it. Without it every
statement would fail on the first audit write.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import signal

from app.common.secret_keys import require_configured_secrets
from app.core.config import settings
from app.core.metadata_db import MetadataDatabase
from app.core.metadata_process import (
    close_process_metadata,
    load_runtime_settings,
    open_process_metadata,
    watch_metadata,
)
from app.core.redis import session_store
from app.observability.metrics import PROXY_EXPECTED, start_metrics_server
from app.proxy.server import MySQLProxyServer


def _engine_lifecycle():
    """The engine's administrative pool, opened and closed through the Engine Port."""
    from app.sql_frontend.engine import current_engine

    return current_engine().admin("engine_lifecycle")


logger = logging.getLogger(__name__)


async def _run() -> None:
    # Fail closed before the first connection: the proxy serves sessions signed
    # with SECRET_KEY, so a missing key must abort boot (NOVA-108).
    require_configured_secrets()
    metadata_settings = load_runtime_settings()
    # Fail closed on schema/epoch/login problems; wait only for an outage.
    metadata = await open_process_metadata("proxy", settings=metadata_settings)
    if metadata is None:  # only possible when a stop event is supplied
        return
    try:
        await _run_admitted(metadata, metadata_settings.readiness_interval_seconds)
    finally:
        await close_process_metadata(metadata, "proxy")


async def _run_admitted(metadata: MetadataDatabase, readiness_interval: float) -> None:
    await _engine_lifecycle().start()
    # Notebook and task sandboxes log in with data tokens bound to LakeSpace sessions in Redis.
    await session_store.init()
    # Train the app SQL parser's prediction caches before the first connection.
    # The LakeSpace engine analyses statements itself (W5 R11).
    from app.sql_frontend.engine import current_engine

    if not current_engine().analyzes_statements:
        from app.sql_frontend.warmup import warm_parser

        warm_parser()
    PROXY_EXPECTED.set(1)
    start_metrics_server("proxy")
    server = MySQLProxyServer()

    stop_event = asyncio.Event()

    def _request_stop() -> None:
        stop_event.set()

    loop = asyncio.get_running_loop()
    for signal_name in ("SIGINT", "SIGTERM"):
        signal_number = getattr(signal, signal_name, None)
        if signal_number is None:
            continue
        try:
            loop.add_signal_handler(signal_number, _request_stop)
        except NotImplementedError:  # pragma: no cover - Windows
            signal.signal(signal_number, lambda *_: _request_stop())

    from app.modules.query_autopilot.repository import repository
    from app.modules.query_autopilot.telemetry import collector

    telemetry_stop = asyncio.Event()
    telemetry_task = asyncio.create_task(collector.run(telemetry_stop, repository))
    readiness = asyncio.create_task(watch_metadata(
        metadata, "proxy", stop_event, interval=readiness_interval,
    ))
    await server.start()
    try:
        await stop_event.wait()
    finally:
        stop_event.set()
        await readiness
        await server.stop()
        telemetry_stop.set()
        await telemetry_task
        await session_store.close()
        await _engine_lifecycle().stop()


def main() -> None:
    logging.basicConfig(
        level=getattr(logging, settings.LOG_LEVEL.upper(), logging.INFO),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    with contextlib.suppress(KeyboardInterrupt):
        asyncio.run(_run())


if __name__ == "__main__":
    main()
