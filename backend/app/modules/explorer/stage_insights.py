"""A stage's insights, access and file inspection (LakeSpace frame 06).

Every function here takes a stage registration the caller has already been
authorized to read (``stages.router._authorized_stage``): files are listed and
read through the stage service after Ranger allowed the caller's active role.

* **Insights**: the stage's files (a bounded recursive listing), the files the
  caller's statement audit reads most (``@stage/path``, own statements or all
  for an administration role), the roles behind those statements, and the
  pipes of the caller's active role that load from the stage.
* **Access**: the roles enabled Data Access rules allow to read and to write
  the stage, with the same privilege mapping the stage gate uses
  (``stages.access.check_stage_access``). A security administration role sees
  every role; anyone else only their own.
* **Inspection**: CSV header and delimiter from the first bytes of the file,
  a row estimate from the bytes per line; a Parquet row count from its footer;
  Iceberg table metadata (data files, size, records, snapshot) from a
  ``*.metadata.json`` file. Only bounded byte ranges are read, never the file.
"""

from __future__ import annotations

import csv
import fnmatch
import io
import json
import re
import struct
from collections import Counter
from datetime import UTC, datetime, timedelta
from typing import Any

from pydantic import BaseModel, Field

from app.common.metadata_audit import AuditReader, audit_filter
from app.core.metadata_scope import actor_for, metadata_transaction

from .schemas import RankedItem
from .usage import MAX_EVENTS, scope_of

#: The most files one insights answer lists.
MAX_FILES = 10_000
#: Bytes of a delimited file read to detect its layout.
SAMPLE_BYTES = 64 * 1024
#: The largest Parquet footer or Iceberg metadata file read.
MAX_METADATA_BYTES = 4 * 1024 * 1024

_READ = frozenset({"SELECT", "INSERT", "ALL"})
_WRITE = frozenset({"INSERT", "ALL"})
_DELIMITERS = {",": "Comma", "\t": "Tab", ";": "Semicolon", "|": "Pipe"}
_FORMATS = (
    ("CSV", re.compile(r"\.(csv|tsv|txt)(\.gz)?$", re.IGNORECASE)),
    ("Parquet", re.compile(r"\.parquet$", re.IGNORECASE)),
    ("JSON", re.compile(r"\.(json|jsonl|ndjson)(\.gz)?$", re.IGNORECASE)),
)


def file_format(name: str) -> str:
    return next((label for label, pattern in _FORMATS if pattern.search(name)), "Other")


class StageFormat(BaseModel):
    format: str
    files: int
    bytes: int


class StagePipe(BaseModel):
    name: str
    target_table: str | None = None
    #: The stage path the pipe reads, such as ``crm/orders_*.csv``.
    path: str | None = None


class StageInsightsResponse(BaseModel):
    days: int
    scope: str
    files: int
    bytes: int
    #: The listing stopped at ``MAX_FILES``; the figures are lower bounds.
    truncated: bool = False
    last_upload_at: datetime | None = None
    formats: list[StageFormat] = Field(default_factory=list)
    #: Paths inside the stage, most read first.
    most_queried: list[RankedItem] = Field(default_factory=list)
    top_roles: list[RankedItem] = Field(default_factory=list)
    loaded_by: list[StagePipe] = Field(default_factory=list)


class StageGrant(BaseModel):
    role: str
    privileges: list[str]
    read: bool
    write: bool
    members: int | None = None
    granted_by: str | None = None


class StageAccessResponse(BaseModel):
    scope: str
    grants: list[StageGrant]


class IcebergMetadata(BaseModel):
    data_files: int | None = None
    bytes: int | None = None
    records: int | None = None
    snapshot_id: str | None = None
    snapshot_at: datetime | None = None


