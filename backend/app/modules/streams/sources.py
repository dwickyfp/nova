"""Stream sources: registration, the capture journal, and capture health.

A *source* is one internal Primary Key table that has at least one Stream. LakeSpace
captures every write to it that goes through LakeSpace (``capture.py``): the source
change and its journal rows are committed in **one** engine transaction by the
dedicated stream writer account. That requires the journal to live in the
source's own database (the engine refuses cross-database transactions), so each
source has two LakeSpace-managed tables beside it:

* ``__nova_stream_changes_<id>`` — one row per changed row of each commit, with
  typed before/after images, the row lineage and an integrity digest;
* ``__nova_stream_lineage_<id>`` — the current lineage of each primary key.

Completeness is checked against the engine, not trusted: every committed write
to a table moves its partition ``VisibleVersion`` by one (measured on the
pinned 4.1.4 engine; see docs/reports/stream-capture-feasibility.md). LakeSpace
records the version before and after each captured commit, so a write that
reached the table any other way (a direct MySQL client, Stream Load, a job)
shows up as an unexplained version and the source becomes ``BLOCKED``: its
Streams fail with an error instead of silently missing a change. A dropped or
recreated table changes its table id and becomes ``SOURCE_INVALID``.

v1 admitted unpartitioned Primary Key tables with supported column types and
no row filter or masking policy. Only StarRocks kept this journal; on the
LakeSpace engine a stream's changes are its source table's own commits
(``gateway.py``), so the journal's writer and its governance check refuse.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import hmac
import json
import logging
import secrets
import time
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass, replace
from datetime import datetime
from typing import Any

from app.core.config import settings
from app.core.metadata_db import (
    MetadataConflict,
    MetadataIntegrityViolation,
    MetadataOutcomeUnknown,
)
from app.modules.streams.codec import Column, quote_identifier, supported
from app.modules.streams.control import MetadataScope, stream_metadata
from app.modules.streams.schemas import StreamError

logger = logging.getLogger(__name__)

_JOURNAL_DDL = """
CREATE TABLE IF NOT EXISTS {db}.{table} (
    commit_seq BIGINT NOT NULL,
    ordinal INT NOT NULL,
    commit_id VARCHAR(64) NOT NULL,
    epoch BIGINT NOT NULL,
    row_id VARCHAR(64) NOT NULL,
    op VARCHAR(8) NOT NULL,
    key_hash VARCHAR(64) NOT NULL,
    before_image STRING,
    after_image STRING,
    version_before BIGINT NOT NULL,
    principal VARCHAR(256) NOT NULL,
    committed_at DATETIME NOT NULL,
    digest VARCHAR(64) NOT NULL
) DUPLICATE KEY(commit_seq, ordinal)
DISTRIBUTED BY HASH(commit_seq) BUCKETS 1
PROPERTIES ('replication_num'='1')
"""

_LINEAGE_DDL = """
CREATE TABLE IF NOT EXISTS {db}.{table} (
    key_hash VARCHAR(64) NOT NULL,
    row_id VARCHAR(64) NOT NULL,
    alive BOOLEAN NOT NULL,
    commit_seq BIGINT NOT NULL
) PRIMARY KEY(key_hash)
DISTRIBUTED BY HASH(key_hash) BUCKETS 1
PROPERTIES ('replication_num'='1')
"""

#: Status values. Only ``READY`` sources are captured and readable.
REGISTERING, READY, BLOCKED, SOURCE_INVALID, DROPPED = (
    "REGISTERING",
    "READY",
    "BLOCKED",
    "SOURCE_INVALID",
    "DROPPED",
)
_LOCK_PREFIX = "lakespace:stream:source-lock:"
_LOCK_TTL_MS = 120_000
#: Prefix of every journal and lineage table (see ``app.sql_frontend.internal_names``).
JOURNAL_PREFIX = "__nova_stream_"


@dataclass(frozen=True, slots=True)
class SourceRecord:
    source_id: str
    epoch: int
    database: str
    table: str
    table_id: int
    keys: tuple[str, ...]
    columns: tuple[Column, ...]
    schema_fingerprint: str
    journal_table: str
    lineage_table: str
    status: str
    status_reason: str | None = None

    @property
    def qualified(self) -> str:
        return f"{quote_identifier(self.database)}.{quote_identifier(self.table)}"

    @property
    def journal(self) -> str:
        return f"{quote_identifier(self.database)}.{quote_identifier(self.journal_table)}"

    @property
    def lineage(self) -> str:
        return f"{quote_identifier(self.database)}.{quote_identifier(self.lineage_table)}"


@dataclass(frozen=True, slots=True)
class SourceHead:
    """The last captured commit of a source, verified against the engine."""

    sequence: int
    version: int


def _decode(row: dict[str, Any]) -> SourceRecord:
    columns = tuple(Column(item["name"], item["type"]) for item in row["columns_json"])
    return SourceRecord(
        str(row["source_id"]),
        int(row["epoch"]),
        str(row["database_name"]),
        str(row["table_name"]),
        int(row["table_id"]),
        tuple(row["key_columns"]),
        columns,
        str(row["schema_fingerprint"]),
        str(row["journal_table"]),
        str(row["lineage_table"]),
        str(row["status"]),
        row["status_reason"],
    )


def schema_fingerprint(columns: tuple[Column, ...], keys: tuple[str, ...]) -> str:
    payload = json.dumps(
        {"columns": [[c.name, c.sql_type.lower()] for c in columns], "keys": list(keys)},
        separators=(",", ":"),
    )
    return hashlib.sha256(payload.encode()).hexdigest()


def journal_digest(fields: list[Any]) -> str:
    """Integrity of one journal row: only LakeSpace's key can produce it."""
    key = hashlib.sha256(("nova-stream-journal:" + (settings.SECRET_KEY or "")).encode()).digest()
    body = json.dumps(fields, separators=(",", ":"), default=str).encode()
    return hmac.new(key, body, hashlib.sha256).hexdigest()


