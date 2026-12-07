#!/usr/bin/env python3
"""Rebrand R6a to R6d: the frontend's own names. Idempotent; run from the repository root.

In ``frontend/``:

* R6a, labels and user docs: the product word Nova becomes LakeSpace ("Nova
  Studio" becomes "LakeStudio") and the persona Neva (or the older Nove)
  becomes Astro.
* R6b and R6c, styles and layouts: CSS classes, test ids, data attributes and
  ids ``nova-*`` become ``lakespace-*`` (``nova-rail-``, ``nova-layout-`` and
  the rest).
* R6d, code: identifiers (``askNeva``, ``useNevaSurface``, ``applyNovaSqlTheme``,
  ``novaPlugin``), file names, browser storage keys and window events
  (``nova.studio.lastAgent``, ``nova:last-query-results``), the design-system
  lint rules (``nova/type-scale``) and the ``nova-layout-1`` and
  ``nova-components-1`` catalogs. LakeSpace starts fresh, so browser storage
  moves without a migration.

The few names the backend shares with the frontend (``nova-layout-1``,
``nova-components-1``, the built-in agent ids ``nova-dataviz-assistant``
and ``nova-skill-author``, and the Astro parity fixture ``neva-parity.json``
with its ``neva_specs`` key) change in the backend code and tests too
(``SHARED``); recorded benchmark turns keep what they recorded.

Left alone (``PROTECTED``): physical and engine names that wait for R7 or
another phase (the ``nova`` catalog in SQL, ``nova_*`` and ``NOVA_*`` names,
``nova.<db>.<table>`` references, ``nova://`` secret references), values the
backend sends or stores (a quoted ``"nova"``, such as the reasoning source,
the notebook engine or a principal), and the stored ``nova-openui-*``
catalogs. A line marked ``rebrand-<phase>: keep`` is left as it is.
"""

import re
import subprocess
from pathlib import Path

SUFFIXES = {
    ".ts", ".tsx", ".js", ".mjs", ".cjs", ".css", ".md", ".mdx", ".json", ".html", ".yml",
    ".yaml", ".txt", ".sh", ".py",
}
SKIP = re.compile(r"(?:^|/)pnpm-lock\.yaml$|/__screenshots__/|(?:^|/)node_modules/")
KEEP = re.compile(r"rebrand-[a-z0-9]+: keep")
#: Engineering docs that describe the frontend's identifiers follow them.
DOCS = ["docs/arch-09-neva-application-assistant.md"]
SHARED_PATHS = re.compile(r"^backend/(?:app|scripts|tests/(?:unit|eval|integration))/")
SHARED = re.compile(r"\bnova-(layout-1|components-1|dataviz-assistant|skill-author)\b")
#: The Astro parity fixture in the frontend, which a backend test reads too.
SHARED_PARITY = re.compile(r"\bneva(?=-parity\b|_specs\b)")

PROTECTED = re.compile(
    "|".join(
        [
            r"nova-openui-\d+",
            r"neva-assistant",  # the memory key migration 0075 moved, named as history
            r"\bnova://",
            r"aws://nova/",
            r"__nova__",
            r"\b(?:nova|NOVA)_\w+",
            r"\bNOVA\b",
            # nova.<database>.<table> and nova.<database> in SQL and docs.
            r"\bnova\.(?!(?:studio|migration|workspaces|dataviz|global|invalid|embedding)\b)(?=[<\w])",
            # A quoted value the backend sends or stores, and the catalog in docs.
            r"(?<=[\"'`\[])nova(?=[\"'`\]])",
            r"(?<=FROM )nova\b",
            r"(?<=catalog )nova\b",
        ]
    )
)
RULES = [
    (re.compile(r"\bNova Studio\b"), "LakeStudio"),
    (re.compile(r"Ne(?:va|ve)(?=[A-Z_\W]|$)"), "Astro"),
    (re.compile(r"(?<![A-Za-z])ne(?:va|ve)(?=[A-Z_.\-:/\"'` ]|\b)"), "astro"),
    (re.compile(r"(?<![A-Z])NEVA(?![A-Z])"), "ASTRO"),
    (re.compile(r"Nova(?=[A-Z_\W]|$)"), "LakeSpace"),
    (re.compile(r"(?<![A-Za-z])nova(?=[A-Z])"), "lakespace"),
    (re.compile(r"\bnova(?=: (?:nova|lakespace)Plugin\b)"), "lakespace"),
    (re.compile(r"(?<=--)nova-"), "lakespace-"),
    (re.compile(r"(?<![\w-])nova(?=[-:/][a-z<]|\.(?:studio|migration|workspaces|dataviz|global|invalid|embedding)\b)"),
     "lakespace"),
]
MOVE = [
    (re.compile(r"(?<![A-Za-z])neva(?=[-.])"), "astro"),
    (re.compile(r"(?<![A-Za-z])nova-"), "lakespace-"),
]


def tracked(*paths: str) -> list[str]:
    out = subprocess.run(
        ["git", "ls-files", "-z", "--", *paths], check=True, capture_output=True
    ).stdout
    return [p for p in out.decode().split("\0") if p]


def rename_line(line: str) -> str:
    if KEEP.search(line):
        return line
    held: list[str] = []

    def hold(match: re.Match[str]) -> str:
        held.append(match.group())
        return f"\x02{len(held) - 1}\x02"

    line = PROTECTED.sub(hold, line)
    for pattern, replacement in RULES:
        line = pattern.sub(replacement, line)
    return re.sub("\x02([0-9]+)\x02", lambda m: held[int(m.group(1))], line)


def rewrite(path: str, change) -> bool:
    file = Path(path)
    if file.suffix not in SUFFIXES or file.is_symlink() or not file.exists():
        return False
    try:
        with open(file, newline="") as handle:
            source = handle.read()
    except UnicodeDecodeError:
        return False
    result = "".join(change(line) for line in source.splitlines(keepends=True))
    if result == source:
        return False
    with open(file, "w", newline="") as handle:
        handle.write(result)
    return True


def move() -> None:
    for path in tracked("frontend"):
        name = Path(path).name
        if PROTECTED.search(name) or SKIP.search(path):
            continue
        new = name
        for pattern, replacement in MOVE:
            new = pattern.sub(replacement, new)
        if new != name:
            subprocess.run(["git", "mv", path, str(Path(path).with_name(new))], check=True)


def shared_line(line: str) -> str:
    if KEEP.search(line):
        return line
    return SHARED_PARITY.sub("astro", SHARED.sub(r"lakespace-\1", line))


if __name__ == "__main__":
    move()
    frontend = tracked("frontend", *DOCS)
    changed = [p for p in frontend if not SKIP.search(p) and rewrite(p, rename_line)]
    changed += [p for p in tracked("backend") if SHARED_PATHS.match(p) and rewrite(p, shared_line)]
    print("\n".join(changed))
