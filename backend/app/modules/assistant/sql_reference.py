"""Bounded syntax lookup from the exact grammar packaged with the app.

On an engine that analyses statements (the LakeSpace engine) the reference is
the LakeSpace SQL grammar, ``lakespace_grammar.ebnf`` beside this module. It is
generated from ``docs/architecture/native-engine/grammar`` by
``scripts/generate_lakespace_grammar_reference.py``. A unit test keeps it equal
to the docs, and ``lakespace-sql``'s ``grammar_reference`` test keeps its object
kinds equal to the gateway parser's. On StarRocks it is the packaged
``StarRocks.g4``, until that grammar is deleted (W5 step 11).
"""

from __future__ import annotations

import hashlib
import re
from functools import lru_cache
from pathlib import Path

_GRAMMAR = Path(__file__).resolve().parents[2] / "sql_dialect" / "grammar" / "StarRocks.g4"
LAKESPACE_GRAMMAR = Path(__file__).resolve().with_name("lakespace_grammar.ebnf")
LAKESPACE_GRAMMAR_HEADER = (
    "-- LakeSpace SQL grammar reference, generated from "
    "docs/architecture/native-engine/grammar\n"
    "-- by backend/scripts/generate_lakespace_grammar_reference.py. Do not edit.\n"
)
_RULE_START = re.compile(r"^([a-z_][a-z0-9_]*)\s*::=")
#: A comment line that opens with a phase tag introduces the next production.
_PHASE_TAG = re.compile(r"^--\s*\[(?:v1|v1\.x|P2|P3)\]")

_STARROCKS_PREFACE = (
    "StarRocks 4.1.4 + LakeSpace packaged syntax. ANTLR notation: ? optional, "
    "* repetition, | alternatives; lowercase names refer to other rules. "
    "This is syntax evidence, not runtime/permission/function availability. "
    "LakeSpace ML/task/password parsers and sql-extensions take precedence. "
    "Do not expose this notation as executable SQL.\n\n"
)
_LAKESPACE_PREFACE = (
    "LakeSpace SQL grammar. EBNF: [ ] optional, * zero or more, + one or more, "
    "| alternatives, list(a) is a comma-separated list; KEYWORDS are terminals and "
    "lowercase names refer to other rules. A rule tagged later than [v1] is "
    "reserved and refused. This is syntax evidence, not runtime, permission or "
    "function availability. Do not expose this notation as executable SQL.\n\n"
)


@lru_cache(maxsize=1)
def grammar_rules() -> dict[str, str]:
    """The StarRocks grammar's rules by name."""
    source = _GRAMMAR.read_text(encoding="utf-8")
    source = re.sub(r"/\*.*?\*/|//[^\n]*", "", source, flags=re.S)
    starts = list(re.finditer(r"(?m)^([a-z]\w*)(?:\s*\[[^\]]*\])?\s*:", source))
    rules = {}
    for index, match in enumerate(starts):
        end = starts[index + 1].start() if index + 1 < len(starts) else len(source)
        body = source[match.end():end].strip().removesuffix(";").strip()
        rules[match[1]] = f"{match[1]}\n    : {body}\n    ;"
    return rules


def _anchor(heading: str) -> str:
    return re.sub(r"[^a-z0-9 -]", "", heading.lower()).strip().replace(" ", "-")


def render_lakespace_reference(grammar_dir: Path) -> str:
    """The packaged reference for the grammar docs in ``grammar_dir``.

    Each production of an ``ebnf`` block becomes one entry, with the comments
    that follow it and a phase tag written just before it, under a
    ``-- source: <file>#<section>`` line.
    """
    entries: list[str] = []
    for path in sorted(grammar_dir.glob("*.md")):
        section = ""
        block: list[str] | None = None
        for line in path.read_text(encoding="utf-8").splitlines():
            if block is None:
                if line.startswith("#"):
                    section = _anchor(line.lstrip("#"))
                elif line.strip() == "```ebnf":
                    block = []
                continue
            if line.strip() != "```":
                block.append(line.rstrip())
                continue
            source = f"-- source: {path.name}#{section}" if section else f"-- source: {path.name}"
            current: list[str] | None = None
            pending: list[str] = []
            for text in block:
                if _RULE_START.match(text):
                    if current is not None:
                        entries.append("\n".join([source, *current]).rstrip())
                    current, pending = [*pending, text], []
                elif current is None or _PHASE_TAG.match(text.strip()):
                    if text.strip():
                        pending.append(text)
                elif text.strip():
                    current.append(text)
            if current is not None:
                entries.append("\n".join([source, *current]).rstrip())
            block = None
    return LAKESPACE_GRAMMAR_HEADER + "\n" + "\n\n".join(entries) + "\n"


@lru_cache(maxsize=1)
def lakespace_rules() -> dict[str, str]:
    """The LakeSpace grammar's productions by name; a name defined in several
    places keeps every definition."""
    rules: dict[str, str] = {}
    text = LAKESPACE_GRAMMAR.read_text(encoding="utf-8").removeprefix(LAKESPACE_GRAMMAR_HEADER)
    for entry in text.strip().split("\n\n"):
        for line in entry.splitlines():
            match = _RULE_START.match(line)
            if match:
                name = match[1]
                rules[name] = f"{rules[name]}\n\n{entry}" if name in rules else entry
                break
    return rules


def _words(value: str) -> set[str]:
    value = re.sub(r"([a-z])([A-Z])", r"\1 \2", value).lower()
    words = set(re.findall(r"[a-z]+", value)) - {"sql", "syntax", "statement", "stmt"}
    if "database" in words:
        words.add("db")
    return words


def syntax_references(query: str) -> list[dict[str, str]]:
    from app.sql_frontend.engine import current_engine

    if current_engine().analyzes_statements:
        rules, preface = lakespace_rules(), _LAKESPACE_PREFACE
    else:
        rules, preface = grammar_rules(), _STARROCKS_PREFACE
    terms = _words(query)
    ranked = []
    for name, body in rules.items():
        words = _words(name)
        score = 100 if query.strip().casefold() == name.casefold() else 0
        score += 5 * len(terms & words) - len(words - terms)
        if terms and not terms & words and not score >= 100:
            continue
        if score > 0:
            ranked.append((score, name, body))
    ranked.sort(key=lambda row: (-row[0], len(row[1]), row[1]))
    references = []
    for _, name, body in ranked[:3]:
        definition = re.sub(r"(?m)^--[^\n]*$", "", body)
        dependencies = [
            word for word in dict.fromkeys(re.findall(r"\b[a-z]\w*\b", definition))
            if word != name
        ]
        text = preface + body
        for dependency in dependencies:
            if dependency in rules and len(text) + len(rules[dependency]) < 3200:
                text += "\n\n" + rules[dependency]
        text += "\n\nFor another rule use search_knowledge with syntax:<exactRuleName>."
        references.append({"source": f"syntax:{name}", "text": text[:3500],
                           "revision": hashlib.sha256(body.encode()).hexdigest()[:16],
                           "truncated": str(len(text) > 3500).lower()})
    return references
