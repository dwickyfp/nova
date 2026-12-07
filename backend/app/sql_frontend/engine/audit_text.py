"""The gateway's literal-free audit text (R11, ``lakespace-audit-text/1``).

``AnalyzeAuditText`` returns, for each stored statement, its text with every
value written ``?``, or ``None`` for "Statement hidden", by the rules of the
Audit screen's display (STATEMENT_ANALYSIS.md, "Literal-free audit text").
It is syntax only: nothing is bound or read, and the syntax analysis service
may ask it.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

from app.sql_frontend.engine.analysis import AnalysisFormatError

REQUEST_FORMAT = "lakespace-audit-text-request/1"
FORMAT = "lakespace-audit-text/1"
ACTION = "AnalyzeAuditText"
#: The gateway's limit on statements per request.
MAX_STATEMENTS = 512
#: The gateway's limit on one request body, less room for the envelope.
MAX_BODY_BYTES = (1 << 22) - 1024
#: The longest statement the display shows; longer text is hidden unasked.
MAX_STATEMENT_BYTES = 8192


def audit_text_request(statements: Sequence[str]) -> dict[str, Any]:
    """The ``lakespace-audit-text-request/1`` body."""
    if len(statements) > MAX_STATEMENTS:
        raise ValueError(f"at most {MAX_STATEMENTS} statements")
    return {"format": REQUEST_FORMAT, "statements": list(statements)}


def parse_audit_text(payload: Mapping[str, Any], count: int) -> tuple[str | None, ...]:
    """Read a ``lakespace-audit-text/1`` result of ``count`` statements."""
    if not isinstance(payload, Mapping) or payload.get("format") != FORMAT:
        raise AnalysisFormatError(f"the result is not {FORMAT}")
    texts = payload.get("statements")
    if not isinstance(texts, list) or len(texts) != count:
        raise AnalysisFormatError("the audit text answers do not match the statements")
    if any(text is not None and not isinstance(text, str) for text in texts):
        raise AnalysisFormatError("an audit text is not valid")
    return tuple(texts)
