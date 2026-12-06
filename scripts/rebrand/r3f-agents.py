#!/usr/bin/env python3
"""Apply the agent domain's product wording and transient SQL identifiers from the repo root.

Idempotent. Afterwards wrap any line that now exceeds the Ruff line length
(three in the first run: instructions.py, studio_router.py, tool_catalog.py).
Stored skill-author rows named "Nova Studio" keep matching their old name.
"""

import re
from pathlib import Path

ROOT = Path("backend/app/modules/agents")
SEMANTIC_TEST = Path("backend/tests/unit/test_semantic_ir_v2.py")
PRODUCT = re.compile(r"\bNova(?: Studio)?\b")
KEEP = "rebrand-r3f: keep"


def _product(match: re.Match[str]) -> str:
    return "LakeStudio" if match.group() == "Nova Studio" else "LakeSpace"


def rename(path: Path) -> None:
    source = path.read_text()
    lines = []
    for line in source.splitlines(keepends=True):
        # Old persisted skill-author rows are recognized by this exact name.
        if 'agent.get("name") == "Nova Studio"' in line:
            if KEEP not in line:
                line = line.rstrip("\n") + f"  # {KEEP} (stored legacy rows)\n"
        else:
            line = PRODUCT.sub(_product, line)
        if path.name == "mcp_client.py":
            line = line.replace('"nova-studio"', '"lakestudio"')
        if path.name in {"compiler.py", SEMANTIC_TEST.name}:
            line = line.replace("_nova_row", "_lakespace_row")
        if path.name == "custom_tool.py":
            line = line.replace('"nova_parameter"', '"lakespace_parameter"')
        lines.append(line)
    result = "".join(lines)
    if result != source:
        path.write_text(result)


if __name__ == "__main__":
    for file in sorted(ROOT.rglob("*.py")):
        rename(file)
    rename(SEMANTIC_TEST)
    # The Studio protocol contract and its client mirror carry the same reason.
    for events in (
        Path("backend/tests/unit/test_studio_events_v2.py"),
        Path("frontend/src/features/studio/runtime/protocol-v2-contract.json"),
        Path("frontend/src/features/studio/tool-chips.test.tsx"),
    ):
        old = events.read_text()
        new = old.replace("Nova could not compare", "LakeSpace could not compare")
        if old != new:
            events.write_text(new)
