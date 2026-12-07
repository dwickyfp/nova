"""Per-job counters shared with the CPU child, sampled by the lease heartbeat."""

from __future__ import annotations

import math
import multiprocessing
import time
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any

STAGES = ("load", "split", "fit", "evaluate", "register")
current: ContextVar[TrainingProgress | None] = ContextVar("ml_training_progress", default=None)


@dataclass
class TrainingProgress:
    # Stage start times, followed by rows read. Every child has its own array.
    counters: Any
    previous_seconds: tuple[float, ...] = ()
    previous_rows: int = 0

    @classmethod
    def create(cls) -> TrainingProgress:
        return cls(multiprocessing.get_context("spawn").RawArray("d", len(STAGES) + 1))

    def use_history(self, telemetry: dict) -> None:
        durations = telemetry.get("stage_seconds")
        rows = telemetry.get("extraction_rows")
        if not isinstance(durations, dict) or not isinstance(rows, int) or rows <= 0:
            return
        weights: list[float] = []
        for stage in STAGES:
            duration = durations.get(stage)
            if not isinstance(duration, (int, float)):
                return
            if not math.isfinite(duration) or duration < 0:
                return
            weights.append(float(duration))
        if sum(weights) > 0:
            self.previous_seconds = tuple(weights)
            self.previous_rows = rows

    def percent(self) -> int | None:
        if not self.previous_seconds:
            return None
        snapshot = self.counters[:]
        active = max((i for i, value in enumerate(snapshot[:-1]) if value), default=-1)
        if active < 0:
            return 0
        completed = sum(self.previous_seconds[:active])
        if active == 0:
            completed = self.previous_seconds[0] * min(snapshot[-1] / self.previous_rows, 1)
        return min(99, int(100 * completed / sum(self.previous_seconds)))

    def durations(self) -> dict[str, float]:
        starts = self.counters[:-1]
        end = time.monotonic()
        durations = {}
        for stage, start in reversed(list(zip(STAGES, starts, strict=True))):
            durations[stage] = end - start if start else 0.0
            if start:
                end = start
        return durations


def begin(stage: str) -> None:
    progress = current.get()
    if progress is not None:
        progress.counters[STAGES.index(stage)] = time.monotonic()


def rows_read(count: int) -> None:
    progress = current.get()
    if progress is not None:
        progress.counters[-1] = count
