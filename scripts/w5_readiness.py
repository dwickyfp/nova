#!/usr/bin/env python3
"""W5 go/no-go readiness report.

Reads the Phase 0 table of the W5 cutover plan (R1 to R18), the Engine Port
cutover audit, the metadata ownership inventory and the evidence each row
names, and prints every prerequisite as one of:

- ``done``: the row records no remaining step and its evidence holds;
- ``open``: engineering work remains, with the exact step;
- ``owner``: only the owner's input, decision or an approved window remains,
  with the owner inputs the plan lists for the row;
- ``cancelled``: the owner cancelled the prerequisite (the State cell starts
  with "Cancelled"); it no longer blocks the window.

The plan's State column is prose, so each sentence is classified by fixed
rules (``REMAINING``, ``OWNER_GATED``, ``IGNORED``). The report never infers
"done" from silence alone: a row is done only when no sentence records a
remaining step and no evidence check fails. Evidence checks only move a row
toward open.

Evidence:

- each file a row names in backticks exists in the repository;
- each named test file is run by CI (``.github/workflows/ci.yml``);
- each named ``test_...`` function exists in a test file;
- each metadata migration a row names (``0066``) exists;
- the metadata migrations are numbered without gap or duplicate;
- R1: every row of the cutover audit is LakeSpace-tested or retired;
- R10: every row of the ownership inventory is PG authority or retired,
  each PG target is created by a migration, and the counts match the plan;
- R12: ``docker compose config`` of the production template passes
  ``check-compose.py`` (reported as not checked without Docker).

Usage::

    python3 scripts/w5_readiness.py [--format text|markdown|json] [--strict]

It exits 0 unless ``--strict`` is given and a prerequisite is not done.
Standard library only.
"""

from __future__ import annotations

import argparse
import csv
import json
import re
import shutil
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PLAN = "docs/architecture/native-engine/W5_CUTOVER_PLAN.md"
AUDIT = "docs/architecture/production-refactor/ENGINE_PORT_CUTOVER_AUDIT.md"
OWNERSHIP = "docs/architecture/production-refactor/METADATA_OWNERSHIP.csv"
CI = ".github/workflows/ci.yml"
MIGRATIONS = "backend/metadata_migrations"
COMPOSE_DIR = "deploy/production"

DONE, OPEN, OWNER, CANCELLED = "done", "open", "owner", "cancelled"
#: A State cell that records the owner's cancellation of the prerequisite.
CANCELLED_STATE = re.compile(r"^\**Cancelled\b", re.IGNORECASE)

#: A sentence that records work still to do.
REMAINING = re.compile(
    r"^(open\b|remains?\b|in progress\b|in review\b|planned\b|needs\b)"
    r"|\bremains?( open)?\b|\bhas not been\b|\bhave not\b|\bnot (yet|created)\b"
    r"|\bnot in the template\b|\bstill\b|\bone per pr\b|\bonce\b.*\bon main\b|\barrives with\b"
    r"|\buntil step\b|\bcomes? later\b|\bwaits? for\b",
    re.IGNORECASE,
)
#: A remaining step that only the owner's input or an approved window unblocks.
OWNER_GATED = re.compile(
    r"approved window|rehearsal window|\bon the copy\b|copy rehearsal|production snapshot"
    r"|from the operator|\bthe owner'?s (credentials|input|decision)|from the owner"
    r"|production (run|host|user|export|size)"
    r"|step \d+ of the window",
    re.IGNORECASE,
)
#: Sentences about work after W5 are not prerequisites.
IGNORED = re.compile(r"\bafter W5\b", re.IGNORECASE)
#: Statuses of the cutover audit that close a row for R1.
AUDIT_DONE = re.compile(r"^\*\*(Port, LakeSpace-tested|Retired)", re.IGNORECASE)
#: Final dispositions of the ownership inventory (R10).
OWNERSHIP_FINAL = {"PG_AUTHORITY_ACTIVE", "RETIRED"}

#: A file a row names: a path with a directory, or a source or test file
#: name. A bare data file name (``policy-equivalence.json``) is a command's
#: output, not a repository file.
FILE_TOKEN = re.compile(
    r"`([\w.-]+/[\w./-]+\.\w+|[\w.-]+\.(?:py|rs|sh|sql|toml|tsx?))`")
#: A PL/pgSQL loop over table names: ``FOREACH t IN ARRAY ARRAY['a', ...]``
#: or ``FOR item IN SELECT * FROM (VALUES ('a', ...), ...)``.
TABLE_LOOP = re.compile(
    r"\b(?:FOREACH|FOR) \w+ IN (?P<head>.*?)\bLOOP\b(?P<body>.*?)\bEND LOOP",
    re.IGNORECASE | re.DOTALL)