class StageFileInspection(BaseModel):
    path: str
    format: str
    size: int | None = None
    rows_estimate: int | None = None
    #: Whether the first line reads as column names; ``None`` when not delimited.
    header: bool | None = None
    #: ``Comma``, ``Tab``, ``Semicolon`` or ``Pipe``.
    delimiter: str | None = None
    loaded_by: list[str] = Field(default_factory=list)
    iceberg: IcebergMetadata | None = None


# ── statements ────────────────────────────────────────────────────────────


def stage_paths(sql: str, stage: str, database: str) -> set[str]:
    """Paths ``sql`` reads as ``@stage/path`` (or ``@database.stage/path``)."""
    pattern = re.compile(
        rf"@(?:`?{re.escape(database)}`?\.)?`?{re.escape(stage)}`?(?![\w])(/[^\s'\";)`,]*)?",
        re.IGNORECASE,
    )
    return {(match.group(1) or "/").lstrip("/") or "/" for match in pattern.finditer(sql)}


async def _statements(user: dict, stage: str, since: datetime) -> list[dict]:
    async with metadata_transaction(actor_for(user), read_only=True) as scope:
        return await AuditReader(scope.connection).events(
            audit_filter(event_type="query", since=since, sql_contains_any=(f"@{stage}",),
                         sql_present=True),
            ("event_time", "user_name", "active_role", "sql_text", "status"),
            limit=MAX_EVENTS,
        )


def pipe_path(definition: str, stage: str, database: str) -> str | None:
    """The stage path a pipe definition reads, or ``None`` when it reads another source."""
    paths = stage_paths(definition, stage, database)
    return sorted(paths)[0] if paths else None


def loads(pattern: str | None, path: str) -> bool:
    """Whether a pipe reading ``pattern`` (``crm/orders_*.csv``, a folder, ``/``) loads ``path``."""
    if pattern is None:
        return False
    if pattern in ("/", "") or pattern.endswith("/"):
        return path.startswith(pattern.lstrip("/"))
    return fnmatch.fnmatchcase(path, pattern) or path.startswith(pattern.rstrip("/") + "/")


async def stage_pipes(user: dict, database: str, stage: str) -> list[StagePipe]:
    """Pipes of the caller's active role that read from the stage."""
    from app.modules.pipes.views import explorer_pipes

    out = []
    for pipe in await explorer_pipes(user, database):
        path = pipe_path(str(pipe.get("create_ddl") or ""), stage, database)
        if path is not None:
            out.append(StagePipe(name=str(pipe["name"]), target_table=pipe.get("target_table"),
                                 path=path))
    return sorted(out, key=lambda item: item.name)


def summarize(
    files: list[dict], rows: list[dict], stage: str, database: str
) -> dict[str, Any]:
    """The figures of the Insights tab from a listing and the caller's statements."""
    formats: dict[str, list[int]] = {}
    for item in files:
        counts = formats.setdefault(file_format(item["name"]), [0, 0])
        counts[0] += 1
        counts[1] += int(item["size"] or 0)
    latest = max((item["last_modified"] for item in files if item.get("last_modified")),
                 default=None)
    paths: Counter[str] = Counter()
    roles: Counter[str] = Counter()
    for row in rows:
        if str(row.get("status") or "").upper() == "ERROR":
            continue
        found = stage_paths(str(row.get("sql_text") or ""), stage, database)
        if not found:
            continue
        for path in found:
            paths[path] += 1
        if row.get("active_role"):
            roles[str(row["active_role"])] += 1
    order = {label: index for index, (label, _) in enumerate(_FORMATS)}
    return {
        "files": len(files),
        "bytes": sum(int(item["size"] or 0) for item in files),
        "last_upload_at": datetime.fromisoformat(latest) if latest else None,
        "formats": [
            StageFormat(format=label, files=counts[0], bytes=counts[1])
            for label, counts in sorted(formats.items(), key=lambda kv: order.get(kv[0], 9))
        ],
        "most_queried": [RankedItem(label=label, count=count)
                         for label, count in paths.most_common(5)],
        "top_roles": [RankedItem(label=label, count=count)
                      for label, count in roles.most_common(5)],
    }


