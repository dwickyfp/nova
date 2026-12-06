"""Literal-free SQL for the administrative Audit screen and its CSV export."""

from app.common.sql_guard import redact_sql_credentials
from app.sql_dialect.grammar.StarRocksLexer import StarRocksLexer as L
from app.sql_frontend.parser import parse_tree

_VALUES = {
    L.INTEGER_VALUE, L.DECIMAL_VALUE, L.DOUBLE_VALUE, L.SINGLE_QUOTED_TEXT,
    L.DOUBLE_QUOTED_TEXT, L.BINARY_SINGLE_QUOTED_TEXT, L.BINARY_DOUBLE_QUOTED_TEXT,
    L.TRUE, L.FALSE, L.NULL, L.DIGIT_IDENTIFIER,
}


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