TEST_FUNCTION = re.compile(r"`(test_\w+)`")


@dataclass
class Prerequisite:
    id: str
    title: str
    state_text: str
    remaining: list[str] = field(default_factory=list)
    owner_steps: list[str] = field(default_factory=list)
    owner_inputs: list[str] = field(default_factory=list)
    evidence_failures: list[str] = field(default_factory=list)
    evidence_notes: list[str] = field(default_factory=list)

    @property
    def cancelled(self) -> bool:
        return bool(CANCELLED_STATE.match(self.state_text))

    @property
    def status(self) -> str:
        if self.cancelled:
            return CANCELLED
        if self.remaining or self.evidence_failures:
            return OPEN
        if self.owner_steps or self.owner_inputs:
            return OWNER
        return DONE

    def as_dict(self) -> dict:
        return {
            "id": self.id,
            "title": self.title,
            "status": self.status,
            "remaining": self.remaining,
            "owner_steps": self.owner_steps,
            "owner_inputs": self.owner_inputs,
            "evidence_failures": self.evidence_failures,
            "evidence_notes": self.evidence_notes,
        }


# ── parsing ──────────────────────────────────────────────────────────────


def table_rows(markdown: str) -> list[list[str]]:
    """The body rows of the Markdown tables in ``markdown``, as cells."""
    rows = []
    for line in markdown.splitlines():
        line = line.strip()
        if not line.startswith("|") or re.fullmatch(r"\|[\s|:-]+\|", line):
            continue
        rows.append([cell.strip() for cell in line.strip("|").split(" | ")])
    return rows


def section(markdown: str, heading: str) -> str:
    """The text under the first heading that starts with ``heading``, to the
    next heading of the same or a higher level."""
    lines = markdown.splitlines()
    for i, line in enumerate(lines):
        match = re.match(r"(#+) (.*)", line)
        if match and match.group(2).startswith(heading):
            level = len(match.group(1))
            body = []
            for rest in lines[i + 1:]:
                nested = re.match(r"(#+) ", rest)
                if nested and len(nested.group(1)) <= level:
                    break
                body.append(rest)
            return "\n".join(body)
    return ""


def split_sentences(text: str) -> list[str]:
    """Sentence split that ignores periods inside parentheses or backticks."""
    out, current, paren, tick = [], [], 0, False
    for i, char in enumerate(text):
        current.append(char)
        if char == "`":
            tick = not tick
        elif not tick and char in "([":
            paren += 1
        elif not tick and char in ")]":
            paren = max(0, paren - 1)
        elif (char == "." and not tick and paren == 0
              and (i + 1 == len(text) or text[i + 1] == " ")):
            out.append("".join(current).strip().rstrip("."))
            current = []
    tail = "".join(current).strip().rstrip(".")
    if tail:
        out.append(tail)
    return [s for s in out if s]


def plain(text: str) -> str:
    """Markdown links reduced to their text."""
    return re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", text)


def classify(state_text: str) -> tuple[list[str], list[str]]:
    """The remaining engineering steps and owner-gated steps of a State cell."""
    remaining, owner = [], []
    for sentence in split_sentences(plain(state_text)):
        if IGNORED.search(sentence) or not REMAINING.search(sentence):
            continue
        (owner if OWNER_GATED.search(sentence) else remaining).append(sentence)
    return remaining, owner


def owner_inputs(plan: str) -> dict[str, list[str]]:
    """The numbered owner inputs under "Owner inputs", by prerequisite."""
    inputs: dict[str, list[str]] = {}
    current = None
    for line in section(plan, "Owner inputs").splitlines():
        heading = re.match(r"#+ (R\d+)\s*$", line)
        if heading:
            current = heading.group(1)
            inputs[current] = []
        elif current and (item := re.match(r"\d+\. (.*)", line)):
            inputs[current].append(item.group(1).strip())
    return inputs


def prerequisites(plan: str) -> list[Prerequisite]:
    """The R rows of the Phase 0 table."""
    table = section(plan, "Phase 0")
    rows = []
    for cells in table_rows(table):
        if not re.match(r"R\d+\b", cells[0]) or len(cells) < 5:
            continue
        remaining, owner = classify(cells[-1])
        rows.append(Prerequisite(
            id=cells[0], title=plain(cells[1]), state_text=cells[-1],
            remaining=remaining, owner_steps=owner,
        ))
    return rows


# ── evidence ─────────────────────────────────────────────────────────────