async def stage_insights(
    user: dict, stage_row: dict, database: str, stage: str, days: int,
    now: datetime | None = None,
) -> StageInsightsResponse:
    from app.modules.stages.service import stage_service

    since = (now or datetime.now(UTC)) - timedelta(days=days)
    files, truncated = await stage_service.scan_files(stage_row, MAX_FILES)
    rows = await _statements(user, stage, since)
    return StageInsightsResponse(
        days=days,
        scope=scope_of(user),
        truncated=truncated,
        loaded_by=await stage_pipes(user, database, stage),
        **summarize(files, rows, stage, database),
    )


# ── access ────────────────────────────────────────────────────────────────


def stage_grants(
    policies: list[dict[str, Any]], roles: list[dict[str, Any]], stage_row: dict
) -> list[StageGrant]:
    """Roles the stage gate lets read or write, from enabled access rules.

    The gate checks the stage's ``database.schema`` scope in the internal
    catalog, so a rule counts when its catalog, database and table values
    match that scope exactly or by ``*`` (as ``effective_access`` matches).
    """
    from app.modules.access_control.service import access_control_service

    scope = ("default_catalog", str(stage_row["database_name"]), str(stage_row["schema_name"]))
    members = {str(role.get("name")): len(role.get("users") or []) for role in roles}
    found: dict[str, dict[str, Any]] = {}
    for policy in policies:
        if not policy.get("isEnabled", True) or int(policy.get("policyType", 0)) != 0:
            continue
        if not access_control_service._resource_matches(policy, *scope):
            continue
        for item in policy.get("policyItems") or []:
            privileges = {
                str(access.get("type", "")).upper()
                for access in item.get("accesses") or []
                if access.get("isAllowed", True)
            }
            for role in item.get("roles") or []:
                entry = found.setdefault(str(role), {"privileges": set(), "by": None})
                entry["privileges"] |= privileges
                entry["by"] = entry["by"] or policy.get("updatedBy") or policy.get("createdBy")
    grants = [
        StageGrant(role=role, privileges=sorted(entry["privileges"]),
                   read=bool(entry["privileges"] & _READ), write=bool(entry["privileges"] & _WRITE),
                   members=members.get(role), granted_by=entry["by"])
        for role, entry in found.items()
    ]
    return sorted((grant for grant in grants if grant.read or grant.write),
                  key=lambda grant: grant.role)


async def stage_access(user: dict, stage_row: dict) -> StageAccessResponse:
    from app.modules.access_control.service import access_control_service

    from .access import _is_security_admin

    grants = stage_grants(
        await access_control_service.list_managed_policies(),
        await access_control_service.list_roles(),
        stage_row,
    )
    if _is_security_admin(user):
        return StageAccessResponse(scope="all", grants=grants)
    role = str(user.get("active_role") or "")
    own = [grant for grant in grants if grant.role == role]
    return StageAccessResponse(scope="own", grants=own)


# ── inspection ────────────────────────────────────────────────────────────


def sniff_delimited(sample: bytes, size: int) -> tuple[bool | None, str | None, int | None]:
    """Header, delimiter name and a row estimate from the first bytes of a file."""
    text = sample.decode("utf-8", errors="replace")
    complete = text if len(sample) >= size else text[: text.rfind("\n") + 1] or text
    lines = [line for line in complete.splitlines() if line.strip()]
    if not lines:
        return None, None, 0
    delimiter: str | None
    try:
        dialect = csv.Sniffer().sniff("\n".join(lines[:50]), delimiters="".join(_DELIMITERS))
        delimiter = dialect.delimiter
    except csv.Error:
        counts = {d: lines[0].count(d) for d in _DELIMITERS}
        delimiter = max(counts, key=lambda d: counts[d]) if any(counts.values()) else None
    header: bool | None
    try:
        header = csv.Sniffer().has_header("\n".join(lines[:50])) if len(lines) > 1 else None
    except csv.Error:
        header = None
    if header is None and delimiter:
        first = next(csv.reader(io.StringIO(lines[0]), delimiter=delimiter), [])
        header = bool(first) and all(re.fullmatch(r"[A-Za-z_][\w ]*", cell.strip() or "0")
                                     for cell in first)
    rows: int | None
    if len(sample) >= size:
        rows = len(lines)
    else:
        consumed = len(complete.encode("utf-8"))
        rows = round(size / (consumed / len(lines))) if consumed else None
    if rows is not None and header:
        rows = max(0, rows - 1)
    return header, _DELIMITERS.get(delimiter or ""), rows


