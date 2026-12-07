"""The Engine Port: the boundary between LakeSpace's Python app and its SQL engine.

ADR-001 (docs/architecture/native-engine/ADR-001-engine-strategy.md) keeps the
app, Studio and Dataviz in Python and moves the engine and SQL layer to Rust
later. This port is the call surface that move keeps stable: the app asks the
engine for a session *as the caller*, runs SQL that ``sql_frontend`` already
parsed, bound and authorized, reads catalog metadata and output schemas as the
caller, asks which capabilities the engine proves, and runs proven
transactions. It holds no parser, binder or planner logic; those stay in
``sql_frontend`` until an approved Rust frontend replaces it.

Identity rules from the root contract hold at this boundary:

* a session is opened with the caller's own engine login, never a root,
  system or service credential substituted for the caller;
* every statement names exactly one active role (``execute`` refuses none);
* credentials pass through and are never kept on the session or in results.

StarRocks (``app.sql_frontend.engine.starrocks``) is the default
implementation and LakeSpace (``app.sql_frontend.engine.lakespace``) the other;
``LAKESPACE_ENGINE`` selects one per deployment (``selection.py``).
"""

from __future__ import annotations

import asyncio
import re
from collections.abc import Callable, Mapping, Sequence
from contextlib import AbstractAsyncContextManager, AbstractContextManager
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Protocol, runtime_checkable

if TYPE_CHECKING:
    from app.modules.access_control.role_activation import RoleAssignments
    from app.modules.access_control.security_context import SecurityContext
    from app.modules.query.repository import QueryResult, RowSink
    from app.sql_frontend.binding.models import BoundColumn, BoundTable
    from app.sql_frontend.capabilities.starrocks import EngineCapabilities
    from app.sql_frontend.context import ExecutionContext
    from app.sql_frontend.engine.analysis import StatementAnalysis
    from app.sql_frontend.engine.autopilot import AutopilotStructure
    from app.sql_frontend.engine.dataset import DatasetQuery
    from app.sql_frontend.engine.expressions import AnalyzedExpressions
    from app.sql_frontend.engine.joins import AnalyzedJoins
    from app.sql_frontend.execution.transactions import AuditCallback, TransactionRunner
    from app.sql_frontend.parameters import BoundParameters, ParameterSpec


#: The kinds of work a service principal may act as an owner for. Task,
#: Autopilot, automation and Feature View work sign in on LakeSpace; the
#: others are named so later callers keep this shape (W5 R7).
WORK_KINDS = (
    "task", "autopilot", "autopilot-sandbox", "automation", "pipe", "delegation", "feature_view",
)
_WORK = re.compile(rf"(?:{'|'.join(WORK_KINDS)}):\S+")


class ServicePrincipalRefused(PermissionError):
    """A service-principal session could not be opened as asked.

    The message is safe to show: it never carries a credential or an engine
    error's text.
    """


@dataclass(frozen=True)
class ActingAs:
    """The owner a service principal acts as, and for which work.

    ``role`` is the role the owner's work runs under, as the work records it;
    there is no fallback to the owner's default role. ``work`` is a typed
    reference, ``<kind>:<id>`` with a kind from ``WORK_KINDS``. An engine that
    signs in by identity needs both and refuses without them; StarRocks
    impersonates the owner and leaves the role to the session.
    """

    owner: str
    role: str | None = None
    work: str | None = None

    enrollment_id: str | None = None
    enrollment_revision: int | None = None
    security_context_version: int | None = None

    sandbox_database: str | None = None

    #: The scheduler's check of a task's stream condition (W5 R7): on the
    #: LakeSpace engine the session may only run ``SHOW STREAMS``.
    stream_trigger_check: bool = False

    def __post_init__(self) -> None:
        if self.stream_trigger_check and self.work_kind != "task":
            raise ServicePrincipalRefused("A stream trigger check is a task's")
        if (self.work_kind == "autopilot-sandbox") != bool(self.sandbox_database):
            raise ServicePrincipalRefused("Sandbox work requires its enrolled database")
        if self.work_kind in {"autopilot", "autopilot-sandbox"}:
            if not self.role or not self.enrollment_id or (
                type(self.enrollment_revision) is not int or self.enrollment_revision < 1
                or type(self.security_context_version) is not int
                or self.security_context_version < 1
            ):
                raise ServicePrincipalRefused("Autopilot work requires a role and enrollment")
        elif any(v is not None for v in (self.enrollment_id, self.enrollment_revision,
                                         self.security_context_version)):
            raise ServicePrincipalRefused("Only Autopilot work carries an enrollment")
        if not self.owner or self.role == "":
            raise ServicePrincipalRefused("acting as an owner names the owner and its role")
        if self.work is not None and not _WORK.fullmatch(self.work):
            raise ServicePrincipalRefused("acting as an owner needs a typed work reference")

    @property
    def work_kind(self) -> str | None:
        return self.work.split(":", 1)[0] if self.work else None

