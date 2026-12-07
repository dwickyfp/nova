"""Per-statement allow/deny policy for the assistant's ``query_execute`` tool.

This is a layer **above** the unchanged ``sql_guard`` (spec §5.2). The guard
remains the enforcement for the ACCOUNTADMIN/root class; this policy decides
which statements the assistant may run **at all**, statement by statement, so a
multi-statement payload cannot smuggle a denied statement behind an allowed one.

The read-only decision comes from the grammar frontend: a statement is allowed
only when :func:`app.sql_frontend.read_only.is_read_only_statement` finds that
it reads data and changes nothing. The lexical rules below are an extra *deny*
layer on top of that decision. They can refuse a statement the frontend calls
read-only (``EXPLAIN DELETE …``, a parenthesised query, an engine command the
assistant has no use for), but they never allow one: a ``WITH`` header that a
keyword scan misreads cannot turn a ``DELETE`` into a ``SELECT``.

On an engine that analyses statements (the LakeSpace engine, W5 R11) the
engine's own frontend decides instead, through :func:`classify_analysis`,
and the app's grammar and keyword rules are not consulted.

Deny wins: a payload containing one denied statement is refused as a whole —
the tool never executes the allowed prefix of a mixed payload. The two LakeSpace
DDL interceptions (``CREATE ML_MODEL``, ``CREATE TASK``) are denied explicitly
as well.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from app.common.sql_guard import strip_sql_comments
from app.modules.assistant.schemas import ToolClassification
from app.sql_frontend.engine.analysis import AnalyzedStatement, StatementAnalysis
from app.sql_frontend.read_only import is_read_only_statement, statement_effects

if TYPE_CHECKING:
    from app.modules.access_control.security_context import SecurityContext
    from app.sql_frontend.analysis.effects import PlanEffects
    from app.sql_frontend.engine.port import Engine

#: Row prefix a read-only statement may start with. ``WITH`` and ``EXPLAIN``
#: are handled separately: ``WITH`` because only a CTE resolving to ``SELECT``
#: is read-only, ``EXPLAIN`` because it is a *wrapper* whose body decides
#: (``EXPLAIN DROP TABLE x`` must not be read-only — NOVA-82).
_ALLOWED_LEADING = ("SELECT", "SHOW", "DESCRIBE", "DESC")

#: ``WITH [RECURSIVE] name [(cols)] AS (…) [, name AS (…)]… <body>``. The body
#: is what decides allow/deny, so the CTE header is matched non-greedily and the
#: first keyword after the final CTE is the body's.
_WITH_HEADER_RE = re.compile(
    r"^WITH\s+(?:RECURSIVE\s+)?[`\"]?[A-Za-z_][\w$]*[`\"]?\s*(?:\([^)]*\))?\s+AS\s*\(",
    re.IGNORECASE,
)

#: A CTE body's leading keyword once the header(s) are removed.
_CTE_LEADING = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*")

#: Denied leading keywords, in the order the spec lists them. Kept explicit so a
#: statement that does not match any known form fails *closed* (denied) rather
#: than falling through the allow list by accident.
_DENIED_PREFIXES = (
    "DROP",
    "TRUNCATE",
    "DELETE",
    "UPDATE",
    "ALTER",
    "GRANT",
    "REVOKE",
    "SET",
    "CREATE",
    "INSERT",
    "COPY",
    "REPLACE",
    "MERGE",
    "CALL",
    "EXPORT",
    "LOAD",
    "USE",
    "KILL",
    "SUBMIT",
    "INSTALL",
    "UNINSTALL",
)

#: ``ALTER … DROP <object>`` is destructive regardless of the object.
_ALTER_DROP_RE = re.compile(r"^ALTER\b.*\bDROP\b", re.IGNORECASE | re.DOTALL)

#: LakeSpace's own DDL interceptions, denied before they reach the pipeline.
_NOVA_DDL_RE = re.compile(r"^CREATE\s+(?:ML_MODEL|TASK)\b", re.IGNORECASE)

#: ``COPY`` is only dangerous in the ``COPY INTO`` (load) form; ``COPY`` is not
#: a read-only statement in StarRocks either way, so the whole family is denied
#: by the leading-keyword rule above. This pattern exists to make the spec's
#: explicit ``COPY INTO`` entry self-documenting and testable.
_COPY_INTO_RE = re.compile(r"^COPY\s+INTO\b", re.IGNORECASE)

#: ``SET`` is the session-variable statement; ``SET ROLE`` included, since a
#: model must not change its own role mid-conversation.
_SET_RE = re.compile(r"^SET\b", re.IGNORECASE)

_LEADING_KEYWORD_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)")

#: Write/export clauses that can appear *after* a read-only leading keyword and
#: turn the statement into a data-egress primitive (NOVA-83). ``SELECT … INTO
#: OUTFILE 's3://…'`` is the canonical one: StarRocks writes the query result to
#: object storage, so a statement classified ``read_only`` can copy any table
#: the user can read to a bucket the attacker controls. The clause grammar is
#: ``outfile : INTO OUTFILE file=string …``; the ``FILES``/``@stage`` forms
#: below are the same class of write and are denied for the same reason.
#:
#: Detection is a whole-statement scan, not a leading-keyword test: the clause
#: sits *inside* a ``SELECT``/``EXPLAIN`` body, so a prefix rule can never see
#: it. Comments are stripped first (below), because ``SELECT /*x*/ INTO OUTFILE``
#: must be denied exactly like the plain form.
#:
#: ``INTO @`` uses ``\s*`` (zero or more), unlike ``OUTFILE``/``FILES`` which
#: require ``\s+``. ``@`` is its own lexer token (``StarRocksLex.g4``:
#: ``AT: '@'``), so no separator is required and ``SELECT 1 INTO@stage1`` is the
#: same clause as the spaced form — requiring whitespace let the zero-gap
#: spelling through as ``read_only``. ``@`` is non-word, so the zero gap cannot
#: fuse ``INTO`` with an identifier and the pattern stays precise. The relaxation
#: is deliberately *not* applied to ``OUTFILE``/``FILES``: a zero-width match
#: there would also hit an unquoted identifier-shaped literal (``'INTOOUTFILE'``
#: normalizes to ``INTOOUTFILE`` under the quote-collapse rule), which is a
#: value, not a clause.
_OUTFILE_RE = re.compile(r"\bINTO\s+OUTFILE\b", re.IGNORECASE)
_INSERT_INTO_FILES_RE = re.compile(r"\bINTO\s+FILES\s*\(", re.IGNORECASE)
_INTO_STAGE_RE = re.compile(r"\bINTO\s*@", re.IGNORECASE)


def _leading_keyword(sql: str) -> str:
    match = _LEADING_KEYWORD_RE.match(sql.lstrip())
    return match.group(1).upper() if match else ""


def _blank_string_literals(sql: str) -> str:
    """Replace every single-quoted literal's body with spaces.

    Clause detection must not fire on a *value* that merely spells a clause:
    ``SELECT 'INTO OUTFILE' AS note`` is a read-only string. The engine's own
    parsing never treats a keyword inside a literal as grammar, so neither may
    this scan. Literal *length* is preserved (the body becomes spaces) so any
    later offset-based logic would still line up; ``''`` escapes are honoured
    the same way :func:`app.common.sql_guard.strip_sql_comments` honours them.
    """
    out: list[str] = []
    i = 0
    length = len(sql)
    while i < length:
        ch = sql[i]
        if ch == "'":
            out.append(" ")
            i += 1
            while i < length:
                if sql[i] == "'":
                    if i + 1 < length and sql[i + 1] == "'":
                        out.append("  ")
                        i += 2
                        continue
                    out.append(" ")
                    i += 1
                    break
                out.append(" ")
                i += 1
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def is_nova_ddl(sql: str) -> bool:
    """True for LakeSpace's own DDL surface (``CREATE ML_MODEL`` / ``CREATE TASK``)."""
    return bool(_NOVA_DDL_RE.match(sql.lstrip()))