def parquet_rows(tail: bytes, size: int) -> int | None:
    """Rows in a Parquet file from its footer (``tail`` holds the footer and trailer)."""
    import pyarrow.parquet as pq

    if len(tail) < 8 or tail[-4:] != b"PAR1":
        return None
    (length,) = struct.unpack("<I", tail[-8:-4])
    if length + 8 > len(tail) or length + 12 > size:
        return None
    footer = tail[-8 - length:]
    try:
        return int(pq.read_metadata(io.BytesIO(b"PAR1" + footer)).num_rows)
    except Exception:  # noqa: BLE001 - a damaged footer is "not known"
        return None


def iceberg_metadata(raw: bytes) -> IcebergMetadata | None:
    """The current snapshot of an Iceberg table metadata file."""
    try:
        document = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(document, dict) or "format-version" not in document:
        return None
    current = document.get("current-snapshot-id")
    snapshot = next((item for item in document.get("snapshots") or []
                     if item.get("snapshot-id") == current), None)
    if snapshot is None:
        return IcebergMetadata(data_files=0, bytes=0, records=0)
    summary = snapshot.get("summary") or {}

    def number(key: str) -> int | None:
        try:
            return int(summary[key])
        except (KeyError, TypeError, ValueError):
            return None

    stamp = snapshot.get("timestamp-ms")
    return IcebergMetadata(
        data_files=number("total-data-files"),
        bytes=number("total-files-size"),
        records=number("total-records"),
        snapshot_id=str(current),
        snapshot_at=datetime.fromtimestamp(stamp / 1000, tz=UTC)
        if isinstance(stamp, (int, float)) else None,
    )


async def inspect_file(
    user: dict, stage_row: dict, database: str, stage: str, path: str
) -> StageFileInspection:
    from app.modules.stages.service import stage_service

    size = await stage_service.file_size(stage_row, path)
    kind = file_format(path)
    result = StageFileInspection(path=path, format=kind, size=size)
    if path.endswith(".metadata.json") and size <= MAX_METADATA_BYTES:
        result.format = "Iceberg metadata"
        result.iceberg = iceberg_metadata(
            await stage_service.read_range(stage_row, path, 0, size)
        )
        if result.iceberg is not None:
            result.rows_estimate = result.iceberg.records
    elif kind == "CSV" and not path.lower().endswith(".gz") and size:
        sample = await stage_service.read_range(stage_row, path, 0, min(size, SAMPLE_BYTES))
        result.header, result.delimiter, result.rows_estimate = sniff_delimited(sample, size)
    elif kind == "Parquet" and size > 12:
        tail = await stage_service.read_range(stage_row, path, -min(size, 64 * 1024), 0)
        if len(tail) >= 8 and tail[-4:] == b"PAR1":
            (length,) = struct.unpack("<I", tail[-8:-4])
            if len(tail) < length + 8 and length + 12 <= min(size, MAX_METADATA_BYTES):
                tail = await stage_service.read_range(stage_row, path, -(length + 8), 0)
        result.rows_estimate = parquet_rows(tail, size)
    result.loaded_by = [
        pipe.name for pipe in await stage_pipes(user, database, stage) if loads(pipe.path, path)
    ]
    return result