class AnalysisUnavailable(RuntimeError):
    """This engine's sessions do not analyse statements (``analyze``)."""


class EngineCursor(Protocol):
    """The narrow cursor surface owners use on a caller's session.

    DB-API shaped so existing owners keep their statement flow. A LakeSpace engine
    implementation provides the same surface over its own protocol.
    """

    @property
    def description(self) -> Any: ...

    @property
    def rowcount(self) -> int: ...

    async def execute(self, sql: str, args: Any = None) -> Any: ...

    async def fetchone(self) -> Any: ...

    async def fetchmany(self, size: int | None = None) -> Any: ...

    async def fetchall(self) -> Any: ...


@runtime_checkable
class EngineSession(Protocol):
    """One authenticated engine session, held as one caller.

    ``handle`` is the implementation's live session, for that implementation
    only. Every owner, including the statement executor, drives a session
    through ``execute``, ``cursor``, ``select_database``, ``wire_values``,
    ``discard`` and ``activate_role``.
    """

    @property
    def principal(self) -> str: ...

    @property
    def handle(self) -> Any: ...

    async def execute(
        self,
        sql: str,
        *,
        role: str,
        database: str | None = None,
        max_rows: int | None = None,
        row_sink: RowSink | None = None,
        parameters: BoundParameters | None = None,
    ) -> QueryResult: ...

    def cursor(
        self, *, streaming: bool = False, dicts: bool = False
    ) -> AbstractAsyncContextManager[EngineCursor]:
        """A cursor on this session.

        ``streaming`` reads rows without buffering them; ``dicts`` returns each
        row as a mapping of column name to value.
        """
        ...

    async def select_database(self, name: str) -> None:
        """Make ``name`` the session's current database."""
        ...

    def pin_to_client(self) -> None:
        """Keep this engine session bound to a stateful client until it disconnects."""
        ...

    def discard(self) -> None:
        """Close the session so it is never reused, for example after an unknown commit."""
        ...

    async def catalog_lineage(self, request: dict[str, Any]) -> dict[str, Any]: ...

    async def prepare_dataset(self, sql: str, specs: tuple[ParameterSpec, ...],
                              bound: BoundParameters | None = None) -> DatasetQuery:
        """Describe a governed composable SELECT with private typed value slots."""
        ...

    async def autopilot_structure(self, sql: str, *, mapping: Mapping[str, str] | None = None,
                                  sandbox: str | None = None) -> AutopilotStructure:
        ...

    async def verify_semantic_query(self, expected: str, supplied: str) -> bool:
        ...

    async def prepare_worksheet(self, sql: str, schema: str | None) -> StatementAnalysis: ...

    async def execute_worksheet(
        self, sql: str, *, role: str, affected_rows: bool, max_rows: int | None,
    ) -> QueryResult: ...

    async def analyze(
        self, sql: str, *, bind: bool = False, names: Mapping[str, str] | None = None,
        references: bool = False,
    ) -> StatementAnalysis:
        """Parse, validate and classify ``sql`` as this session, without running it.

        The engine's own frontend answers (STATEMENT_ANALYSIS.md): names
        resolve in the session's database and schema, and ``bind`` reads a
        query's output columns under its active role; with ``bind``,
        ``references`` adds each query's column references per table. On an engine whose
        ``analyzes_statements`` is false it raises ``AnalysisUnavailable``;
        nothing falls back to the app's grammar.
        """
        ...

    async def analyze_expressions(self, expressions: Sequence[str]) -> AnalyzedExpressions:
        """Semantic model expressions read by the engine's grammar, one each.

        Column spans, outermost aggregates, refusals and syntax errors
        (STATEMENT_ANALYSIS.md, ``AnalyzeExpressions``). Nothing is read. On
        an engine whose ``analyzes_statements`` is false it raises
        ``AnalysisUnavailable``.
        """
        ...

    async def analyze_joins(self, statements: Sequence[tuple[str, str | None]]) -> AnalyzedJoins:
        """Column equalities between named tables, per ``(sql, default database)``.

        Join discovery's reading of query history (STATEMENT_ANALYSIS.md,
        ``AnalyzeJoins``). Syntax only: nothing is bound or read. On an engine
        whose ``analyzes_statements`` is false it raises ``AnalysisUnavailable``.
        """
        ...

    async def analyze_audit_text(self, statements: Sequence[str]) -> tuple[str | None, ...]:
        """Each stored statement's literal-free text, or ``None`` for "Statement hidden".

        The Audit screen's display (STATEMENT_ANALYSIS.md, ``AnalyzeAuditText``).
        Syntax only. On an engine whose ``analyzes_statements`` is false it
        raises ``AnalysisUnavailable``.
        """
        ...

    def wire_values(self, enabled: bool) -> AbstractContextManager[bool]:
        """While active, results keep the engine's wire encoding for a MySQL-wire client.

        Yields whether the mode applies; an implementation without a wire
        encoding yields ``False`` and results are decoded as usual.
        """
        ...

    async def activate_role(
        self, requested_role: str | None, *, known_default_role: str | None = None
    ) -> tuple[str, RoleAssignments]:
        """Activate exactly one role for this session's principal and verify it.

        ``None`` activates the principal's explicit default role. Fails closed
        (``RoleActivationError``) on an ambiguous, missing or unconfirmed role.
        """
        ...


