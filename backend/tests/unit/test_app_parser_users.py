"""The app has no SQL grammar of its own (W5 R11).

The LakeSpace engine parses, binds and analyzes every statement; the app asks
it through ``session.analyze`` and ``syntax.analyze_*``. R11 deleted the
StarRocks grammar (``app/sql_dialect``) and the ANTLR runtime, so no app
module may import either again.
"""

from __future__ import annotations

import re
from pathlib import Path

APP = Path(__file__).resolve().parents[2] / "app"

_GRAMMAR = re.compile(r"^\s*(?:from|import)\s+(?:app\.sql_dialect|antlr4)\b", re.MULTILINE)


def test_no_app_module_imports_a_sql_grammar():
    importers = sorted(
        str(path.relative_to(APP))
        for path in APP.rglob("*.py")
        if _GRAMMAR.search(path.read_text(encoding="utf-8"))
    )
    assert importers == []
    assert not (APP / "sql_dialect").exists()