def writer_configured() -> bool:
    return bool(settings.STREAM_WRITER_USER and settings.STREAM_WRITER_PASSWORD)


@asynccontextmanager
async def writer_conn() -> AsyncIterator[Any]:
    """An engine session as the stream writer account, with its role active.

    The writer is the only account that commits captured writes; it was
    granted each registered source and its journal, nothing else. The engine
    activates and confirms the role; on LakeSpace the service assertion names it,
    and a writer without one is refused.

    On LakeSpace a stream's changes are its source table's own commits, so the
    app journal this writer keeps would commit apart from the data: refused.
    """
    from app.modules.streams import gateway

    if gateway.on_gateway():
        raise StreamError("STREAM_NOT_SERVED", gateway.NO_APP_JOURNAL)
    if not writer_configured():
        raise StreamError(
            "STREAM_CHANGE_TRACKING_UNAVAILABLE",
            "Streams need the stream writer account (STREAM_WRITER_USER), which is not set "
            "up on this deployment",
        )
    from app.common.identifiers import check_identifier
    from app.sql_frontend.engine import current_engine

    role = (
        check_identifier(settings.STREAM_WRITER_ROLE, field="stream writer role")
        if settings.STREAM_WRITER_ROLE
        else None
    )
    try:
        connection = current_engine().connect_as_service_principal(
            settings.STREAM_WRITER_USER, settings.STREAM_WRITER_PASSWORD,
            purpose="stream_writer", role=role,
        )
        conn = await connection.__aenter__()
    except Exception:
        raise StreamError(
            "STREAM_CHANGE_TRACKING_UNAVAILABLE", "The stream writer account could not connect"
        ) from None
    try:
        yield conn
    finally:
        await connection.__aexit__(None, None, None)


async def writer_query(conn: Any, sql: str, params: tuple | list | None = None) -> list[tuple]:
    async with conn.cursor() as cur:
        await cur.execute(sql, params)
        return list(await cur.fetchall()) if cur.description else []


