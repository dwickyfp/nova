"""The semantic expression and verification modules load no app grammar (W5 R11).

On the LakeSpace engine their checks come from the gateway, so importing them
must not load ``app.sql_dialect``; StarRocks loads the grammar when it first
parses.
"""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[2]


def test_importing_the_semantic_checks_loads_no_app_grammar() -> None:
    probe = (
        "import sys\n"
        "import app.modules.agents.semantic.expressions\n"
        "import app.modules.agents.semantic.verification\n"
        "print(sorted(m for m in sys.modules if m.startswith('app.sql_dialect')"
        " or m == 'app.modules.query.dialect.parser'))\n"
    )
    out = subprocess.run(
        [sys.executable, "-c", probe], cwd=BACKEND, capture_output=True, text=True,
        check=True, env={**os.environ, "PYTHONPATH": str(BACKEND)},
    )
    assert out.stdout.strip() == "[]", out.stdout + out.stderr
