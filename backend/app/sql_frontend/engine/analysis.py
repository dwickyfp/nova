"""The gateway's statement analysis (R11, ``lakespace-analysis/1``).

``GatewaySession.analyze`` sends a script to the gateway's
``AnalyzeStatements`` action, which parses, validates and classifies it with
the engine's own SQL frontend (ADR-002) for the session's principal and
active role, without running anything. This module reads the result into
frozen dataclasses. Moving the app's consumers (read-only guard, security
classification, MySQL proxy, Dataviz, lineage) onto it is separate work;
nothing here falls back to the ANTLR grammar.

Spans are byte offsets into the UTF-8 text that was sent: slice the encoded
text, not the Python string, when it holds non-ASCII characters
(``StatementAnalysis.text``). The gateway never echoes the text.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, fields
from typing import Any

from app.sql_frontend.analysis.effects import PlanEffects

REQUEST_FORMAT = "lakespace-analyze-request/1"
FORMAT = "lakespace-analysis/1"
ACTION = "AnalyzeStatements"


class AnalysisFormatError(ValueError):
    """The gateway answered something that is not a ``lakespace-analysis/1``."""


@dataclass(frozen=True)
class AnalysisError:
    code: str
    sqlstate: str
    message: str
    line: int | None = None
    column: int | None = None
    statement_index: int | None = None
    hint: str | None = None
    worksheet_command: str | None = None


@dataclass(frozen=True)
class AnalyzedObject:
    #: ``relation`` (a table or view a query reads), ``table``, ``view``,
    #: ``schema``, ``database``, ``stage``, ``role``, ``connection``, ...
    kind: str
    #: The name as written in the statement.
    written: str
    #: The resolved name: ``(database, schema, name)`` for objects in a
    #: schema, ``(database, schema)``, ``(database,)`` or, for account-level
    #: objects, ``(name,)``. Unquoted parts are folded to lower case.
    name: tuple[str, ...]
    #: ``read``, ``write``, ``create``, ``alter``, ``drop``, ``grant``,
    #: ``usage`` or ``execute``.
    access: str


@dataclass(frozen=True)
class OutputColumn:
    name: str
    #: The LakeSpace type name, for example ``INT`` or ``VARCHAR``.
    type: str
    nullable: bool


@dataclass(frozen=True)
class TableReferences:
    """The columns of one table a bound query uses, in any clause.

    ``table`` is the full ``database.schema.table`` name. The planner reports
    them as the active role, with ``*`` expanded, before row access and
    masking policies apply; an output alias is not a column
    (STATEMENT_ANALYSIS.md, "Column references").
    """

    table: str
    columns: tuple[str, ...]


@dataclass(frozen=True)
class WorksheetRequirements:
    confirmation: bool
    stage_export: bool
    affected_rows: bool
    switch_role: str | None
    refusal: str | None


def _worksheet(value: Any) -> WorksheetRequirements | None:
    if value is None:
        return None
    obj = _require(value, Mapping, "worksheet")
    role = obj.get("switch_role")
    refusal = obj.get("refusal")
    return WorksheetRequirements(
        _require(obj.get("confirmation"), bool, "worksheet.confirmation"),
        _require(obj.get("stage_export"), bool, "worksheet.stage_export"),
        _require(obj.get("affected_rows"), bool, "worksheet.affected_rows"),
        None if role is None else _require(role, str, "worksheet.switch_role"),
        None if refusal is None else _require(refusal, str, "worksheet.refusal"),
    )


@dataclass(frozen=True)
class UserStatement:
    """``CREATE``, ``ALTER`` or ``DROP USER``, which the app applies through its user store."""

    #: ``create``, ``set``, ``unset``, ``reset_password``, ``rename``, ``drop``
    #: or ``other``.
    action: str
    name: str
    #: Upper-case keys; booleans and strings as written, anything else as text.
    properties: Mapping[str, Any]
    unset: tuple[str, ...] = ()
    if_exists: bool = False
    if_not_exists: bool = False
    or_replace: bool = False
    rename_to: str | None = None


@dataclass(frozen=True)
class RoleStatement:
    """``CREATE ROLE``, ``DROP ROLE``, ``GRANT ROLE`` or ``REVOKE ROLE``, which
    the gateway applies to the policy store; the app reads whose roles change."""

    #: ``create``, ``drop``, ``grant`` or ``revoke``.
    action: str
    #: The role as the store names it (``create`` and ``drop``) or as the
    #: session folds it (``grant`` and ``revoke``: lower case unless quoted).
    role: str
    #: ``user`` or ``role`` for ``grant`` and ``revoke``; ``None`` otherwise.
    grantee_kind: str | None = None
    grantee: str | None = None
    if_exists: bool = False
    if_not_exists: bool = False


@dataclass(frozen=True)
class TaskDefinition:
    """A ``CREATE TASK``: the app scheduler keeps Python bodies and mixed graphs."""

    name: str
    #: ``sql`` or ``python``.
    language: str
    #: The SQL statements as the engine prints them, or the Python code.
    body: tuple[str, ...]
    after: tuple[str, ...]
    #: ``{"streams": [...], "connectives": ["and" | "or", ...]}``, or None.
    when: Mapping[str, Any] | None
    #: Upper-case keys: booleans, strings and lists as written; ``SCHEDULE``
    #: as ``{"every": "5 MINUTES"}`` or ``{"cron": ..., "timezone": ...}``.
    properties: Mapping[str, Any]
    or_replace: bool = False
    if_not_exists: bool = False


@dataclass(frozen=True)
class TaskAlteration:
    """An ``ALTER TASK``: the app applies it to a task its scheduler owns."""

    #: ``resume``, ``suspend``, ``set``, ``unset``, ``add_after``,
    #: ``remove_after`` or ``other``.
    action: str
    name: str
    properties: Mapping[str, Any]
    unset: tuple[str, ...] = ()
    after: tuple[str, ...] = ()
    if_exists: bool = False
    #: ``RESUME AFTER '<instant>'``.
    resume_after: str | None = None


@dataclass(frozen=True)
class ModelDefinition:
    """A ``CREATE MODEL ... AS query``: the app trains it after the gateway's
    ``AuthorizeCreateModel``."""

    name: str
    #: Keys as the gateway spells them (``TYPE``, ``TARGET``,
    #: ``TIMESTAMP_COLUMN``, ``SERIES``, ``OPTIONS``, ``COMMENT``); ``OPTIONS``
    #: is a mapping, ``SERIES`` a list.
    properties: Mapping[str, Any]
    #: The training query, as the gateway writes it back.
    query: str
    or_replace: bool = False
    if_not_exists: bool = False


@dataclass(frozen=True)
class ProcedureCall:
    """A ``CALL SYSTEM$<procedure>(...)``: the app answers it as the caller
    (grammar/ddl.md section 12)."""

    #: Upper case, as the gateway names it.
    name: str
    #: Strings and booleans, in order, as the gateway checked them.
    arguments: tuple[str | bool, ...]


@dataclass(frozen=True)
class AnalyzedStatement:
    index: int
    #: Byte offsets into the UTF-8 script, end exclusive, without the ``;``.
    start: int
    end: int
    line: int
    column: int
    #: ``query``, ``insert``, ``delete``, ``create table``, ``use``, ...
    kind: str
    effects: PlanEffects
    read_only: bool
    transaction_control: bool
    session_state: bool
    allowed_in_transaction: bool
    carries_secret: bool
    objects: tuple[AnalyzedObject, ...]
    #: The object the statement writes, creates, alters or drops.
    target: AnalyzedObject | None
    positional_parameters: int
    named_parameters: tuple[str, ...]
    #: A query's output columns, when bound.
    columns: tuple[OutputColumn, ...] | None
    error: AnalysisError | None
    #: User DDL the app applies itself (W5 R11).
    user: UserStatement | None = None
    #: A role statement the gateway applies (CREATE/DROP/GRANT/REVOKE ROLE).
    role: RoleStatement | None = None
    #: A task definition (W5 R11).
    task: TaskDefinition | None = None
    task_alter: TaskAlteration | None = None
    model: ModelDefinition | None = None
    procedure: ProcedureCall | None = None

    worksheet: WorksheetRequirements | None = None
    #: With ``bind`` and ``references``: per table a query reads, the columns
    #: it uses. ``None`` when not asked or not reportable, then
    #: ``references_error`` (a view or a stage) or ``error`` says why.
    references: tuple[TableReferences, ...] | None = None
    references_error: AnalysisError | None = None
    #: With ``bind`` and ``references``: every function the query calls, by
    #: the engine's canonical name, sorted (STATEMENT_ANALYSIS.md). ``None``
    #: when not asked or not reportable, then ``functions_error`` says why (a
    #: table function in ``FROM`` or a step the engine adds).
    functions: tuple[str, ...] | None = None
    functions_error: AnalysisError | None = None

    def objects_with(self, *access: str) -> tuple[AnalyzedObject, ...]:
        """The objects used with one of ``access``."""
        return tuple(o for o in self.objects if o.access in access)


@dataclass(frozen=True)
class StatementAnalysis:
    database: str
    schema: str
    statements: tuple[AnalyzedStatement, ...]
    #: A parse error, which ends the script: ``statements`` is then empty.
    error: AnalysisError | None

    def read_only(self) -> bool:
        """Every statement parsed, passed and only reads."""
        return (
            self.error is None
            and bool(self.statements)
            and all(s.error is None and s.read_only for s in self.statements)
        )

    @staticmethod
    def text(sql: str, statement: AnalyzedStatement) -> str:
        """The statement's text, sliced from the script it was analysed in."""
        return sql.encode()[statement.start : statement.end].decode()


