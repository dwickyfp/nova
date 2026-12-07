"""Unit coverage for LakeSpace runtime service health signals."""

from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock

from app.core.config import settings
from app.modules.access_control.security_context import SecurityContext
from app.modules.monitoring.runtime_health import RuntimeHealthProbe
from app.modules.task_orchestration.process_health import WorkerProcessHeartbeat


class FakeRedis:
    def __init__(
        self,
        *,
        ping: bool = True,
        workers: int = 1,
    ) -> None:
        self.ping_result = ping
        self.workers = workers
        self.closed = False
        self.zadds: list[tuple[str, dict[str, float]]] = []
        self.zremranges: list[tuple[str, object, float]] = []
        self.zrems: list[tuple[str, str]] = []

    async def ping(self) -> bool:
        return self.ping_result

    async def zcount(self, key: str, minimum: float, maximum: str) -> int:
        assert key == settings.WORKER_REGISTRY_KEY
        assert maximum == "+inf"
        assert minimum > 0
        return self.workers

    async def zadd(self, key: str, values: dict[str, float]) -> None:
        self.zadds.append((key, values))

    async def zremrangebyscore(self, key: str, minimum: object, maximum: float) -> None:
        self.zremranges.append((key, minimum, maximum))

    async def zrem(self, key: str, member: str) -> None:
        self.zrems.append((key, member))

    async def aclose(self) -> None:
        self.closed = True


ACTOR = SecurityContext(principal="admin", active_role="ACCOUNTADMIN")


def _probe(
    client: FakeRedis, *, leader=True, error=None, serving=True, gateway_error=None,
) -> RuntimeHealthProbe:
    return RuntimeHealthProbe(
        client_factory=lambda *_args, **_kwargs: client,
        clock=lambda: 1_800_000_000.0,
        scheduler_probe=AsyncMock(return_value=leader, side_effect=error),
        gateway_probe=AsyncMock(return_value=serving, side_effect=gateway_error),
    )


class TestRuntimeHealthProbe:
    async def test_reports_all_services_healthy_from_live_signals(self):
        client = FakeRedis(workers=2)

        result = await _probe(client).collect(ACTOR)

        assert result.gateway.status == "healthy"
        assert result.redis.status == "healthy"
        assert result.scheduler.status == "healthy"
        assert result.worker.status == "healthy"
        assert result.worker.instances == 2
        assert client.closed is True

    async def test_missing_process_signals_are_unhealthy(self):
        result = await _probe(FakeRedis(workers=0), leader=False).collect(ACTOR)

        assert result.redis.status == "healthy"
        assert result.scheduler.status == "unhealthy"
        assert result.worker.status == "unhealthy"
        assert result.worker.instances == 0

    async def test_redis_failure_does_not_hide_the_pg_lease(self):
        result = await _probe(FakeRedis(ping=False)).collect(ACTOR)

        assert result.redis.status == "unhealthy"
        assert result.scheduler.status == "healthy"
        assert result.worker.status == "unknown"

    async def test_pg_failure_is_unknown_without_using_redis_for_leadership(self):
        result = await _probe(FakeRedis(), error=ConnectionError()).collect(ACTOR)
        assert result.scheduler.status == "unknown"
        assert result.redis.status == "healthy"
        assert result.worker.status == "healthy"

    async def test_a_gateway_that_is_not_ready_is_unhealthy(self):
        result = await _probe(FakeRedis(), serving=False).collect(ACTOR)
        assert result.gateway.status == "unhealthy"
        assert result.gateway.message == "The query engine is not ready to serve queries."
        assert result.redis.status == "healthy"

    async def test_an_unreadable_gateway_is_unknown_not_unhealthy(self):
        result = await _probe(FakeRedis(), gateway_error=ConnectionError()).collect(ACTOR)
        assert result.gateway.status == "unknown"

    async def test_redis_failure_still_reports_the_gateway(self):
        result = await _probe(FakeRedis(ping=False), serving=False).collect(ACTOR)
        assert result.gateway.status == "unhealthy"
        assert result.redis.status == "unhealthy"

    async def test_the_gateway_is_probed_without_a_session(self, monkeypatch):
        from app.modules.monitoring import runtime_health
        from app.sql_frontend.engine import selection
        from app.sql_frontend.engine.lakespace import LakeSpaceEngine

        class Ready(LakeSpaceEngine):
            def __init__(self) -> None:  # no client: only serving() is called
                pass

            async def serving(self) -> bool:
                return True

        monkeypatch.setattr(selection, "_ENGINE", Ready())
        assert await runtime_health.gateway_serving() is True
        monkeypatch.setattr(selection, "_ENGINE", object())
        assert await runtime_health.gateway_serving() is False

    async def test_scheduler_probe_receives_the_caller_context(self):
        probe = _probe(FakeRedis())
        await probe.collect(ACTOR)
        probe._scheduler_probe.assert_awaited_once_with(ACTOR)


class TestWorkerProcessHeartbeat:
    async def test_publishes_timestamp_and_removes_marker_on_close(self):
        client = FakeRedis()
        heartbeat = WorkerProcessHeartbeat(
            client,
            instance_id="worker-test",
            registry_key="test:workers",
            stale_seconds=30,
            clock=lambda: 1_000.0,
        )

        await heartbeat.publish()
        await heartbeat.close()

        assert client.zadds == [("test:workers", {"worker-test": 1_000.0})]
        assert client.zremranges == [("test:workers", "-inf", 700.0)]
        assert client.zrems == [("test:workers", "worker-test")]

    async def test_run_stops_without_waiting_for_the_full_interval(self):
        client = FakeRedis()
        heartbeat = WorkerProcessHeartbeat(
            client,
            instance_id="worker-test",
            interval_seconds=60,
        )
        stop = asyncio.Event()
        task = asyncio.create_task(heartbeat.run(stop))

        await asyncio.sleep(0)
        stop.set()
        await asyncio.wait_for(task, timeout=1)

        assert client.zadds