def has_write_clause(sql: str) -> bool:
    """True when a statement carries a write/export clause (NOVA-83).

    The allow list is a *leading-keyword* test, so a statement can start with a
    perfectly read-only keyword and still write data: StarRocks'
    ``queryStatement`` grammar is ``(explainDesc | optimizerTrace)? queryRelation
    outfile?``, and ``SELECT … INTO OUTFILE 's3://…'`` is a valid ``SELECT``
    whose ``outfile`` clause egresses the result to object storage. The same
    class covers ``INSERT INTO FILES('path'=…)`` (an engine-side write to a file
    path) and the LakeSpace ``INTO @stage`` spelling.

    Comments are stripped before matching, so a clause cannot be hidden behind
    one — the guard module's own normalisation applies the same rule — and
    string literals are blanked, so a value that merely spells the clause is not
    mistaken for it. Denying is deliberate: the policy's contract is
    "read-only", and none of these clauses read anything.
    """
    stripped = _blank_string_literals(strip_sql_comments(sql))
    return bool(
        _OUTFILE_RE.search(stripped)
        or _INTO_STAGE_RE.search(stripped)
        or _INSERT_INTO_FILES_RE.search(stripped)
    )


def cte_body(sql: str) -> str:
    """Return the statement body of a ``WITH`` statement, after its CTEs.

    A ``WITH`` prefix is not itself read-only: ``WITH x AS (…) DELETE FROM t``
    is a DELETE. The body decides. This walks the comma-separated CTE headers
    (each ``name AS (…)``) using a paren-depth scan so a nested paren in a CTE
    body does not end the header early, and returns the text after the last
    header. Returns ``""`` when the input is not a recognisable ``WITH``.

    A ``)``/``(`` inside a string literal is respected: it does not change the
    depth, so ``AS (SELECT '(')`` does not desynchronise the scan.
    """
    match = _WITH_HEADER_RE.match(sql)
    if match is None:
        return ""

    index = match.end()  # just past the first "AS ("
    depth = 1
    length = len(sql)
    while index < length and depth > 0:
        char = sql[index]
        if char == "'":
            # Skip a string literal verbatim, honouring '' escapes.
            index += 1
            while index < length:
                if sql[index] == "'":
                    if index + 1 < length and sql[index + 1] == "'":
                        index += 2
                        continue
                    index += 1
                    break
                index += 1
            continue
        if char == "(":
            depth += 1
        elif char == ")":
            depth -= 1
        index += 1

    remainder = sql[index:].lstrip()
    # Another CTE follows when a comma and another "name AS (" are present.
    while remainder.startswith(","):
        candidate = remainder[1:].lstrip()
        if _WITH_HEADER_RE.match("WITH " + candidate):
            return cte_body("WITH " + candidate)
        remainder = candidate
    return remainder