class Repo:
    """The repository's tracked files, and lookups over them."""

    def __init__(self, root: Path):
        self.root = root
        try:
            listed = subprocess.run(
                ["git", "ls-files"], cwd=root, capture_output=True, text=True, check=True,
            ).stdout.splitlines()
        except (OSError, subprocess.CalledProcessError):
            listed = [str(p.relative_to(root)) for p in root.rglob("*") if p.is_file()]
        self.files = [f for f in listed if "node_modules/" not in f]
        self._text: dict[str, str] = {}

    def read(self, path: str) -> str:
        if path not in self._text:
            try:
                self._text[path] = (self.root / path).read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError):
                self._text[path] = ""
        return self._text[path]

    def find(self, token: str) -> list[str]:
        """Tracked files whose path ends with ``token``."""
        token = token.lstrip("./")
        return [f for f in self.files if f == token or f.endswith("/" + token)]


def is_test_file(path: str) -> bool:
    name = path.rsplit("/", 1)[-1]
    return (name.startswith("test_") or "/tests/" in "/" + path) and path.endswith((".py", ".rs"))


def ci_runs(path: str, repo: Repo, ci: str) -> tuple[bool, str]:
    """Whether CI runs the test file ``path``, and why."""
    name = path.rsplit("/", 1)[-1]
    if re.search(rf"--(ignore|deselect)[= ]\S*{re.escape(name)}", ci):
        return False, "CI ignores it"
    if path.endswith(".rs"):
        return ("cargo test --workspace" in ci, "cargo test --workspace")
    if path.startswith(("backend/tests/unit/", "backend/tests/eval/")):
        return True, "the unit suite"
    if name in ci:
        return True, "named in CI"
    module = path.removeprefix("backend/").removesuffix(".py").replace("/", ".")
    if re.search(rf"-m {re.escape(module)}\b", ci):
        return True, "run as a module in CI"
    markers = set(re.findall(r"pytest\.mark\.(\w+)", repo.read(path)))
    if "engine" in markers and "tests/integration -m engine" in ci:
        return True, "the engine integration job"
    return False, "no CI job selects it"


def migration_numbers(repo: Repo) -> list[int]:
    return sorted(
        int(f.rsplit("/", 1)[-1][:4]) for f in repo.files
        if re.fullmatch(rf"{MIGRATIONS}/\d{{4}}_[\w-]+\.sql", f)
    )


def migrations_contiguous(numbers: list[int]) -> list[str]:
    problems = []
    if not numbers:
        return ["no metadata migrations found"]
    duplicates = sorted({n for n in numbers if numbers.count(n) > 1})
    if duplicates:
        problems.append("duplicate migration numbers " + ", ".join(f"{n:04d}" for n in duplicates))
    missing = sorted(set(range(1, numbers[-1] + 1)) - set(numbers))
    if missing:
        problems.append("missing migration numbers " + ", ".join(f"{n:04d}" for n in missing))
    return problems


def row_evidence(row: Prerequisite, line: str, repo: Repo, ci: str, numbers: set[int]) -> None:
    """Checks of the files, tests and migrations a plan row names."""
    for token in sorted(set(FILE_TOKEN.findall(line))):
        found = repo.find(token)
        if not found:
            row.evidence_failures.append(f"`{token}` is named but not in the repository")
            continue
        for path in found:
            if is_test_file(path):
                runs, why = ci_runs(path, repo, ci)
                if not runs:
                    row.evidence_failures.append(f"`{path}` is not run in CI ({why})")
    test_sources = [f for f in repo.files if is_test_file(f) and f.endswith(".py")]
    for name in sorted(set(TEST_FUNCTION.findall(line))):
        pattern = re.compile(rf"def {re.escape(name)}\b")
        if not any(pattern.search(repo.read(f)) for f in test_sources):
            row.evidence_failures.append(f"test `{name}` is named but not defined")
    for number in sorted({int(n) for n in re.findall(r"(?:metadata |\()(00\d\d)\b", line)}):
        if number not in numbers:
            row.evidence_failures.append(f"metadata migration {number:04d} is named but missing")


def audit_evidence(row: Prerequisite, audit: str) -> None:
    """R1: every Engine Port path is LakeSpace-tested or retired."""
    total = 0
    for heading in ("Product paths named for Lane C", "Other callers"):
        for cells in table_rows(section(audit, heading)):
            if len(cells) < 5 or cells[0] in ("Path", "Area"):
                continue
            total += 1
            status = cells[3]
            blocker = (split_sentences(plain(cells[4])) or ["no blocker recorded"])[0]
            if not AUDIT_DONE.match(status):
                label = re.match(r"\*\*([^*]+)\*\*", status)
                state = label.group(1) if label else status.split(" (")[0]
                row.evidence_failures.append(f"audit: {plain(cells[0])} is {state}: {blocker}")
    row.evidence_notes.append(f"cutover audit: {total} paths read")


