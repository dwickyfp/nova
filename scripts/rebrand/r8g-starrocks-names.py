#!/usr/bin/env python3
"""Rebrand R8 (StarRocks-era names): the names R8 allowlisted until W5 B2 take
the LakeSpace prefix. Idempotent; run from the repository root.

B2 removed StarRocks from the app, but its names stayed in code and docs: the
system and demo databases (``NOVA_SYSTEM``, ``NOVA_DEMO``, ``NOVA_CATALOG``,
``NOVA_ANALYTICS``, ``NOVA_SALES``, ``NOVA_RETAIL_FIELD``), the bootstrap
administrator ``nova_admin``, the Ranger service ``nova_starrocks`` and the
hidden stream journals ``__nova_stream_*``. Each becomes the same name with
``lakespace``, keeping the case: ``nova`` → ``lakespace``, ``NOVA`` →
``LAKESPACE``, ``Nova`` → ``LakeSpace``.

Left as they are: history the guard's allowlist keeps by path (reports,
benchmarks, specs, applied migrations), this directory, and lines marked
``rebrand-<phase>: keep`` (an existing ``nova_admin`` account stays protected
through ``app/common/legacy_principals.py``).
"""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, ".github/scripts")
import rebrand_guard  # noqa: E402

NAMES = re.compile(
    r"(?:(?<=\\b)|(?<![A-Za-z0-9]))(nova|NOVA|Nova)"  # also after a regex's \\b
    r"(_(?:system|demo|analytics|sales|retail_field|catalog|admin|starrocks"
    r"|SYSTEM|DEMO|ANALYTICS|SALES|RETAIL_FIELD|CATALOG|ADMIN|STARROCKS))(?![a-z0-9])"
)
STREAM = re.compile(r"__nova_stream_")
CASE = {"nova": "lakespace", "NOVA": "LAKESPACE", "Nova": "LakeSpace"}
KEEP_LINE = re.compile(r"rebrand-[a-z0-9]+: keep")
SKIP = re.compile(r"^scripts/rebrand/|^\.github/rebrand-guard/")


def rename(line: str) -> str:
    if KEEP_LINE.search(line):
        return line
    line = NAMES.sub(lambda m: CASE[m.group(1)] + m.group(2), line)
    return STREAM.sub("__lakespace_stream_", line)


def main() -> None:
    phases = rebrand_guard.load_phases(Path(".github/rebrand-guard/phases.toml").read_text())
    allow = rebrand_guard.load_allowlist(
        Path(".github/rebrand-guard/allowlist.toml").read_text(), phases)
    changed = 0
    for path in subprocess.run(["git", "ls-files"], capture_output=True, text=True,
                               check=True).stdout.split("\n"):
        if not path or SKIP.search(path) or any(p.match(path) for p in allow.paths):
            continue
        file = Path(path)
        if not file.is_file():
            continue
        try:
            text = file.read_text()
        except (UnicodeDecodeError, OSError):
            continue
        lines = text.split("\n")
        renamed = [rename(line) for line in lines]
        if renamed != lines:
            file.write_text("\n".join(renamed))
            changed += 1
    print(f"r8g: {changed} files changed")


if __name__ == "__main__":
    main()