#: ``EXPLAIN [ANALYZE] [VERBOSE] [FORMAT = …] [LOGICAL|PHYSICAL] <statement>``.
#: ``EXPLAIN`` is a *wrapper*: the classification must be the body's, not the
#: wrapper's (NOVA-82). Matched at the start of a statement only.
_EXPLAIN_HEADER_RE = re.compile(
    r"^EXPLAIN\b"
    r"(?:\s+(?:ANALYZE|VERBOSE|LOGICAL|PHYSICAL|COSTS|NUM|COST))?"
    r"(?:\s+FORMAT\s*=\s*[A-Za-z_][\w$]*)?"
    r"(?:\s+(?:ANALYZE|VERBOSE|LOGICAL|PHYSICAL|COSTS|NUM|COST))?",
    re.IGNORECASE,
)


def explain_body(sql: str) -> str:
    """Return the statement wrapped by ``EXPLAIN``, or ``""`` when not one.

    ``EXPLAIN`` does not execute in the tested StarRocks build (NOVA-82 found no
    live exploit), but ``EXPLAIN ANALYZE`` is documented to plan-then-run and
    the policy must not depend on the engine refusing a mutation. The body is
    what decides, exactly as with :func:`cte_body`.
    """
    match = _EXPLAIN_HEADER_RE.match(sql.lstrip())
    if match is None:
        return ""
    return sql.lstrip()[match.end() :].strip()


