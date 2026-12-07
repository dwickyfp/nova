from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from app.sql_frontend.parser import ParsedStatement


@dataclass(frozen=True, slots=True)
class Statement:
    parsed: ParsedStatement = field(repr=False, compare=False)


@dataclass(frozen=True, slots=True)
class NativeStatement(Statement):
    pass


@dataclass(frozen=True, slots=True)
class ParameterizedQueryStatement(NativeStatement):
    """A read query with declared value inputs supplied outside its SQL text."""


@dataclass(frozen=True, slots=True)
class QuerySchemaStatement(NativeStatement):
    """Engine-authorized output metadata without physical row execution."""


@dataclass(frozen=True, slots=True)
class StreamStatement(Statement):
    operation: str
    name: tuple[str, ...] | None = None
    source: tuple[str, ...] | None = None
    if_exists: bool = False
    if_not_exists: bool = False
    #: ``CREATE STREAM … APPEND_ONLY = TRUE``; Standard when absent or FALSE.
    append_only: bool = False
    #: ``CREATE OR REPLACE STREAM``.
    or_replace: bool = False
    #: ``CREATE STREAM … SHOW_INITIAL_ROWS = TRUE``: the first read returns the
    #: source's rows at creation as inserts.
    show_initial_rows: bool = False


@dataclass(frozen=True, slots=True)
class CatalogStatement(Statement):
    """A LakeSpace Catalog DDL statement (connections, foreign catalogs, refresh)."""

    operation: str
    name: str | None = None
    connection: str | None = None
    schema: str | None = None
    relation: str | None = None
    clauses: tuple[tuple[str, str], ...] = ()
    properties: tuple[tuple[str, str], ...] = ()
    comment: str | None = None
    if_exists: bool = False
    if_not_exists: bool = False


@dataclass(frozen=True, slots=True)
class StageAwareStatement(Statement):
    pass


@dataclass(frozen=True, slots=True)
class CreateTaskStatement(Statement):
    pass


@dataclass(frozen=True, slots=True)
class ExecuteTaskStatement(Statement):
    pass


@dataclass(frozen=True, slots=True)
class TaskLifecycleStatement(Statement):
    """ALTER TASK, SHOW TASKS or DESCRIBE TASK: LakeSpace tasks first, else the engine's."""


@dataclass(frozen=True, slots=True)
class DropTaskStatement(Statement):
    """A LakeSpace task when one has this name, otherwise the engine's own DROP TASK."""


@dataclass(frozen=True, slots=True)
class CreateMLModelStatement(Statement):
    pass


@dataclass(frozen=True, slots=True)
class MLPredictStatement(Statement):
    call: Any = field(repr=False)


@dataclass(frozen=True, slots=True)
class MLMaterializeStatement(Statement):
    pass


@dataclass(frozen=True, slots=True)
class MLForecastStatement(Statement):
    pass


@dataclass(frozen=True, slots=True)
class SecurityStatement(Statement):
    pass


@dataclass(frozen=True, slots=True)
class ForcePasswordChangeStatement(Statement):
    pass


@dataclass(frozen=True, slots=True)
class MergeClause:
    """One ``WHEN [NOT] MATCHED`` clause; expressions are SQL sliced from the source.

    ``kind`` is ``update``, ``delete`` or ``insert``. A ``None`` value or
    assignment means ``DEFAULT``.
    """

    kind: str
    condition: str | None = None
    assignments: tuple[tuple[str, str | None], ...] = ()
    columns: tuple[str, ...] | None = None
    values: tuple[str | None, ...] = ()
    reads_target: bool = False


@dataclass(frozen=True, slots=True)
class MergeStatement(Statement):
    """``MERGE INTO``. ``keys`` pairs each target column the ``ON`` condition
    equates with the source SQL it equals; ``None`` when ``ON`` is not a
    conjunction of such equalities."""

    target: tuple[str, ...] = ()
    target_sql: str = ""
    target_alias: str | None = None
    source_sql: str = ""
    source_alias: str | None = None
    source_name: tuple[str, ...] = ()
    on_sql: str = ""
    keys: tuple[tuple[str, str], ...] | None = None
    clauses: tuple[MergeClause, ...] = ()


@dataclass(frozen=True, slots=True)
class PipeStatement(Statement):
    """``CREATE``/``ALTER``/``DROP PIPE``, ``SHOW PIPES`` or ``DESC PIPE``: a LakeSpace pipe.

    ``operation`` is ``create``, ``drop``, ``alter``, ``show`` or ``describe``.
    """

    operation: str = ""