class SourceRegistry:
    """The Stream source registry and commit index (PostgreSQL control metadata).

    Everything here is LakeSpace's own control-plane metadata (table ids, versions,
    sequence numbers). Engine observations (table identity, partition
    versions, columns) are read from the engine; row images are only ever
    read through ``writer_conn``.
    """

    def __init__(self, metadata: MetadataScope = stream_metadata) -> None:
        self._metadata = metadata
        self._cache: dict[tuple[str, str], SourceRecord] = {}
        self._cache_at = 0.0
        self._cache_lock = asyncio.Lock()

    async def _execute(self, sql: str, params: tuple | list | None = None) -> dict:
        """Engine observations and journal DDL only; never LakeSpace control metadata."""
        from app.sql_frontend.engine import current_engine

        return await current_engine().admin("object_lifecycle").execute(sql, params)

    # ── lookups ─────────────────────────────────────────────────────────

    async def get(self, source_id: str) -> SourceRecord | None:
        async with self._metadata(read_only=True) as repository:
            row = await repository.get_source(source_id)
        return _decode(row) if row else None

    async def active_for_table(self, database: str, table: str) -> SourceRecord | None:
        async with self._metadata(read_only=True) as repository:
            row = await repository.active_source_for_table(database, table)
        return _decode(row) if row else None

    async def sources(self, statuses: tuple[str, ...]) -> list[SourceRecord]:
        async with self._metadata(read_only=True) as repository:
            rows = await repository.list_sources(statuses)
        return [_decode(row) for row in rows]

    async def captured_tables(self) -> dict[tuple[str, str], SourceRecord]:
        """Tables LakeSpace must route writes for, cached for a few seconds per process."""
        now = time.monotonic()
        if now - self._cache_at < settings.STREAM_REGISTRY_CACHE_SECONDS:
            return self._cache
        async with self._cache_lock:
            if time.monotonic() - self._cache_at < settings.STREAM_REGISTRY_CACHE_SECONDS:
                return self._cache
            try:
                records = await self.sources((REGISTERING, READY))
            except Exception:  # noqa: BLE001 - an unrouted write is caught by the version check
                logger.warning("stream source registry unavailable", exc_info=True)
                records = []
            self._cache = {
                (record.database.lower(), record.table.lower()): record for record in records
            }
            self._cache_at = time.monotonic()
        return self._cache

    def forget_cache(self) -> None:
        self._cache_at = 0.0

    async def _move(self, source_id: str, status: str, reason: str | None) -> bool:
        """Move the current registration under its revision; ``False`` if refused.

        The status only moves forward (the database refuses DROPPED to
        anything, REGISTERING again, READY without a baseline, BLOCKED from a
        non-READY source); a concurrent change is a revision conflict.
        """
        try:
            async with self._metadata() as repository:
                current = await repository.get_source(source_id)
                if current is None:
                    return False
                if current["status"] == status:
                    return True
                await repository.set_source_status(
                    source_id, status, reason,
                    expected_revision=int(current["metadata_revision"]),
                )
            return True
        except (MetadataConflict, MetadataIntegrityViolation):
            logger.info("stream source %s did not move to %s", source_id, status)
            return False

    async def set_status(self, record: SourceRecord, status: str, reason: str | None) -> None:
        moved = await self._move(record.source_id, status, reason)
        self.forget_cache()
        if moved and status in {BLOCKED, SOURCE_INVALID}:
            from app.observability.metrics import STREAM_SOURCE_BLOCKS

            STREAM_SOURCE_BLOCKS.labels(status).inc()
            logger.warning("stream source %s is %s: %s", record.qualified, status, reason)
            with contextlib.suppress(Exception):
                from app.common.audit import write_audit_log

                await write_audit_log(
                    event_type="stream",
                    user_name="nova",
                    action="SOURCE_" + status,
                    object_type="STREAM_SOURCE",
                    object_name=f"{record.database}.{record.table}",
                    status="ERROR",
                    error_message=reason,
                )

    # ── engine facts ────────────────────────────────────────────────────

    async def engine_identity(self, database: str, table: str) -> tuple[int, str, str] | None:
        """``(table_id, model, primary key text)`` of an internal table, or ``None``."""
        result = await self._execute(
            "SELECT TABLE_ID, TABLE_MODEL, PRIMARY_KEY FROM information_schema.tables_config "
            "WHERE TABLE_SCHEMA=%s AND TABLE_NAME=%s",
            (database, table),
        )
        if not result["rows"]:
            return None
        row = result["rows"][0]
        return int(row[0]), str(row[1] or ""), str(row[2] or "")

    async def partition_versions(self, database: str, table: str) -> list[int]:
        result = await self._execute(
            f"SHOW PARTITIONS FROM {quote_identifier(database)}.{quote_identifier(table)}"
        )
        index = result["columns"].index("VisibleVersion")
        return [int(row[index]) for row in result["rows"]]

    async def version(self, record: SourceRecord) -> int:
        versions = await self.partition_versions(record.database, record.table)
        if len(versions) != 1:
            raise StreamError(
                "STREAM_SOURCE_UNSUPPORTED", "Streams support unpartitioned tables only"
            )
        return versions[0]

    async def columns(self, database: str, table: str) -> tuple[Column, ...]:
        result = await self._execute(
            "SELECT COLUMN_NAME, COLUMN_TYPE FROM information_schema.columns "
            "WHERE TABLE_SCHEMA=%s AND TABLE_NAME=%s ORDER BY ORDINAL_POSITION",
            (database, table),
        )
        return tuple(Column(str(row[0]), str(row[1])) for row in result["rows"])

    # ── commit index ────────────────────────────────────────────────────

    async def head_commit(self, record: SourceRecord) -> tuple[int, int] | None:
        """``(commit_seq, version_after)`` of the newest recorded commit."""
        async with self._metadata(read_only=True) as repository:
            row = await repository.head_commit(record.source_id)
        if row is None:
            return None
        return int(row["commit_seq"]), int(row["version_after"])

    async def record_commit(
        self,
        record: SourceRecord,
        sequence: int,
        commit_id: str,
        version_before: int,
        version_after: int,
        rows: int,
        principal: str,
        role: str | None,
    ) -> None:
        commit = {
            "commit_id": commit_id, "version_before": version_before,
            "version_after": version_after, "row_count": rows, "principal": principal,
            "active_role": role,
        }
        try:
            async with self._metadata() as repository:
                await repository.record_commit(record.source_id, sequence, commit)
            return
        except (MetadataConflict, MetadataIntegrityViolation, MetadataOutcomeUnknown):
            logger.debug("capture commit index needs readback", exc_info=True)
        # A lost commit response: only the same commit at this sequence is ours.
        async with self._metadata(read_only=True) as repository:
            stored = await repository.commits_between(record.source_id, sequence - 1, sequence)
        if len(stored) != 1 or stored[0]["commit_id"] != commit_id:
            raise StreamError("STREAM_SOURCE_BLOCKED", "The capture commit index conflicts")

    async def commits(self, record: SourceRecord, after: int, through: int) -> list[dict]:
        """The commit index rows in ``(after, through]``, in sequence order."""
        async with self._metadata(read_only=True) as repository:
            return await repository.commits_between(record.source_id, after, through)

    async def commit_window(self, record: SourceRecord, after: int, through: int) -> dict:
        """Pending commits and their retention, in the clock that recorded them."""
        async with self._metadata(read_only=True) as repository:
            return await repository.commit_window(
                record.source_id, after, through,
                retention_days=int(settings.STREAM_RETENTION_DAYS),
            )

    async def hourly_changes(self, record: SourceRecord, since: datetime) -> list[dict]:
        async with self._metadata(read_only=True) as repository:
            return await repository.hourly_changes(record.source_id, since)

    async def changes_in_ranges(self, record: SourceRecord, ranges: list[tuple[int, int]]) -> int:
        async with self._metadata(read_only=True) as repository:
            return await repository.changes_in_ranges(record.source_id, ranges)

    async def commit_count(self, record: SourceRecord, after: int, through: int) -> int:
        return int((await self.commit_window(record, after, through))["commits"])

    # ── health ──────────────────────────────────────────────────────────

    async def verify(self, record: SourceRecord, *, repair_with: Any = None) -> SourceHead:
        """The verified head, or a typed error after marking the source.

        ``repair_with`` (a writer connection, under the source lock) lets the
        coordinator record a captured commit whose index row was lost to a
        crash between the engine commit and the index write.
        """
        if record.status == SOURCE_INVALID:
            raise StreamError("STREAM_SOURCE_INVALID", record.status_reason or "Source is invalid")
        if record.status == BLOCKED:
            raise StreamError("STREAM_SOURCE_BLOCKED", record.status_reason or "Source is blocked")
        if record.status != READY:
            raise StreamError("STREAM_SOURCE_NOT_READY", "The stream source is not ready yet")
        identity = await self.engine_identity(record.database, record.table)
        if identity is None or identity[0] != record.table_id:
            reason = "The source table was dropped or recreated; recreate the stream"
            await self.set_status(record, SOURCE_INVALID, reason)
            raise StreamError("STREAM_SOURCE_INVALID", reason)
        if await self.columns(record.database, record.table) != record.columns:
            reason = "The source table's columns changed; recreate the stream"
            await self.set_status(record, SOURCE_INVALID, reason)
            raise StreamError("STREAM_SCHEMA_REVIEW_REQUIRED", reason)
        try:
            version = await self.version(record)
        except StreamError as exc:
            await self.set_status(record, SOURCE_INVALID, str(exc))
            raise
        head = await self.head_commit(record)
        if head is None:
            raise StreamError("STREAM_SOURCE_NOT_READY", "The stream source has no baseline")
        sequence, recorded = head
        if version == recorded:
            return SourceHead(sequence, version)
        if repair_with is not None and version == recorded + 1:
            repaired = await self._repair(record, repair_with, sequence, recorded)
            if repaired is not None:
                return repaired
        reason = (
            "A write reached the source table without LakeSpace (engine version "
            f"{version}, captured {recorded}); recreate the stream"
            if version > recorded
            else f"The source table was truncated or rebuilt (engine version {version}); "
            "recreate the stream"
        )
        await self.set_status(record, BLOCKED, reason)
        raise StreamError("STREAM_SOURCE_BLOCKED", reason)

    async def _repair(
        self, record: SourceRecord, conn: Any, sequence: int, version_after: int
    ) -> SourceHead | None:
        rows = await writer_query(
            conn,
            f"SELECT commit_id, version_before, principal, COUNT(*) FROM {record.journal} "
            "WHERE commit_seq=%s GROUP BY commit_id, version_before, principal",
            (sequence + 1,),
        )
        if len(rows) != 1 or int(rows[0][1]) != version_after:
            return None
        await self.record_commit(
            record,
            sequence + 1,
            str(rows[0][0]),
            version_after,
            version_after + 1,
            int(rows[0][3]),
            str(rows[0][2]),
            None,
        )
        logger.info("repaired capture index of %s at commit %s", record.qualified, sequence + 1)
        return SourceHead(sequence + 1, version_after + 1)

    # ── registration ────────────────────────────────────────────────────

    async def register(
        self,
        database: str,
        table: str,
        principal: str,
        *,
        admit: Callable[[], Awaitable[None]] | None = None,
    ) -> SourceRecord:
        """Admit a table as a stream source, or return its current registration.

        ``admit`` runs only when the table is not registered yet, before any
        engine or metadata change: it refuses callers who may not start
        capturing the table.
        """
        identity = await self.engine_identity(database, table)
        if identity is None:
            raise StreamError("STREAM_SOURCE_NOT_FOUND", f"Table {database}.{table} does not exist")
        table_id, model, primary_key = identity
        current = await self.active_for_table(database, table)
        if (
            current is not None
            and current.table_id == table_id
            and current.status
            in {
                READY,
                REGISTERING,
            }
        ):
            if current.status == REGISTERING:
                raise StreamError("STREAM_SOURCE_NOT_READY", "The source is being registered")
            return current
        if admit is not None:
            await admit()
        if model.upper() not in {"PRIMARY_KEYS", "PRIMARY_KEY"}:
            raise StreamError(
                "STREAM_MODE_UNSUPPORTED_BY_SOURCE",
                "Streams need a Primary Key table: row lineage and before images come from "
                "the primary key",
            )
        keys = tuple(part.strip().strip("`") for part in primary_key.split(",") if part.strip())
        columns = await self.columns(database, table)
        if not keys or any(key not in {c.name for c in columns} for key in keys):
            raise StreamError("STREAM_SOURCE_UNSUPPORTED", "The table's primary key is unknown")
        unsupported = [c.name for c in columns if not supported(c.sql_type)]
        if unsupported:
            raise StreamError(
                "STREAM_SCHEMA_UNSUPPORTED",
                f"Column types of {', '.join(unsupported)} cannot be captured exactly",
            )
        if len(await self.partition_versions(database, table)) != 1:
            raise StreamError(
                "STREAM_SOURCE_UNSUPPORTED",
                "Streams support unpartitioned tables only: a partitioned table cannot prove "
                "that every write was captured",
            )
        await require_governance_supported(database, table)
        epoch = (current.epoch + 1) if current is not None else 1
        if current is not None:
            await self.set_status(current, SOURCE_INVALID, "The source table was recreated")
        source_id = uuid.uuid4().hex
        record = SourceRecord(
            source_id,
            epoch,
            database,
            table,
            table_id,
            keys,
            columns,
            schema_fingerprint(columns, keys),
            f"__nova_stream_changes_{source_id[:16]}",
            f"__nova_stream_lineage_{source_id[:16]}",
            REGISTERING,
        )
        await self._execute(
            _JOURNAL_DDL.format(
                db=quote_identifier(database), table=quote_identifier(record.journal_table)
            )
        )
        await self._execute(
            _LINEAGE_DDL.format(
                db=quote_identifier(database), table=quote_identifier(record.lineage_table)
            )
        )
        await grant_writer(record)
        async with self._metadata() as repository:
            await repository.register_source(
                {
                    "source_id": record.source_id,
                    "epoch": epoch,
                    "database_name": database,
                    "table_name": table,
                    "table_id": table_id,
                    "key_columns": list(keys),
                    "columns_json": [{"name": c.name, "type": c.sql_type} for c in columns],
                    "schema_fingerprint": record.schema_fingerprint,
                    "journal_table": record.journal_table,
                    "lineage_table": record.lineage_table,
                }
            )
        self.forget_cache()
        # Every LakeSpace process must route writes to this table through the
        # coordinator before the baseline is taken: wait out their caches.
        await asyncio.sleep(settings.STREAM_REGISTRY_CACHE_SECONDS + 1.0)
        async with source_lock(record.source_id):
            version = await self.version(record)
            await self.record_commit(record, 0, "baseline", version, version, 0, principal, None)
            if not await self._move(record.source_id, READY, None):
                raise StreamError(
                    "STREAM_SOURCE_NOT_READY", "The stream source could not be made ready"
                )
        self.forget_cache()
        return replace(record, status=READY)

    async def release_if_unused(self, record: SourceRecord) -> None:
        """Stop capturing a source once its last Stream is dropped."""
        async with self._metadata(read_only=True) as repository:
            live = await repository.current_generations(
                source_id=record.source_id, statuses=(READY,),
            )
        if not live:
            await self.set_status(record, DROPPED, "No stream reads this source any more")
            current = await self.get(record.source_id)
            if current is not None and current.status == DROPPED:
                await self.release(current)

    async def release(self, record: SourceRecord) -> None:
        """Drop a DROPPED source's journal and lineage, and the writer's grant on it.

        The source table itself is untouched. A later stream on the table
        registers a new source with new journal tables.
        """
        if record.status != DROPPED:
            raise StreamError("STREAM_SOURCE_NOT_READY", "Only a dropped source is released")
        for name in (record.journal_table, record.lineage_table):
            if not name.casefold().startswith(JOURNAL_PREFIX):
                raise StreamError("STREAM_METADATA_INCONSISTENT", "Unexpected journal table name")
            await self._execute(
                f"DROP TABLE IF EXISTS {quote_identifier(record.database)}.{quote_identifier(name)}"
            )
        await revoke_writer(record)

    async def maintain_guards(self, *, has_sources: bool) -> dict[str, int]:
        """Release sources dropped while their journal tables remain.

        Run by stream maintenance; releasing is idempotent. ``has_sources`` is
        kept for the maintenance caller and no longer changes anything.
        """
        dropped = await self.sources((DROPPED,))
        if not dropped:
            return {"released": 0}
        result = await self._execute(
            "SELECT TABLE_SCHEMA, TABLE_NAME FROM information_schema.tables "
            "WHERE TABLE_NAME LIKE %s",
            (JOURNAL_PREFIX.replace("_", "\\_") + "%",),
        )
        present = {(str(row[0]), str(row[1])) for row in result["rows"]}
        released = 0
        for record in dropped:
            tables = {
                (record.database, record.journal_table), (record.database, record.lineage_table)
            }
            if tables & present:
                await self.release(record)
                released += 1
        return {"released": released}


