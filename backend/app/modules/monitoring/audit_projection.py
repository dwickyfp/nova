"""Literal-free SQL for the administrative Audit screen and its CSV export.

The gateway writes the text (``AnalyzeAuditText``, asked as the syntax
analysis service; STATEMENT_ANALYSIS.md, "Literal-free audit text").
"""

import logging
from collections.abc import Iterable

from app.common.sql_guard import redact_sql_credentials

logger = logging.getLogger(__name__)

HIDDEN = "Statement hidden"

#: The longest stored statement the display shows.
MAX_SHOWN_BYTES = 8192



def _hidden_unasked(sql: str) -> bool:
    """Text never sent for display: too long, or carrying a credential."""
    return len(sql.encode()) > MAX_SHOWN_BYTES or redact_sql_credentials(sql) != sql



async def audit_statements(texts: Iterable[str | None]) -> dict[str, str]:
    """The display text of each stored statement, from the engine's own reading.

    Text with a credential or over the limit is hidden without being sent.
    When the gateway cannot answer, every statement shows as hidden.
    """
    from app.sql_frontend.engine.syntax import analyze_audit_text

    wanted = {sql for sql in texts if sql}
    shown: dict[str, str] = {sql: HIDDEN for sql in wanted if _hidden_unasked(sql)}
    asked = sorted(wanted - shown.keys())
    if not asked:
        return shown
    try:
        answers = await analyze_audit_text(asked)
    except Exception:  # noqa: BLE001 - an unanswered display hides, it never shows raw text
        logger.warning("The audit statement display could not be analysed", exc_info=False)
        answers = {}
    for sql in asked:
        shown[sql] = answers.get(sql) or HIDDEN
    return shown