class EngineAdmin(Protocol):
    """Privileged engine administration for one stated purpose.

    Separate from caller and service-principal sessions; never used for a
    caller's data access. See ``app.sql_frontend.engine.admin``.
    """

    @property
    def purpose(self) -> str: ...

    def connection(self) -> AbstractAsyncContextManager[Any]: ...

    async def execute(self, sql: str, params: list | tuple | None = None) -> dict: ...

    async def change(
        self, sql: str, *, action: str, object_type: str, object_name: str,
        params: list | tuple | None = None,
    ) -> dict: ...

    async def open_root_connection(self, **options: Any) -> Any: ...

    async def start(self) -> None: ...

    async def session_time_zone(self) -> str | None: ...

    async def apply_global_time_zone(self) -> None: ...

    async def stop(self) -> None: ...


class Engine(Protocol):
    """The SQL engine LakeSpace runs governed user SQL on."""

    @property
    def name(self) -> str: ...

    @property
    def signs_in_by_identity(self) -> bool:
        """Whether a caller's session opens by identity assertion, without a password."""
        ...

    @property
    def records_catalog_lineage(self) -> bool: ...

    @property
    def binds_dataset_queries(self) -> bool: ...

    @property
    def analyzes_autopilot(self) -> bool: ...

    @property
    def verifies_semantic_queries(self) -> bool: ...

    @property
    def guards_worksheets(self) -> bool: ...

    @property
    def serves_ai_functions(self) -> bool:
        """Whether the engine answers the ``AI_*`` SQL functions itself, from
        the app's internal function API (W5 R9), so no engine function is
        installed or observed for them."""
        ...

    @property
    def analyzes_statements(self) -> bool:
        """Whether its sessions answer ``analyze`` (W5 R11). A consumer of the
        app's grammar moves to ``analyze`` where this holds, and keeps its
        current path elsewhere until the grammar is deleted at W5."""
        ...

    def connect_as_caller(
        self,
        username: str,
        password: str,
        *,
        database: str | None = None,
        identity: SecurityContext | None = None,
    ) -> AbstractAsyncContextManager[EngineSession]:
        """The caller's own session.

        ``identity`` is the caller's security context (active role, version,
        session). An engine that opens sessions by identity assertion needs it
        and, when it is not given, takes the actor bound to the request; an
        engine that signs in with the caller's login ignores it.
        """
        ...

    def connect_as_service_principal(
        self,
        principal: str,
        password: str,
        *,
        purpose: str,
        role: str | None = None,
        acting_as: ActingAs | None = None,
    ) -> AbstractAsyncContextManager[EngineSession]:
        """A session as one of LakeSpace's own service principals, for ``purpose``.

        ``role`` is the service's own role. With ``acting_as`` (the task
        worker only) the session runs as that owner for that work. An engine
        that signs in by identity needs ``role``, and refuses work it cannot
        act for, raising ``ServicePrincipalRefused``.
        """
        ...

    def adopt_authenticated(
        self, principal: str, reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> EngineSession: ...

    def admin(self, purpose: str) -> EngineAdmin: ...

    async def capabilities(self) -> EngineCapabilities: ...

    def catalog(
        self, context: ExecutionContext, password: Callable[[], str]
    ) -> Any: ...

    async def describe_table_projection(
        self, table: BoundTable, columns: tuple[str, ...], context: ExecutionContext
    ) -> tuple[BoundColumn, ...]: ...

    def output_schema(self, result: QueryResult) -> tuple[BoundColumn, ...]: ...

    def transaction_runner(
        self,
        open_session: Callable[[ExecutionContext], AbstractAsyncContextManager[Any]],
        audit: AuditCallback,
    ) -> TransactionRunner: ...

