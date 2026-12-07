"""Literal-free SQL for the administrative Audit screen and its CSV export.

On an engine that analyses statements the gateway writes the text
(``AnalyzeAuditText``, asked as the syntax analysis service), by the same
rules as :func:`audit_statement`, and the app's grammar is not used
(STATEMENT_ANALYSIS.md, "Literal-free audit text"). Elsewhere
:func:`audit_statement` reads it with the StarRocks lexer.
"""

import logging
from collections.abc import Iterable

from app.common.sql_guard import redact_sql_credentials
from app.sql_dialect.grammar.StarRocksLexer import StarRocksLexer as L
from app.sql_frontend.parser import parse_tree

_VALUES = {
    L.INTEGER_VALUE, L.DECIMAL_VALUE, L.DOUBLE_VALUE, L.SINGLE_QUOTED_TEXT,
    L.DOUBLE_QUOTED_TEXT, L.BINARY_SINGLE_QUOTED_TEXT, L.BINARY_DOUBLE_QUOTED_TEXT,
    L.TRUE, L.FALSE, L.NULL, L.DIGIT_IDENTIFIER,
}


logger = logging.getLogger(__name__)
HIDDEN = "Statement hidden"
#: The longest stored statement the display shows.
MAX_SHOWN_BYTES = 8192


def _hidden_unasked(sql: str) -> bool:
    """Text never sent for display: too long, or carrying a credential."""
    return len(sql.encode()) > MAX_SHOWN_BYTES or redact_sql_credentials(sql) != sql


async def audit_statements(texts: Iterable[str | None]) -> dict[str, str]:
    """The display text of each stored statement, from the engine's own reading.

    For the engine that analyses statements only. Text with a credential or
    over the limit is hidden without being sent. When the gateway cannot
    answer, every statement shows as hidden: nothing falls back to the app's
    grammar.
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


def audit_statement(sql: str | None) -> str | None:
    if not sql:
        return None
    hidden = "Statement hidden"
    if len(sql) > 8192 or "$" in sql or redact_sql_credentials(sql) != sql:
        return hidden
    try:
        stream, _, errors = parse_tree(sql)
    except RecursionError:
        return hidden
    if errors:
        return hidden
    tokens = [token for token in stream.tokens if token.channel == 0 and token.type != -1]
    if any(token.type == L.ATTACHMENT for token in tokens):
        return hidden
    if not tokens or tokens[0].text.upper() not in {
        "SELECT", "WITH", "INSERT", "UPDATE", "DELETE", "GRANT", "REVOKE", "EXPLAIN",
    }:
        return hidden
    # Keep one statement. The bounded display never attempts to recover malformed SQL.
    if any(token.type == L.SEMICOLON for token in tokens[:-1]):
        return hidden
    parts: list[str] = []
    last_end = 0
    for token in stream.tokens:
        if token.type == -1:
            break
        if token.channel != 0 or token.type in {L.WS, L.OPTIMIZER_HINT}:
            parts.append(" ")
        elif token.type in _VALUES:
            parts.append("?")
        else:
            parts.append(token.text)
        last_end = token.stop + 1
    if last_end != len(sql):
        return hidden
    statement = "".join(parts).strip()
    if tokens[0].text.upper() in {"GRANT", "REVOKE"}:
        for position, token in enumerate(tokens):
            if token.text.upper() in {"TO", "FROM"}:
                # The grantee may be an unquoted role or an account and host.
                prefix = "".join(parts[:token.tokenIndex + 1]).rstrip()
                role = position + 1 < len(tokens) and tokens[position + 1].text.upper() == "ROLE"
                return f"{prefix} ROLE ?;" if role else f"{prefix} ?;"
    return statement
