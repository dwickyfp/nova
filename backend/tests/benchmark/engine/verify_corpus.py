"""Check an extracted corpus before it is shared or committed (C1 S2).

    uv run python -m tests.benchmark.engine.verify_corpus <directory> [--forbid <file>]

Checks every line of ``corpus.jsonl`` and the whole of ``summary.json``:

- each corpus record has exactly the expected fields, so no identity column
  can be present;
- each ``sql`` shape lexes with no literal values except LIMIT/OFFSET counts;
- no text anywhere looks like an IPv4/IPv6 address, an e-mail address, a UUID,
  a long hexadecimal token (such as a session id) or a JWT;
- with ``--forbid``, no text contains any word from that file (one per line),
  for example the deployment's user names. Matching ignores case.

Findings are printed as line number, shape id and kind only, never the
matched text. The exit status is 1 when anything is found.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

from tests.benchmark.engine.corpus import RedactionRefused, assert_literal_free

RECORD_FIELDS = frozenset({
    "shape_id", "workload_class", "statement_kind", "executions", "errors", "refusals",
    "from_worksheet", "history_duration_ms", "first_month", "last_month", "tables", "sql",
})
PATTERNS = {
    "ipv4": re.compile(r"(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])"),
    "ipv6": re.compile(r"\b(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}\b", re.I),
    "email": re.compile(r"[\w.+-]+@[\w-]+\.[\w.-]+"),
    "uuid": re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b",
                       re.I),
    "hex_token": re.compile(r"\b[0-9a-f]{24,}\b", re.I),
    "jwt": re.compile(r"\beyJ[\w-]+\.[\w-]+\.[\w-]+"),
}


def _text_findings(text: str, forbidden: list[str]) -> list[str]:
    kinds = [kind for kind, pattern in PATTERNS.items() if pattern.search(text)]
    lowered = text.casefold()
    kinds += ["forbidden_word" for word in forbidden if word and word.casefold() in lowered][:1]
    return kinds


def verify(directory: Path, forbidden: list[str]) -> list[str]:
    findings: list[str] = []
    corpus = directory / "corpus.jsonl"
    summary = directory / "summary.json"
    for path in (corpus, summary):
        if not path.is_file():
            findings.append(f"{path.name}: missing")
    if findings:
        return findings
    for number, line in enumerate(corpus.read_text(encoding="utf-8").splitlines(), start=1):
        try:
            record = json.loads(line)
        except json.JSONDecodeError:
            findings.append(f"corpus.jsonl:{number}: not JSON")
            continue
        shape = record.get("shape_id", "?")
        if set(record) != RECORD_FIELDS:
            findings.append(f"corpus.jsonl:{number} {shape}: unexpected fields")
        try:
            assert_literal_free(str(record.get("sql", "")))
        except RedactionRefused:
            findings.append(f"corpus.jsonl:{number} {shape}: literal value in sql")
        for kind in _text_findings(line, forbidden):
            findings.append(f"corpus.jsonl:{number} {shape}: {kind}")
    for kind in _text_findings(summary.read_text(encoding="utf-8"), forbidden):
        findings.append(f"summary.json: {kind}")
    return findings


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("directory", type=Path)
    parser.add_argument("--forbid", type=Path, default=None)
    args = parser.parse_args(argv)
    forbidden = []
    if args.forbid is not None:
        forbidden = [w.strip() for w in args.forbid.read_text().splitlines() if w.strip()]
    findings = verify(args.directory, forbidden)
    for finding in findings:
        print(finding)
    print("no findings" if not findings else f"{len(findings)} finding(s)")
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main())
