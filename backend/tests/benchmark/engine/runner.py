"""Closed- and open-loop load runner for the engine benchmark (BENCHMARK_PROTOCOL B7, B10, B13).

The runner is engine-agnostic: it drives an ``Executor`` and never opens an
engine connection itself. The baseline uses ``HttpExecutor``, which goes
through the normal product path (sign-in, LakeSpace SQL frontend, the gateway, audit) as
the signed-in user.

Phases, in order:

1. **Reference** — every case variant once, serially. This first execution is
   the run's best-effort cold sample (``COLD_BEST_EFFORT``): the engine's
   block and metadata caches cannot be cleared through the product path. Its
   canonical result is the reference for the rest of the run.
2. **Warm-up** — every variant ``warmup`` more times, not recorded.
3. **Closed loop** — N virtual clients each run the next item of one seeded,
   interleaved schedule until the phase duration ends.
4. **Open loop** — requests are released at a constant rate whether or not
   earlier ones finished. Latency counts from the scheduled release time, so
   queueing in the client is included (no coordinated omission). Requests
   that would exceed the in-flight bound are recorded as not admitted.

A request is correct only when its canonical result equals the reference.
"""

from __future__ import annotations

import asyncio
import random
import time
import uuid
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from typing import Any, Protocol

from tests.benchmark.engine.cases import Case
from tests.benchmark.engine.oracle import CanonicalResult, canonical, compare


@dataclass(frozen=True)
class Execution:
    success: bool
    columns: tuple[str, ...] = ()
    rows: tuple[tuple[Any, ...], ...] = ()
    error_code: str | None = None
    engine_ms: float | None = None
    truncated: bool = False


class Executor(Protocol):
    async def run(self, sql: str) -> Execution: ...


@dataclass(frozen=True)
class Item:
    case: Case
    variant: int

    @property
    def key(self) -> tuple[str, int]:
        return (self.case.case_id, self.variant)


@dataclass
class Record:
    run_group_id: str
    case_id: str
    variant: int
    query_class: str
    load_mode: str
    cache_mode: str
    concurrency: int
    arrival_rate: float | None
    iteration: int
    success: bool
    admitted: bool
    error_code: str | None
    correctness_status: str
    result_hash: str | None
    reference_hash: str | None
    query_total_ms: float | None
    engine_ms: float | None
    rows_output: int
    timestamp_utc: str


@dataclass
class RunConfig:
    database: str
    concurrency: Sequence[int] = (1, 8, 32, 64)
    duration_seconds: float = 120.0
    warmup: int = 3
    open_loop_rates: Sequence[float] = ()
    open_loop_seconds: float = 60.0
    max_in_flight: int = 256
    seed: int = 20261130


@dataclass
class RunState:
    run_group_id: str = field(default_factory=lambda: str(uuid.uuid4()))
    references: dict[tuple[str, int], CanonicalResult] = field(default_factory=dict)
    records: list[Record] = field(default_factory=list)
    iteration: int = 0


def items(cases: Sequence[Case]) -> list[Item]:
    return [Item(case, variant) for case in cases for variant in range(len(case.variants))]


def schedule(all_items: Sequence[Item], seed: int, length: int) -> list[Item]:
    """A seeded, randomized and interleaved order (B3 ``randomized_interleaved``)."""
    rng = random.Random(seed)
    order: list[Item] = []
    while len(order) < length:
        batch = list(all_items)
        rng.shuffle(batch)
        order.extend(batch)
    return order[:length]


def _now() -> str:
    return datetime.now(UTC).isoformat()