async def require_governance_supported(database: str, table: str) -> None:
    """Refuse every source of the app-kept journal.

    A stream returns historical before images read by the writer account, so
    a row filter or mask evaluated for the caller cannot be shown to govern
    them. Nothing can prove a StarRocks source had none, and
    the LakeSpace engine keeps a stream's changes itself (``gateway.py``), so
    this path fails closed.
    """
    from app.modules.streams import gateway

    raise StreamError("STREAM_NOT_SERVED", gateway.NO_APP_JOURNAL)


async def grant_writer(record: SourceRecord) -> None:
    """Give the writer role this source and its journal, then wait until it works."""
    if not writer_configured():
        raise StreamError(
            "STREAM_CHANGE_TRACKING_UNAVAILABLE",
            "Streams need the stream writer account (STREAM_WRITER_USER), which is not set "
            "up on this deployment",
        )
    deadline = time.monotonic() + settings.STREAM_WRITER_GRANT_WAIT_SECONDS
    last: Exception | None = None
    while time.monotonic() < deadline:
        try:
            async with writer_conn() as conn:
                for name in (record.qualified, record.journal, record.lineage):
                    await writer_query(conn, f"SELECT 1 FROM {name} LIMIT 0")
                return
        except StreamError:
            raise
        except Exception as exc:  # noqa: BLE001 - policy refresh is eventual
            last = exc
            await asyncio.sleep(2.0)
    raise StreamError(
        "STREAM_CHANGE_TRACKING_UNAVAILABLE",
        "The stream writer account was not granted the source in time",
    ) from last


async def revoke_writer(record: SourceRecord) -> None:
    """Nothing to revoke: the stream writer holds no grants on the LakeSpace engine."""
    del record


@asynccontextmanager
async def source_lock(source_id: str) -> AsyncIterator[None]:
    """Serialize captured writes of one source across LakeSpace processes.

    A lease, not the proof: the engine version check after each commit is
    what detects a write that happened outside this lock.
    """
    from app.core.redis import session_store

    redis = session_store._redis
    if redis is None:
        raise StreamError("STREAM_SOURCE_BUSY", "The coordination store is unavailable")
    key, token = _LOCK_PREFIX + source_id, secrets.token_hex(16)
    deadline = time.monotonic() + settings.STREAM_WRITE_LOCK_WAIT_SECONDS
    while not await redis.set(key, token, nx=True, px=_LOCK_TTL_MS):
        if time.monotonic() > deadline:
            raise StreamError(
                "STREAM_SOURCE_BUSY", "Another write to this stream source is in progress"
            )
        await asyncio.sleep(0.05)
    try:
        yield
    finally:
        with contextlib.suppress(Exception):
            if (await redis.get(key)) in {token, token.encode()}:
                await redis.delete(key)


source_registry = SourceRegistry()