_EFFECT_NAMES = tuple(f.name for f in fields(PlanEffects))


def _require(value: Any, kind: type | tuple[type, ...], what: str) -> Any:
    if not isinstance(value, kind) or (kind is int and isinstance(value, bool)):
        raise AnalysisFormatError(f"{what} is not valid")
    return value


def _error(value: Any) -> AnalysisError | None:
    if value is None:
        return None
    e = _require(value, Mapping, "error")
    position = e.get("position") or {}
    return AnalysisError(
        code=_require(e.get("code"), str, "error.code"),
        worksheet_command=(
            None
            if e.get("worksheet_command") is None
            else _require(e["worksheet_command"], str, "error.worksheet_command")
        ),
        sqlstate=_require(e.get("sqlstate"), str, "error.sqlstate"),
        message=_require(e.get("message"), str, "error.message"),
        line=position.get("line"),
        column=position.get("column"),
        statement_index=e.get("statement_index"),
        hint=e.get("hint"),
    )


def _effects(value: Any) -> PlanEffects:
    e = _require(value, Mapping, "effects")
    if set(e) != set(_EFFECT_NAMES):
        raise AnalysisFormatError("effects do not match PlanEffects")
    return PlanEffects(
        **{name: _require(e[name], bool, f"effects.{name}") for name in _EFFECT_NAMES}
    )