class Runner:
    def __init__(self, executor: Executor, cases: Sequence[Case], config: RunConfig, *,
                 clock: Callable[[], float] = time.perf_counter,
                 sleep: Callable[[float], Awaitable[None]] = asyncio.sleep) -> None:
        self._executor = executor
        self._items = items(cases)
        self._config = config
        self._clock = clock
        self._sleep = sleep
        self.state = RunState()

    def _record(self, item: Item, result: Execution | None, *, load_mode: str,
                cache_mode: str, concurrency: int, arrival_rate: float | None,
                elapsed_ms: float | None, admitted: bool = True) -> Record:
        self.state.iteration += 1
        reference = self.state.references.get(item.key)
        result_hash: str | None = None
        if result is None:
            status = "NOT_ADMITTED"
        elif not result.success:
            status = "ERROR"
        elif result.truncated:
            status = "TRUNCATED"
        else:
            candidate = canonical(result.columns, result.rows, ordered=item.case.ordered)
            result_hash = candidate.sha256
            if reference is None:
                status = "NO_REFERENCE"
            else:
                status = "MATCH" if compare(reference, candidate).equal else "MISMATCH"
        record = Record(
            run_group_id=self.state.run_group_id, case_id=item.case.case_id,
            variant=item.variant, query_class=item.case.workload_class,
            load_mode=load_mode, cache_mode=cache_mode, concurrency=concurrency,
            arrival_rate=arrival_rate, iteration=self.state.iteration,
            success=bool(result and result.success), admitted=admitted,
            error_code=None if result is None else result.error_code,
            correctness_status=status, result_hash=result_hash,
            reference_hash=reference.sha256 if reference else None,
            query_total_ms=elapsed_ms, engine_ms=None if result is None else result.engine_ms,
            rows_output=0 if result is None else len(result.rows), timestamp_utc=_now(),
        )
        self.state.records.append(record)
        return record

    async def _timed(self, item: Item) -> tuple[Execution, float]:
        started = self._clock()
        try:
            result = await self._executor.run(item.case.sql(item.variant, self._config.database))
        except Exception as error:  # a transport failure is a failed request, not a crash
            result = Execution(False, error_code=type(error).__name__)
        return result, (self._clock() - started) * 1000.0

    async def reference_phase(self) -> None:
        for item in self._items:
            result, elapsed = await self._timed(item)
            if result.success and not result.truncated:
                self.state.references[item.key] = canonical(
                    result.columns, result.rows, ordered=item.case.ordered,
                )
            self._record(item, result, load_mode="serial", cache_mode="COLD_BEST_EFFORT",
                         concurrency=1, arrival_rate=None, elapsed_ms=elapsed)

    async def warmup_phase(self) -> None:
        for _ in range(self._config.warmup):
            for item in self._items:
                await self._timed(item)

    async def closed_loop(self, clients: int) -> None:
        deadline = self._clock() + self._config.duration_seconds
        order = schedule(self._items, self._config.seed + clients, 100_000)
        cursor = 0

        async def client() -> None:
            nonlocal cursor
            while self._clock() < deadline:
                item = order[cursor % len(order)]
                cursor += 1
                result, elapsed = await self._timed(item)
                self._record(item, result, load_mode="closed", cache_mode="WARM",
                             concurrency=clients, arrival_rate=None, elapsed_ms=elapsed)

        await asyncio.gather(*(client() for _ in range(clients)))

    async def open_loop(self, rate: float) -> None:
        if rate <= 0:
            raise ValueError("Arrival rate must be positive")
        total = max(1, int(rate * self._config.open_loop_seconds))
        order = schedule(self._items, self._config.seed + int(rate * 1000), total)
        start = self._clock()
        in_flight: set[asyncio.Task[None]] = set()

        async def one(item: Item, release: float) -> None:
            result, _ = await self._timed(item)
            elapsed = (self._clock() - release) * 1000.0
            self._record(item, result, load_mode="open", cache_mode="WARM",
                         concurrency=len(in_flight), arrival_rate=rate, elapsed_ms=elapsed)

        for index, item in enumerate(order):
            release = start + index / rate
            wait = release - self._clock()
            if wait > 0:
                await self._sleep(wait)
            if len(in_flight) >= self._config.max_in_flight:
                self._record(item, None, load_mode="open", cache_mode="WARM",
                             concurrency=len(in_flight), arrival_rate=rate,
                             elapsed_ms=None, admitted=False)
                continue
            task = asyncio.ensure_future(one(item, release))
            in_flight.add(task)
            task.add_done_callback(in_flight.discard)
        if in_flight:
            await asyncio.gather(*in_flight)

    async def run(self) -> RunState:
        await self.reference_phase()
        await self.warmup_phase()
        for clients in self._config.concurrency:
            await self.closed_loop(clients)
        for rate in self._config.open_loop_rates:
            await self.open_loop(rate)
        return self.state


def record_dicts(records: Sequence[Record]) -> list[dict[str, Any]]:
    return [asdict(record) for record in records]


class HttpExecutor:
    """Runs SQL through LakeSpace's HTTP Query API as the signed-in user."""

    def __init__(self, client: Any, *, max_rows: int = 5000) -> None:
        self._client = client
        self._max_rows = max_rows

    async def run(self, sql: str) -> Execution:
        response = await self._client.post(
            "/query/execute", json={"sql": sql, "max_rows": self._max_rows},
        )
        if response.status_code != 200:
            return Execution(False, error_code=f"HTTP_{response.status_code}")
        results = response.json()
        if not results:
            return Execution(False, error_code="EMPTY_RESPONSE")
        last = results[-1]
        if not last.get("success") or last.get("error"):
            return Execution(False, error_code=last.get("error_code") or "QUERY_ERROR")
        return Execution(
            True,
            columns=tuple(last.get("columns") or ()),
            rows=tuple(tuple(row) for row in last.get("rows") or ()),
            engine_ms=last.get("engine_ms"),
            truncated=bool(last.get("truncated")),
        )


class EnginePortExecutor:
    """Runs SQL through the Engine Port (``app.sql_frontend.engine``) as one caller.

    The harness can then drive any ``Engine`` implementation, including a
    future LakeSpace engine, with the same cases, oracle and report. Each run opens
    the caller's own session and names exactly one role, as the product does
    per request. SQL here is benchmark SQL that the caller's governance already
    allows; the port does no parsing or authorization of its own.
    """

    def __init__(
        self, engine: Any, *, username: str, password: str, role: str,
        database: str | None = None, max_rows: int = 5000,
    ) -> None:
        if not role:
            raise ValueError("The Engine Port executor needs exactly one active role")
        self._engine = engine
        self._username = username
        self._password = password
        self._role = role
        self._database = database
        self._max_rows = max_rows

    def __repr__(self) -> str:  # never the password
        return f"EnginePortExecutor(username={self._username!r}, role={self._role!r})"

    async def run(self, sql: str) -> Execution:
        try:
            async with self._engine.connect_as_caller(self._username, self._password) as session:
                result = await session.execute(
                    sql, role=self._role, database=self._database, max_rows=self._max_rows
                )
        except Exception as error:  # an engine refusal is a measured outcome, not a crash
            code = getattr(error, "engine_code", None)
            return Execution(False, error_code=f"ENGINE_{code}" if code else type(error).__name__)
        if result.error:
            return Execution(False, error_code=result.error_code or "QUERY_ERROR")
        return Execution(
            True,
            columns=tuple(result.columns or ()),
            rows=tuple(tuple(row) for row in result.rows or ()),
            engine_ms=result.engine_roundtrip_ms,
            truncated=bool(result.truncated),
        )