def is_allowed_statement(sql: str) -> bool:
    """True when one statement is read-only.

    The grammar frontend decides (:func:`is_read_only_statement`); the lexical
    rules of :func:`lexically_allowed` can only refuse on top of it. The
    statement is expected to be a single statement (already produced by
    :func:`app.common.sql_guard.split_sql_statements`); callers that have a raw
    blob must split first.
    """
    return lexically_allowed(sql) and is_read_only_statement(sql)


def lexically_allowed(sql: str) -> bool:
    """The lexical deny layer: False when a keyword rule refuses ``sql``.

    This is not a read-only decision on its own. A keyword scan cannot see
    through quoted identifiers or comments inside a ``WITH`` header, so a True
    here never allows a statement; :func:`is_allowed_statement` also requires
    the grammar frontend to agree.
    """
    stripped = sql.strip()
    if not stripped:
        return False
    if is_nova_ddl(stripped):
        return False
    if _ALTER_DROP_RE.match(stripped):
        return False
    # A leading keyword is not enough: ``SELECT … INTO OUTFILE`` starts with
    # SELECT and still writes (NOVA-83). Deny any write/export clause anywhere
    # in the statement before the leading-keyword test runs.
    if has_write_clause(stripped):
        return False
    keyword = _leading_keyword(stripped)
    if keyword == "LIST":
        from app.modules.query.dialect.parser import CommandType, parse_sql

        parsed = parse_sql(stripped)
        return (
            parsed.command_type == CommandType.STAGE_BROWSE
            and len(parsed.stage_refs) == 1
            and not parsed.errors
            and re.fullmatch(
                r"LIST(?:\s+FILES)?\s+" + re.escape(parsed.stage_refs[0].full_match),
                strip_sql_comments(stripped).strip().rstrip(";"),
                re.I,
            )
            is not None
        )
    if keyword == "WITH":
        return _leading_keyword(cte_body(stripped)) == "SELECT"
    if keyword == "EXPLAIN":
        # Classify the inner statement: ``EXPLAIN DROP TABLE x`` is not
        # read-only (NOVA-82). An unparseable body is denied (fail closed).
        body = explain_body(stripped)
        return bool(body) and lexically_allowed(body)
    return keyword in _ALLOWED_LEADING


def is_denied_statement(sql: str) -> bool:
    """True when a single statement matches a denied form."""
    stripped = sql.strip()
    if not stripped:
        return False
    if is_nova_ddl(stripped) or _COPY_INTO_RE.match(stripped) or _SET_RE.match(stripped):
        return True
    if _ALTER_DROP_RE.match(stripped):
        return True
    if has_write_clause(stripped):
        return True
    keyword = _leading_keyword(stripped)
    if keyword in ("WITH", "EXPLAIN"):
        return not is_allowed_statement(stripped)
    return keyword in _DENIED_PREFIXES


@dataclass(frozen=True)
class StatementDecision:
    """The policy's verdict for one statement."""

    statement: str
    allowed: bool
    reason: str | None = None


def classify_statements(
    statements: list[str],
) -> tuple[ToolClassification, list[StatementDecision]]:
    """Classify a split payload.

    Returns ``(classification, decisions)`` where ``classification`` is the
    strictest verdict over the payload:

    * ``"read_only"`` — every statement is allowed;
    * ``"denied"`` — every statement is denied;
    * ``"destructive"`` — a mix (e.g. ``SELECT 1; DROP TABLE x``). The mixed
      payload is refused as a whole, but the classification records that it
      contained destructive intent so consent cannot auto-approve it and the
      tool card surfaces why.
    """
    decisions: list[StatementDecision] = []
    for stmt in statements:
        ok = is_allowed_statement(stmt)
        decisions.append(
            StatementDecision(
                statement=stmt,
                allowed=ok,
                reason=None if ok else denial_reason(stmt),
            )
        )
    return _verdict(decisions), decisions


