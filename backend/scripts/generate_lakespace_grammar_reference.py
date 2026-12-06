"""Regenerate the assistant's LakeSpace grammar reference from the grammar docs.

    python scripts/generate_lakespace_grammar_reference.py          # write
    python scripts/generate_lakespace_grammar_reference.py --check  # fail on drift
"""

from __future__ import annotations

import sys
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND))

from app.modules.assistant.sql_reference import (  # noqa: E402
    LAKESPACE_GRAMMAR,
    render_lakespace_reference,
)

GRAMMAR_DOCS = BACKEND.parent / "docs" / "architecture" / "native-engine" / "grammar"


def main(argv: list[str]) -> int:
    rendered = render_lakespace_reference(GRAMMAR_DOCS)
    if "--check" in argv:
        if LAKESPACE_GRAMMAR.read_text(encoding="utf-8") != rendered:
            print(f"{LAKESPACE_GRAMMAR} is out of date; run this script without --check")
            return 1
        return 0
    LAKESPACE_GRAMMAR.write_text(rendered, encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
