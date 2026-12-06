#!/usr/bin/env python3
"""Rebrand R2a: the engine's remaining lower-case ``nova`` code names become
``lakespace``. Idempotent; run from the repository root.

In the Rust crates, the identifier ``nova`` (the session field, the
``semantics::nova`` error adapter, the gateway's ``nova`` adapter and local
variables and parameters holding a ``LakeSpaceSession``) is renamed where it
appears as code. String literals, raw strings, character literals and comments
are left alone, because there ``nova`` is the physical catalog name
(``nova.public.t``), a Polaris realm or principal, or a document name, all of
which wait for the W5 cutover.

The Flight schema metadata keys the engine writes become ``lakespace.*``:
``nova.warning`` and ``nova.rows_affected``. These contracts are not live, so
they change without an alias (AGENTS.md). Kept:

* ``nova.changes``: an Iceberg table property stored in table metadata.
* ``NOVA_RECOVERY_PROTOCOL``: the name of a protocol document, which stays.
* Files an open engine pull request changes (``DEFERRED``). Rerun with the set
  emptied once it has merged; ``nova.table_uuid`` and ``nova.schema_id`` are
  read by the backend's gateway client in one of those files, so they move
  then, together with the reader.
"""

import re
import subprocess
from pathlib import Path

#: Files #592 changes; they move after it merges.
DEFERRED = {
    "engine/crates/lakespace-gateway/src/analyze.rs",
    "engine/crates/lakespace-sql/src/analyze.rs",
    "engine/crates/lakespace-sql/src/parser/mod.rs",
    "engine/crates/lakespace-sql/tests/it/analyze.rs",
    "engine/crates/lakespace-gateway/tests/it/flight_sql.rs",
}
FLIGHT_KEYS = {
    '"nova.warning"': '"lakespace.warning"',
    '"nova.rows_affected"': '"lakespace.rows_affected"',
}
IDENT = re.compile(r"(?<![A-Za-z0-9_])nova(?![A-Za-z0-9_])")
RAW_START = re.compile(r'(?<![A-Za-z0-9_])b?r(#*)"')


def _code_spans(source: str) -> list[tuple[int, int, bool]]:
    """(start, end, is_code) spans of ``source``; strings and comments are not code."""
    spans: list[tuple[int, int, bool]] = []
    i, start, n = 0, 0, len(source)

    def close_code(at: int) -> None:
        if at > start:
            spans.append((start, at, True))

    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ""
        if ch == "/" and nxt == "/":
            end = source.find("\n", i)
            end = n if end < 0 else end
        elif ch == "/" and nxt == "*":
            depth, j = 1, i + 2
            while j < n and depth:
                if source.startswith("/*", j):
                    depth, j = depth + 1, j + 2
                elif source.startswith("*/", j):
                    depth, j = depth - 1, j + 2
                else:
                    j += 1
            end = j
        elif (raw := RAW_START.match(source, i)) is not None:
            terminator = '"' + raw.group(1)
            found = source.find(terminator, raw.end())
            end = n if found < 0 else found + len(terminator)
        elif ch == '"' or (ch == "b" and nxt == '"' and not _ident_char(source, i - 1)):
            j = i + (2 if ch == "b" else 1)
            while j < n and source[j] != '"':
                j += 2 if source[j] == "\\" else 1
            end = j + 1
        elif ch == "'":
            # A character literal ('a', '\n', '\u{1F600}'), not a lifetime ('a).
            literal = re.compile(r"'(?:\\(?:u\{[0-9A-Fa-f]+\}|x[0-9A-Fa-f]{2}|.)|[^'\\])'")
            matched = literal.match(source, i)
            if matched is None:
                i += 1
                continue
            end = matched.end()
        else:
            i += 1
            continue
        close_code(i)
        spans.append((i, end, False))
        i = start = end
    close_code(n)
    return spans


def _ident_char(source: str, at: int) -> bool:
    return at >= 0 and (source[at].isalnum() or source[at] == "_")


def rename(source: str) -> str:
    out = []
    for begin, end, code in _code_spans(source):
        part = source[begin:end]
        if code:
            part = IDENT.sub("lakespace", part)
        else:
            part = FLIGHT_KEYS.get(part, part)
        out.append(part)
    return "".join(out)


def tracked() -> list[str]:
    listing = subprocess.run(
        ["git", "ls-files", "-z", "--", "engine/crates"], check=True, capture_output=True, text=True
    ).stdout
    return [name for name in listing.split("\0") if name.endswith(".rs")]


DOCS = (
    "docs/architecture/native-engine/ADR-002-nova-sql-dialect.md",
    "docs/architecture/native-engine/POLICY_STORE.md",
)


if __name__ == "__main__":
    for name in tracked():
        if name in DEFERRED:
            continue
        file = Path(name)
        with open(file, newline="") as handle:
            source = handle.read()
        result = rename(source)
        if result != source:
            with open(file, "w", newline="") as handle:
                handle.write(result)
    for name in DOCS:
        file = Path(name)
        text = file.read_text()
        updated = text.replace("`nova.warning`", "`lakespace.warning`")
        if updated != text:
            file.write_text(updated)
    # Afterwards run ``cargo fmt --all`` in ``engine/``.
