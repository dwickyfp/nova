#!/usr/bin/env python3
"""Rebrand R6e: the product name in the prose of docs/architecture (Nova -> LakeSpace).

Repeatable and idempotent. Run it from the repository root on any branch,
before or after merging the R6e commit, to apply the same renames to the
branch's own changes:

    python3 scripts/rebrand/r6e-docs-prose.py

What it renames, in Markdown under docs/architecture (imported source specs
under */source/ are history and stay):
  * "Nova Studio" -> "LakeStudio" and the word "Nova" -> "LakeSpace" in prose,
    headings and link text. Code spans, fenced code blocks, link targets and
    names such as NovaEngine, NOVA_SYSTEM, nova_meta or novaduck are left
    alone: they rename with their own phase.
  * links anywhere in the repository to a heading whose anchor changed.

Lines that say what the product was called carry `rebrand-r6e: keep` (an HTML
comment) and are skipped, as are lines marked for an earlier phase.
"""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

SCOPE = "docs/architecture"
KEEP = re.compile(r"rebrand-r(?:[0-9]+[a-z]?): keep")
FENCE = re.compile(r"^\s*(```|~~~)")
# Mermaid diagrams hold labels that readers see, so they count as prose.
PROSE_FENCE = re.compile(r"^\s*(```|~~~)\s*mermaid\b")
# A word "Nova" that is not part of an identifier, path, ID or compound name.
WORD = re.compile(r"(?<![\w$./`-])Nova(?![\w$`]|[-.][A-Za-z0-9_]*[A-Z_])(?!\.(?:md|py|rs)\b)")
STUDIO = re.compile(r"(?<![\w./-])Nova Studio\b")
LINK_TARGET = re.compile(r"(\]\()([^)\s]*)(\))")
HEADING = re.compile(r"^(#{1,6})\s+(.*?)\s*#*\s*$")


def slug(text: str) -> str:
    """GitHub's heading anchor."""
    text = re.sub(r"`([^`]*)`", r"\1", text)
    text = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", text)
    text = text.strip().lower()
    text = re.sub(r"[^\w\- ]", "", text)
    return text.replace(" ", "-")


def rename_prose(segment: str) -> str:
    """Rename outside link targets; segment holds no code span."""
    parts = LINK_TARGET.split(segment)
    out = []
    # split() with three groups yields: text, "](", target, ")", text, ...
    for index, part in enumerate(parts):
        if index % 4 == 0:
            part = STUDIO.sub("LakeStudio", part)
            part = WORD.sub("LakeSpace", part)
        out.append(part)
    return "".join(out)


def rename_line(line: str) -> str:
    if KEEP.search(line):
        return line
    # Odd pieces are code spans.
    pieces = re.split(r"(`+[^`]*`+)", line)
    return "".join(p if i % 2 else rename_prose(p) for i, p in enumerate(pieces))


BORDER = "│┃|┐┘┤╮╯→"


def keep_width(old: str, new: str) -> str:
    """Give back the width a rename added to a diagram line, from the padding
    (spaces or ─) before its last border, so right edges stay aligned."""
    grown = len(new) - len(old)
    last = max(new.rfind(c) for c in BORDER)
    if grown <= 0 or last < 0:
        return new
    start = new.find("LakeS")  # the first rename; only padding after it moves
    runs = [m for m in re.finditer(r" {2,}|─{2,}", new[:last]) if m.start() > start]
    runs = [m for m in runs if len(m.group()) > grown]
    if not runs:
        return new
    run = max(runs, key=lambda m: len(m.group()))
    return new[:run.start()] + run.group()[grown:] + new[run.end():]


def rename_file(path: Path, fences: bool = False) -> dict[str, str]:
    """Rename one file in place; return its changed heading anchors.

    With fences, the word also renames inside code blocks (diagrams, mockups
    and comments); compound code names still stay.
    """
    old_lines = path.read_text().splitlines(keepends=True)
    new_lines, anchors, fenced, prose = [], {}, False, False
    for line in old_lines:
        if FENCE.match(line):
            prose = not fenced and bool(PROSE_FENCE.match(line))
            fenced = not fenced
            new_lines.append(line)
            continue
        new = line if fenced and not (prose or fences) else rename_line(line)
        if fenced and fences and new != line:
            new = keep_width(line, new)
        new_lines.append(new)
        heading = HEADING.match(line.rstrip("\n"))
        if not fenced and heading and new != line:
            before = slug(heading.group(2))
            after = slug(HEADING.match(new.rstrip("\n")).group(2))
            if before != after:
                anchors[before] = after
    if new_lines != old_lines:
        path.write_text("".join(new_lines))
    return anchors


def tracked(*pathspec: str) -> list[Path]:
    out = subprocess.run(["git", "ls-files", "-z", *pathspec], check=True,
                         capture_output=True, text=True).stdout
    return [Path(p) for p in out.split("\0") if p]


def rename_docs(*pathspec: str, fences: bool = False) -> None:
    """Rename the Markdown files in pathspec and fix links to changed anchors."""
    changed: dict[Path, dict[str, str]] = {}
    for path in tracked(*pathspec):
        anchors = rename_file(path, fences)
        if anchors:
            changed[path.resolve()] = anchors
    # Fix links to the renamed anchors from every tracked Markdown file.
    if changed:
        link = re.compile(r"\]\(([^)#\s]*)#([^)\s]+)\)")
        for path in tracked("*.md"):
            text = path.read_text()

            def fix(match: re.Match[str], path: Path = path) -> str:
                target = (path.parent / match.group(1)).resolve() if match.group(1) else path.resolve()
                anchors = changed.get(target, {})
                anchor = anchors.get(match.group(2), match.group(2))
                return f"]({match.group(1)}#{anchor})"

            new = link.sub(fix, text)
            if new != text:
                path.write_text(new)


def main() -> int:
    if not Path(".git").exists():
        print("run from the repository root", file=sys.stderr)
        return 1
    rename_docs(f"{SCOPE}/*.md", f":!{SCOPE}/*/source/*")
    print("R6e renames applied; review with: git diff --word-diff")
    return 0


if __name__ == "__main__":
    sys.exit(main())