def _object(value: Any) -> AnalyzedObject:
    o = _require(value, Mapping, "object")
    name = _require(o.get("name"), list, "object.name")
    return AnalyzedObject(
        kind=_require(o.get("kind"), str, "object.kind"),
        written=_require(o.get("written"), str, "object.written"),
        name=tuple(_require(p, str, "object.name") for p in name),
        access=_require(o.get("access"), str, "object.access"),
    )


def _statement(value: Any) -> AnalyzedStatement:
    s = _require(value, Mapping, "statement")
    span = _require(s.get("span"), Mapping, "span")
    objects = tuple(_object(o) for o in _require(s.get("objects"), list, "objects"))
    target = s.get("target")
    if target is not None:
        _require(target, int, "target")
        if not 0 <= target < len(objects):
            raise AnalysisFormatError("target is not valid")
    params = _require(s.get("parameters"), Mapping, "parameters")
    columns = s.get("columns")
    return AnalyzedStatement(
        index=_require(s.get("index"), int, "index"),
        start=_require(span.get("start"), int, "span.start"),
        end=_require(span.get("end"), int, "span.end"),
        line=_require(span.get("line"), int, "span.line"),
        column=_require(span.get("column"), int, "span.column"),
        kind=_require(s.get("kind"), str, "kind"),
        worksheet=_worksheet(s.get("worksheet")),
        effects=_effects(s.get("effects")),
        read_only=_require(s.get("read_only"), bool, "read_only"),
        transaction_control=_require(s.get("transaction_control"), bool, "transaction_control"),
        session_state=_require(s.get("session_state"), bool, "session_state"),
        allowed_in_transaction=_require(
            s.get("allowed_in_transaction"), bool, "allowed_in_transaction"
        ),
        carries_secret=_require(s.get("carries_secret"), bool, "carries_secret"),
        objects=objects,
        target=None if target is None else objects[target],
        positional_parameters=_require(params.get("positional"), int, "parameters.positional"),
        named_parameters=tuple(
            _require(n, str, "parameters.named")
            for n in _require(params.get("named"), list, "parameters.named")
        ),
        columns=None
        if columns is None
        else tuple(
            OutputColumn(
                name=_require(c.get("name"), str, "column.name"),
                type=_require(c.get("type"), str, "column.type"),
                nullable=_require(c.get("nullable"), bool, "column.nullable"),
            )
            for c in _require(columns, list, "columns")
        ),
        error=_error(s.get("error")),
        references=_references(s.get("references")),
        references_error=_error(s.get("references_error")),
        functions=None if s.get("functions") is None else _strings(s["functions"], "functions"),
        functions_error=_error(s.get("functions_error")),
        **_detail(s.get("detail")),
    )


