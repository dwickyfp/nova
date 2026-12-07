"""One pipe run on the task worker, as the owner role's scheduled-task account.

A run claims the pipe with a fenced lease, then makes passes until nobody asked
for another one (``wake_count`` unchanged) or the pipe stops running. A pass:

1. checks that the owner role may still write the table and read the stage
   (the policy store), and suspends the pipe with the reason when it may not;
2. resolves the stage's storage for this run only, lists the files matching
   the pipe's path and records new file versions (name + etag) as UNLOADED;
3. settles batches a lost run left LOADING by looking up their label in the
   engine (``information_schema.loads``), never by replaying them blindly;
4. groups queued files into batches (BATCH_FILES, BATCH_SIZE), records each
   batch's label and files as LOADING, then runs one ``INSERT ... WITH LABEL``.

The engine refuses a label it already committed, so a batch whose outcome was
lost can be submitted again under the same label without loading twice. A batch
that fails on its data is split so that one bad file does not hold back the
others; a file that fails alone is ERROR with the engine's message until a
``RETRY``. Access the owner role lost suspends the pipe and loads nothing.
"""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from app.common.metadata_actors import metadata_scope, service_actor
from app.modules.pipes.repository import WORKER, PipeRepository

logger = logging.getLogger(__name__)

LEASE_SECONDS = 180
#: Engine states of a load that has not settled yet.
_IN_PROGRESS = frozenset({"PENDING", "QUEUEING", "LOADING", "PREPARED", "COMMITTED", "ETL"})
_ACCESS_CODES = frozenset({1044, 1045, 1142, 1143, 1227, 5203})
_CONNECTION_CODES = frozenset({2002, 2003, 2006, 2013, 2055})


def worker_actor():
    return service_actor(WORKER)


class EngineFailure(Exception):
    """An engine refusal or failure, classified: duplicate_label, access, data or unknown.

    A plain exception, not a frozen dataclass: raising sets ``__cause__`` and
    ``__traceback__``, which a frozen instance refuses.
    """

    def __init__(self, kind: str, message: str) -> None:
        super().__init__(kind)
        self.kind = kind
        self.message = message


def safe_message(message: str, location: dict[str, str] | None = None) -> str:
    """An engine message without credentials or storage paths (stage paths instead)."""
    from app.common.sql_guard import redact_sql_credentials

    text = redact_sql_credentials(str(message or ""))
    for physical, logical in (location or {}).items():
        text = text.replace(physical, logical)
    return " ".join(text.split())[:2000] or "The load failed"


def classify(exc: BaseException) -> EngineFailure:
    from asyncmy.errors import MySQLError  # type: ignore[import-untyped]

    if isinstance(exc, MySQLError) and exc.args and isinstance(exc.args[0], int):
        code = exc.args[0]
        message = str(exc.args[1]) if len(exc.args) > 1 else ""
        lowered = message.lower()
        if "has already been used" in lowered and "label" in lowered:
            return EngineFailure("duplicate_label", message)
        if code in _ACCESS_CODES or "access denied" in lowered:
            return EngineFailure("access", message)
        if code in _CONNECTION_CODES:
            return EngineFailure("unknown", message)
        return EngineFailure("data", message)
    return EngineFailure("unknown", type(exc).__name__)


async def table_access(owner: str, role: str, database: str, table: str) -> str | None:
    """Why ``role`` may not insert into the table (the policy store), or ``None`` when it may."""
    from app.modules.access_control.service import access_control_service

    effective = await access_control_service.effective_access(
        principal=owner, active_role=role, resource=f"{database}.{table}",
    )
    allowed = {str(item).upper() for item in effective.get("object_access", [])}
    if allowed & {"INSERT", "ALL"}:
        return None
    return f"The role {role} can no longer insert into {database}.{table}"


@asynccontextmanager
async def _ledger() -> AsyncIterator[PipeRepository]:
    actor = worker_actor()
    async with metadata_scope(actor) as connection:
        yield PipeRepository(connection, actor)