def _verdict(decisions: list[StatementDecision]) -> ToolClassification:
    allowed = [d for d in decisions if d.allowed]
    denied = [d for d in decisions if not d.allowed]
    if not denied:
        return "read_only"
    if not allowed:
        return "denied"
    return "destructive"


def denial_reason(sql: str) -> str:
    """A short, value-free reason for refusing a statement.

    The message names the statement *kind* only — never the full statement,
    which could carry a literal (and therefore a credential-shaped value) into
    an error string.
    """
    stripped = sql.strip()
    if is_nova_ddl(stripped):
        return "LakeSpace DDL (CREATE ML_MODEL / CREATE TASK) is not available to the assistant."
    if _COPY_INTO_RE.match(stripped):
        return "COPY INTO is not a read-only statement."
    if _SET_RE.match(stripped):
        return "SET is not a read-only statement."
    if _ALTER_DROP_RE.match(stripped):
        return "ALTER … DROP is not a read-only statement."
    scan = _blank_string_literals(strip_sql_comments(stripped))
    if _OUTFILE_RE.search(scan):
        return "INTO OUTFILE exports query results and is not a read-only statement."
    if _INTO_STAGE_RE.search(scan):
        return "INTO @stage exports query results and is not a read-only statement."
    if _INSERT_INTO_FILES_RE.search(scan):
        return "INSERT INTO FILES writes to a file path and is not a read-only statement."
    if lexically_allowed(stripped):
        # Only the grammar frontend refused it: name what the statement does.
        return _effects_reason(stripped)
    keyword = _leading_keyword(stripped)
    if keyword == "WITH":
        body_keyword = _leading_keyword(cte_body(stripped))
        if body_keyword:
            return f"WITH … {body_keyword} is not a read-only statement."
    if keyword == "EXPLAIN":
        body = explain_body(stripped)
        inner = _leading_keyword(body)
        if inner:
            return f"EXPLAIN {inner} is not a read-only statement."
        return "EXPLAIN does not wrap a recognisable read-only statement."
    if keyword:
        return f"{keyword} is not a read-only statement."
    return "The statement could not be classified as read-only."


#: What a refused statement does, in the order a reason names it.
_EFFECT_REASONS = (
    ("deletes_rows", "deletes rows"),
    ("updates_rows", "updates rows"),
    ("replaces_data", "replaces data"),
    ("exports_data", "exports query results"),
    ("writes_data", "writes data"),
    ("drops_objects", "drops objects"),
    ("changes_security", "changes access control"),
    ("changes_schema", "changes objects"),
    ("writes_metadata", "changes engine metadata"),
)


def _effects_reason(sql: str) -> str:
    return _reason_from(statement_effects(sql))


def _reason_from(effects: PlanEffects | None) -> str:
    if effects is not None:
        for name, verb in _EFFECT_REASONS:
            if getattr(effects, name):
                return f"The statement {verb} and is not read-only."
    return "The statement could not be classified as read-only."


def _analysed_reason(statement: AnalyzedStatement) -> str | None:
    """Why the assistant may not run one statement the engine analysed, or None.

    Allowed: it passed the engine's checks, only reads, reads nothing outside
    the database, is neither session state nor transaction control, and sets
    no secret. The reason names the kind or the effect, never a value.
    """
    kind = statement.kind.upper()
    if statement.error is not None:
        return f"The engine refused the statement ({statement.error.code})."
    if statement.carries_secret:
        return "The statement sets a secret and is not available to the assistant."
    if statement.session_state or statement.transaction_control:
        return f"{kind} is not a read-only statement."
    if statement.effects.external_io:
        return "The statement reaches outside the database and is not available to the assistant."
    if not statement.read_only:
        if statement.effects.mutates:
            return _reason_from(statement.effects)
        return f"{kind} is not a read-only statement."
    return None


