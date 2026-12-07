"""A pipe's properties, source and file patterns: pure functions, no I/O.

The LakeSpace engine parses ``CREATE PIPE``; this module holds the property
and file-pattern rules the stored pipes still use.
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Sequence
from dataclasses import dataclass

from app.sql_frontend.errors import SemanticError

#: Defaults are the StarRocks ones: poll every 300 s, at most 1 GB or 256 files a batch.
DEFAULT_POLL_INTERVAL = 300

DEFAULT_BATCH_SIZE = 1024**3

DEFAULT_BATCH_FILES = 256

MAX_POLL_INTERVAL = 86400

MAX_BATCH_FILES = 100000

PROPERTY_NAMES = ("AUTO_INGEST", "POLL_INTERVAL", "BATCH_SIZE", "BATCH_FILES")

_SIZE_UNITS = {
    "": 1, "B": 1, "K": 1024, "KB": 1024, "M": 1024**2, "MB": 1024**2,
    "G": 1024**3, "GB": 1024**3, "T": 1024**4, "TB": 1024**4,
}






class PipeDefinitionError(SemanticError):
    """The pipe statement cannot be run as written; the message says why."""



@dataclass(frozen=True, slots=True)
class PipeProperties:
    auto_ingest: bool = True
    poll_interval: int = DEFAULT_POLL_INTERVAL
    batch_size: int = DEFAULT_BATCH_SIZE
    batch_files: int = DEFAULT_BATCH_FILES

    def as_text(self) -> dict[str, str]:
        return {
            "AUTO_INGEST": "TRUE" if self.auto_ingest else "FALSE",
            "POLL_INTERVAL": str(self.poll_interval),
            "BATCH_SIZE": format_size(self.batch_size),
            "BATCH_FILES": str(self.batch_files),
        }



def parse_size(value: str) -> int:
    match = re.fullmatch(r"\s*(\d+)\s*([A-Za-z]*)\s*", value)
    if not match or match.group(2).upper() not in _SIZE_UNITS:
        raise PipeDefinitionError(
            f"BATCH_SIZE must be a size such as 1GB, 512MB or 1048576, not {value!r}"
        )
    size = int(match.group(1)) * _SIZE_UNITS[match.group(2).upper()]
    if size <= 0:
        raise PipeDefinitionError("BATCH_SIZE must be greater than zero")
    return size



def format_size(size: int) -> str:
    for unit in ("TB", "GB", "MB", "KB"):
        if size % _SIZE_UNITS[unit] == 0:
            return f"{size // _SIZE_UNITS[unit]}{unit}"
    return str(size)



def _positive(name: str, value: str, upper: int) -> int:
    if not re.fullmatch(r"\s*\d+\s*", value) or not 0 < int(value) <= upper:
        raise PipeDefinitionError(f"{name} must be a whole number from 1 to {upper}")
    return int(value)



def parse_properties(
    pairs: Iterable[tuple[str, str]], base: PipeProperties | None = None,
) -> PipeProperties:
    """Apply ``"KEY" = "value"`` pairs to ``base`` (the defaults when ``None``)."""
    current = base or PipeProperties()
    auto_ingest, poll_interval = current.auto_ingest, current.poll_interval
    batch_size, batch_files = current.batch_size, current.batch_files
    seen: set[str] = set()
    for raw_key, value in pairs:
        key = raw_key.strip().upper()
        if key in seen:
            raise PipeDefinitionError(f"Property {key} is given twice")
        seen.add(key)
        if key == "AUTO_INGEST":
            if value.strip().upper() not in {"TRUE", "FALSE"}:
                raise PipeDefinitionError("AUTO_INGEST must be TRUE or FALSE")
            auto_ingest = value.strip().upper() == "TRUE"
        elif key == "POLL_INTERVAL":
            poll_interval = _positive(key, value, MAX_POLL_INTERVAL)
        elif key == "BATCH_SIZE":
            batch_size = parse_size(value)
        elif key == "BATCH_FILES":
            batch_files = _positive(key, value, MAX_BATCH_FILES)
        else:
            raise PipeDefinitionError(
                f"Unknown pipe property {raw_key!r}; use " + ", ".join(PROPERTY_NAMES)
            )
    return PipeProperties(auto_ingest, poll_interval, batch_size, batch_files)



def split_name(parts: Sequence[str], database: str | None, what: str) -> tuple[str, str]:
    if len(parts) == 2:
        return parts[0], parts[1]
    if len(parts) == 1 and database:
        return database, parts[0]
    if len(parts) == 1:
        raise PipeDefinitionError(f"Select a database, or name the {what} as database.name")
    raise PipeDefinitionError(f"A {what} name has at most two parts: database.name")
