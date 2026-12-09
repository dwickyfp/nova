"""What the reconciler may learn about a node's run outside LakeSpace (NOVA-37).

On StarRocks a SQL node ran as a native one-shot task, and the reconciler read
its trace, the engine's task config and its pause marker. On the LakeSpace
engine every node runs as statements on the owner's gateway session (W5 R7),
so no native run exists and nothing here reads an engine: the reconciler's
observer reports no native state and the durable heartbeat path settles a lost
node. These types and parsers remain for the reconciler's observer contract.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import datetime
from enum import StrEnum


class NativeState(StrEnum):
    """What the engine says about one task's most recent run.

    ``UNKNOWN`` is deliberately distinct from ``MISSING``: an ``UNKNOWN`` is a
    read that failed (the engine or its archive surface was unavailable), while
    ``MISSING`` is a read that succeeded and found no row — the lost-trace case
    the FE-restart fact describes. Conflating them would let a transient read
    failure masquerade as lost work.
    """

    SUCCESS = "SUCCESS"
    FAILED = "FAILED"
    RUNNING = "RUNNING"
    PENDING = "PENDING"
    #: The read succeeded but the task has no run row at all.
    MISSING = "MISSING"
    #: The read itself failed; nothing may be inferred.
    UNKNOWN = "UNKNOWN"


@dataclass(frozen=True)
class NativeRun:
    """One observation of a task's latest native run."""

    task_name: str
    state: NativeState
    query_id: str | None = None
    error_message: str | None = None
    create_time: datetime | None = None


@dataclass(frozen=True)
class NativeConfig:
    """The FE config values the reconciler needs, when the engine exposes them."""

    task_runs_ttl_second: int | None = None
    max_task_consecutive_fail_count: int | None = None
    available: bool = False


#: ``ALTER TASK … SUSPEND``/pause shows up in the ``SCHEDULE`` string. The
#: engine has no queryable ``STATE`` column on ``information_schema.tasks``
#: (design §1), so this string is the only native pause signal.
_PAUSE_MARKERS = ("PAUSE", "SUSPEND")


def schedule_is_paused(schedule: str | None) -> bool:
    """Whether a native ``SCHEDULE`` string signals a paused/suspended task.

    The engine exposes no task state on ``information_schema.tasks``; the
    ``SCHEDULE`` string is the only native surface. A marker match is a hint,
    not proof, so callers cross-check the consecutive-failure count.
    """
    if not schedule:
        return False
    upper = schedule.upper()
    return any(marker in upper for marker in _PAUSE_MARKERS)


def parse_consecutive_failures(error_message: str | None) -> int | None:
    """Extract a consecutive-failure count the engine embeds in an error.

    StarRocks reports auto-pause reasons as text (e.g. "task has failed 10
    consecutive times"), so the count is parsed rather than assumed. Returns
    ``None`` when no number is present.
    """
    if not error_message:
        return None
    match = re.search(r"(\d+)\s*consecutive", error_message, re.IGNORECASE)
    if match is None:
        return None
    return int(match.group(1))
