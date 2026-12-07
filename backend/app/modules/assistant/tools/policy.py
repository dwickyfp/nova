"""Per-statement allow/deny policy for the assistant's SQL tools.

This is a layer **above** the unchanged ``sql_guard`` (spec §5.2). The guard
remains the enforcement for the ACCOUNTADMIN/root class; this policy decides
which statements the assistant may run **at all**, statement by statement, so a
multi-statement payload cannot smuggle a denied statement behind an allowed one.

The engine's own frontend decides, on the caller's session under their active
role (W5 R11): :func:`classify_analysis` reads its analysis, and a check the
engine cannot answer denies. Deny wins: a payload containing one denied
statement is refused as a whole, and the tool never executes the allowed
prefix of a mixed payload.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from app.modules.assistant.schemas import ToolClassification
from app.sql_frontend.engine.analysis import AnalyzedStatement, StatementAnalysis

if TYPE_CHECKING:
    from app.modules.access_control.security_context import SecurityContext
    from app.sql_frontend.analysis.effects import PlanEffects
    from app.sql_frontend.engine.port import Engine


@dataclass(frozen=True)
class StatementDecision:
    """The policy's verdict for one statement."""

    statement: str
    allowed: bool
    reason: str | None = None


def _verdict(decisions: list[StatementDecision]) -> ToolClassification:
    allowed = [d for d in decisions if d.allowed]
    denied = [d for d in decisions if not d.allowed]
    if not denied:
        return "read_only"
    if not allowed:
        return "denied"
    return "destructive"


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

    The strictest verdict over the payload: ``"read_only"`` when every
    statement is allowed, ``"denied"`` when none is, and ``"destructive"`` for
    a mix, which is refused as a whole but records its destructive intent so
    consent cannot auto-approve it. A payload the engine cannot parse is
    denied as a whole.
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


__all__ = [
    "StatementDecision",
    "classify_analysis",
    "classify_as_caller",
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

    The engine decides on the caller's own session under their active role and
    ``database``; a check it cannot answer denies.
    """
    from app.sql_frontend.engine import current_engine

    engine = current_engine()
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
    analysis = await analyze_as_caller(sql, user=user, database=database, engine=engine)
    if analysis is None:
        return None
    classification, decisions = classify_analysis(sql, analysis)
    if classification == "read_only" and len(decisions) == 1 and decisions[0].allowed:
        return decisions[0].statement
    return None