def classify_analysis(
    sql: str, analysis: StatementAnalysis
) -> tuple[ToolClassification, list[StatementDecision]]:
    """Classify a payload from the engine's own analysis of it (W5 R11).

    The same verdicts as :func:`classify_statements`, decided by the engine's
    frontend instead of the app's grammar and keyword rules. A payload the
    engine cannot parse is denied as a whole.
    """
    if analysis.error is not None or not analysis.statements:
        code = analysis.error.code if analysis.error is not None else "empty"
        return "denied", [
            StatementDecision(
                statement=sql,
                allowed=False,
                reason=f"The engine could not parse the statement ({code}).",
            )
        ]
    decisions = []
    for statement in analysis.statements:
        reason = _analysed_reason(statement)
        decisions.append(
            StatementDecision(
                statement=StatementAnalysis.text(sql, statement),
                allowed=reason is None,
                reason=reason,
            )
        )
    return _verdict(decisions), decisions


def tool_classification(sql: str) -> ToolClassification:
    """Classify a payload without exposing the per-statement decisions.

    Convenience for ``preview``-time classification; execution uses
    :func:`classify_statements` so the refusal can name the offending statement.
    """
    from app.common.sql_guard import split_sql_statements

    statements = split_sql_statements(sql)
    if not statements:
        return "denied"
    classification, _ = classify_statements(statements)
    return classification


__all__ = [
    "StatementDecision",
    "classify_analysis",
    "classify_as_caller",
    "classify_statements",
    "cte_body",
    "denial_reason",
    "explain_body",
    "has_write_clause",
    "is_allowed_statement",
    "is_denied_statement",
    "is_nova_ddl",
    "lexically_allowed",
    "tool_classification",
]


async def analyze_as_caller(
    sql: str, *, user: dict[str, Any], database: str | None, engine: Engine
) -> StatementAnalysis | None:
    """The engine's analysis of ``sql`` on the caller's own session (W5 R11).

    It runs under the caller's active role and ``database``; nothing executes.
    ``None`` means the engine could not answer, which callers treat as a
    denial: nothing falls back to the app's grammar.
    """
    from app.modules.access_control.security_context import SecurityContext

    try:
        identity = SecurityContext.from_session(user)
        async with engine.connect_as_caller(
            identity.principal, "", identity=identity, database=database
        ) as session:
            return await session.analyze(sql)
    except Exception:  # noqa: BLE001 - an unanswered check denies, it never allows
        return None


async def classify_as_caller(
    sql: str, *, identity: SecurityContext, database: str | None,
) -> tuple[ToolClassification, list[StatementDecision]]:
    """Classify ``sql`` as the caller (W5 R11).

    On an engine that analyses statements, the engine decides on the caller's
    own session under their active role and ``database``; a check it cannot
    answer denies, and nothing falls back to the app's grammar. Elsewhere the
    app's grammar decides (:func:`classify_statements`).
    """
    from app.common.sql_guard import split_sql_statements
    from app.sql_frontend.engine import current_engine

    engine = current_engine()
    if not engine.analyzes_statements:
        return classify_statements(split_sql_statements(sql))
    try:
        async with engine.connect_as_caller(
            identity.principal, "", identity=identity, database=database
        ) as session:
            analysis = await session.analyze(sql)
    except Exception:  # noqa: BLE001 - an unanswered check denies, it never allows
        return "denied", [StatementDecision(
            statement=sql, allowed=False, reason="The engine could not check the statement.",
        )]
    return classify_analysis(sql, analysis)


async def single_read_as_caller(
    sql: str, *, user: dict[str, Any], database: str | None,
) -> str | None:
    """Return the sole allowed read statement, sliced from the caller's SQL."""
    from app.sql_frontend.engine import current_engine

    engine = current_engine()
    if engine.analyzes_statements:
        analysis = await analyze_as_caller(sql, user=user, database=database, engine=engine)
        if analysis is None:
            return None
        classification, decisions = classify_analysis(sql, analysis)
    else:
        from app.common.sql_guard import split_sql_statements

        classification, decisions = classify_statements(split_sql_statements(sql))
    if classification == "read_only" and len(decisions) == 1 and decisions[0].allowed:
        return decisions[0].statement
    return None