def _references(value: Any) -> tuple[TableReferences, ...] | None:
    if value is None:
        return None
    out = []
    for entry in _require(value, list, "references"):
        r = _require(entry, Mapping, "reference")
        out.append(TableReferences(
            table=_require(r.get("table"), str, "reference.table"),
            columns=tuple(
                _require(c, str, "reference.columns")
                for c in _require(r.get("columns"), list, "reference.columns")
            ),
        ))
    return tuple(out)


def _strings(value: Any, what: str) -> tuple[str, ...]:
    return tuple(_require(v, str, what) for v in _require(value, list, what))


def _detail(value: Any) -> dict[str, Any]:
    if value is None:
        return {}
    d = _require(value, Mapping, "detail")
    if "user" in d:
        u = _require(d["user"], Mapping, "detail.user")
        rename = u.get("rename_to")
        return {"user": UserStatement(
            action=_require(u.get("action"), str, "user.action"),
            name=_require(u.get("name"), str, "user.name"),
            properties=dict(_require(u.get("properties", {}), Mapping, "user.properties")),
            unset=_strings(u.get("unset", []), "user.unset"),
            if_exists=bool(_require(u.get("if_exists", False), bool, "user.if_exists")),
            if_not_exists=bool(_require(u.get("if_not_exists", False), bool,
                                        "user.if_not_exists")),
            or_replace=bool(_require(u.get("or_replace", False), bool, "user.or_replace")),
            rename_to=None if rename is None else _require(rename, str, "user.rename_to"),
        )}
    if "role" in d:
        r = _require(d["role"], Mapping, "detail.role")
        action = _require(r.get("action"), str, "role.action")
        kind = r.get("grantee_kind")
        grantee = r.get("grantee")
        if action not in {"create", "drop", "grant", "revoke"}:
            raise AnalysisFormatError("role.action is not valid")
        if (kind is None) != (action in {"create", "drop"}) or (kind is None) != (grantee is None):
            raise AnalysisFormatError("role.grantee is not valid")
        if kind is not None and kind not in {"user", "role"}:
            raise AnalysisFormatError("role.grantee_kind is not valid")
        return {"role": RoleStatement(
            action=action,
            role=_require(r.get("role"), str, "role.role"),
            grantee_kind=None if kind is None else _require(kind, str, "role.grantee_kind"),
            grantee=None if grantee is None else _require(grantee, str, "role.grantee"),
            if_exists=_require(r.get("if_exists", False), bool, "role.if_exists"),
            if_not_exists=_require(r.get("if_not_exists", False), bool, "role.if_not_exists"),
        )}
    if "task" in d:
        t = _require(d["task"], Mapping, "detail.task")
        language = _require(t.get("language"), str, "task.language")
        if language not in {"sql", "python"}:
            raise AnalysisFormatError("task.language is not valid")
        when = t.get("when")
        return {"task": TaskDefinition(
            name=_require(t.get("name"), str, "task.name"),
            language=language,
            body=_strings(t.get("body"), "task.body"),
            after=_strings(t.get("after"), "task.after"),
            when=None if when is None else dict(_require(when, Mapping, "task.when")),
            properties=dict(_require(t.get("properties"), Mapping, "task.properties")),
            or_replace=_require(t.get("or_replace"), bool, "task.or_replace"),
            if_not_exists=_require(t.get("if_not_exists"), bool, "task.if_not_exists"),
        )}
    if "task_alter" in d:
        a = _require(d["task_alter"], Mapping, "detail.task_alter")
        resume_after = a.get("resume_after")
        return {"task_alter": TaskAlteration(
            action=_require(a.get("action"), str, "task_alter.action"),
            name=_require(a.get("name"), str, "task_alter.name"),
            properties=dict(_require(a.get("properties", {}), Mapping, "task_alter.properties")),
            unset=_strings(a.get("unset", []), "task_alter.unset"),
            after=_strings(a.get("after", []), "task_alter.after"),
            if_exists=_require(a.get("if_exists", False), bool, "task_alter.if_exists"),
            resume_after=None if resume_after is None
            else _require(resume_after, str, "task_alter.resume_after"),
        )}
    if "model" in d:
        m = _require(d["model"], Mapping, "detail.model")
        return {"model": ModelDefinition(
            name=_require(m.get("name"), str, "model.name"),
            properties=dict(_require(m.get("properties"), Mapping, "model.properties")),
            query=_require(m.get("query"), str, "model.query"),
            or_replace=_require(m.get("or_replace", False), bool, "model.or_replace"),
            if_not_exists=_require(m.get("if_not_exists", False), bool, "model.if_not_exists"),
        )}
    if "procedure" in d:
        c = _require(d["procedure"], Mapping, "detail.procedure")
        arguments = _require(c.get("arguments"), list, "procedure.arguments")
        return {"procedure": ProcedureCall(
            name=_require(c.get("name"), str, "procedure.name"),
            arguments=tuple(_require(a, (str, bool), "procedure.arguments") for a in arguments),
        )}
    raise AnalysisFormatError("detail is not valid")


def parse_analysis(payload: Mapping[str, Any]) -> StatementAnalysis:
    """Read a ``lakespace-analysis/1`` result; ``AnalysisFormatError`` otherwise."""
    if not isinstance(payload, Mapping) or payload.get("format") != FORMAT:
        raise AnalysisFormatError(f"the result is not {FORMAT}")
    return StatementAnalysis(
        database=_require(payload.get("database"), str, "database"),
        schema=_require(payload.get("schema"), str, "schema"),
        statements=tuple(
            _statement(s) for s in _require(payload.get("statements"), list, "statements")
        ),
        error=_error(payload.get("error")),
    )


def analysis_request(
    sql: str, *, bind: bool = False, names: Mapping[str, str] | None = None,
    references: bool = False,
) -> dict[str, Any]:
    """The ``lakespace-analyze-request/1`` body for ``sql``.

    ``references`` asks for each bound query's column references; the
    gateway refuses it without ``bind``.
    """
    if references and not bind:
        raise ValueError("column references are reported only with bind")
    request: dict[str, Any] = {"format": REQUEST_FORMAT, "sql": sql, "bind": bind}
    if references:
        request["references"] = True
    if names:
        request["parameters"] = {"names": dict(names)}
    return request