def created_tables(sql: str) -> set[str]:
    """Tables the migrations create, directly or in a loop over names."""
    tables = {name.lower() for name in re.findall(
        r'CREATE TABLE (?:IF NOT EXISTS )?(?:"?\w+"?\.)?"?(\w+)\b"?(?!\.)', sql, re.IGNORECASE)}
    for loop in TABLE_LOOP.finditer(sql):
        if re.search(r"CREATE TABLE", loop.group("body"), re.IGNORECASE):
            head = loop.group("head")
            names = (re.findall(r"\(\s*'(\w+)'", head) if re.search(r"\bVALUES\b", head, re.I)
                     else re.findall(r"'(\w+)'", head))
            tables |= {n.lower() for n in names}
    return tables


def ownership_evidence(row: Prerequisite, inventory: str, repo: Repo) -> None:
    """R10: every inventory row is final and each PG target is created."""
    records = list(csv.DictReader(inventory.splitlines()))
    statuses: dict[str, int] = {}
    for record in records:
        statuses[record["cutover_status"]] = statuses.get(record["cutover_status"], 0) + 1
        if record["cutover_status"] not in OWNERSHIP_FINAL:
            row.evidence_failures.append(
                f"inventory: {record['source_table']} is {record['cutover_status']}")
    created = created_tables("\n".join(
        repo.read(f) for f in repo.files if f.startswith(MIGRATIONS + "/") and f.endswith(".sql")))
    for record in records:
        target = record.get("target_pg_table", "").split(".")[-1].lower()
        if record["cutover_status"] == "PG_AUTHORITY_ACTIVE" and target and target not in created:
            row.evidence_failures.append(
                f"inventory: {record['source_table']} targets {target}, which no migration creates")
    summary = ", ".join(f"{count} {status}" for status, count in sorted(statuses.items()))
    row.evidence_notes.append(f"ownership inventory: {len(records)} rows ({summary})")
    claimed = re.search(
        r"all (\d+) rows are final, (\d+) `PG_AUTHORITY_ACTIVE` and (\d+) `RETIRED`",
        row.state_text)
    actual = (len(records), statuses.get("PG_AUTHORITY_ACTIVE", 0), statuses.get("RETIRED", 0))
    if claimed and tuple(int(n) for n in claimed.groups()) != actual:
        row.evidence_failures.append(
            "the plan's counts {}/{}/{} differ from the inventory's {}/{}/{}".format(
                *claimed.groups(), *actual))


def compose_evidence(row: Prerequisite, root: Path) -> None:
    """R12: the production template resolves and passes check-compose.py."""
    if not shutil.which("docker"):
        row.evidence_notes.append("check-compose: not checked (no docker on this host)")
        return
    directory = root / COMPOSE_DIR
    config = subprocess.run(
        ["docker", "compose", "-f", "compose.yaml", "config", "--format", "json"],
        cwd=directory, capture_output=True, text=True,
    )
    if config.returncode != 0:
        row.evidence_failures.append(
            "docker compose config fails: " + (config.stderr.strip().splitlines() or ["?"])[-1])
        return
    check = subprocess.run(
        [sys.executable, "check-compose.py"], cwd=directory, input=config.stdout,
        capture_output=True, text=True,
    )
    if check.returncode != 0:
        row.evidence_failures.extend(
            "check-compose: " + line.removeprefix("compose.yaml: ")
            for line in check.stderr.strip().splitlines())
    else:
        row.evidence_notes.append("check-compose: passed")


def readiness(root: Path = ROOT, run_compose: bool = True) -> tuple[list[Prerequisite], list[str]]:
    """The prerequisites with their evidence, and repository-wide problems."""
    repo = Repo(root)
    plan = repo.read(PLAN)
    if not plan:
        raise SystemExit(f"{PLAN} not found")
    ci = repo.read(CI)
    numbers = migration_numbers(repo)
    general = migrations_contiguous(numbers)
    inputs = owner_inputs(plan)
    lines = {cells[0]: line for line in section(plan, "Phase 0").splitlines()
             if (cells := [c.strip() for c in line.strip().strip("|").split(" | ")])}
    rows = prerequisites(plan)
    for row in rows:
        if row.cancelled:
            # A cancelled row names files that may be gone; nothing to prove.
            continue
        row_evidence(row, lines.get(row.id, ""), repo, ci, set(numbers))
        base = row.id.split()[0]
        if row.id == base:
            row.owner_inputs = inputs.get(base, [])
        if row.id == "R1":
            audit_evidence(row, repo.read(AUDIT))
        if row.id == "R10":
            ownership_evidence(row, repo.read(OWNERSHIP), repo)
        if row.id == "R12" and run_compose:
            compose_evidence(row, root)
    expected = {f"R{n}" for n in range(1, 19)}
    missing = sorted(expected - {r.id for r in rows}, key=lambda r: int(r[1:]))
    if missing:
        general.append("the plan has no row for " + ", ".join(missing))
    return rows, general


# ── output ───────────────────────────────────────────────────────────────

LABEL = {DONE: "DONE", OPEN: "OPEN", OWNER: "WAITING ON OWNER", CANCELLED: "CANCELLED"}


def render_text(rows: list[Prerequisite], general: list[str]) -> str:
    out = []
    for row in rows:
        out.append(f"{row.id:<28} {LABEL[row.status]:<17} {row.title}")
        if row.cancelled:
            continue
        for step in row.remaining:
            out.append(f"    remaining: {step}")
        for failure in row.evidence_failures:
            out.append(f"    evidence: {failure}")
        for step in row.owner_steps:
            out.append(f"    owner: {step}")
        for n, item in enumerate(row.owner_inputs, 1):
            out.append(f"    owner input {n}: {item}")
        for note in row.evidence_notes:
            out.append(f"    checked: {note}")
    out.append("")
    for problem in general:
        out.append(f"repository: {problem}")
    if not general:
        out.append("repository: metadata migrations numbered without gap or duplicate")
    out.append(summary(rows, general))
    return "\n".join(out)


def render_markdown(rows: list[Prerequisite], general: list[str]) -> str:
    out = ["# W5 readiness", "", summary(rows, general), "",
           "| Prerequisite | State | Remaining |", "|---|---|---|"]
    for row in rows:
        if row.cancelled:
            out.append(f"| {row.id}: {row.title.replace('|', '/')} | {LABEL[CANCELLED]} | None |")
            continue
        steps = ([f"Remaining: {s}" for s in row.remaining]
                 + [f"Evidence: {s}" for s in row.evidence_failures]
                 + [f"Owner: {s}" for s in row.owner_steps]
                 + ([f"Owner inputs: {len(row.owner_inputs)} (listed below)"]
                    if row.owner_inputs else []))
        cell = "<br>".join(s.replace("|", "\\|") for s in steps) or "None"
        out.append(f"| {row.id}: {row.title.replace('|', '/')} | {LABEL[row.status]} | {cell} |")
    for row in rows:
        if row.owner_inputs and row.status not in (DONE, CANCELLED):
            out += ["", f"## {row.id} owner inputs", ""]
            out += [f"{n}. {item}" for n, item in enumerate(row.owner_inputs, 1)]
    if general:
        out += ["", "## Repository", ""] + [f"- {p}" for p in general]
    return "\n".join(out) + "\n"


def summary(rows: list[Prerequisite], general: list[str]) -> str:
    counts = {state: sum(r.status == state for r in rows)
              for state in (DONE, OPEN, OWNER, CANCELLED)}
    verdict = "GO" if counts[OPEN] == counts[OWNER] == 0 and not general else "NO-GO"
    cancelled = f", {counts[CANCELLED]} cancelled" if counts[CANCELLED] else ""
    return (f"{verdict}: {counts[DONE]} done, {counts[OPEN]} open, "
            f"{counts[OWNER]} waiting on the owner{cancelled}, of {len(rows)} prerequisites")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--format", choices=("text", "markdown", "json"), default="text")
    parser.add_argument("--strict", action="store_true",
                        help="exit 1 unless every prerequisite is done")
    parser.add_argument("--no-compose", action="store_true",
                        help="skip the docker compose check of the production template")
    args = parser.parse_args(argv)
    rows, general = readiness(run_compose=not args.no_compose)
    if args.format == "json":
        print(json.dumps({"summary": summary(rows, general), "repository": general,
                          "prerequisites": [r.as_dict() for r in rows]}, indent=2))
    elif args.format == "markdown":
        print(render_markdown(rows, general), end="")
    else:
        print(render_text(rows, general))
    ready = all(r.status in (DONE, CANCELLED) for r in rows) and not general
    return 1 if args.strict and not ready else 0


if __name__ == "__main__":
    sys.exit(main())
