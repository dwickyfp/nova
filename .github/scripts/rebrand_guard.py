#!/usr/bin/env python3
"""Rebrand guard: a name a finished rebrand phase renamed may only go down.

The rebrand lands in phases (``.github/rebrand-guard/phases.toml``). Each
phase lists the old names it renames. Once a phase is marked done, the guard
counts the tracked lines that still carry one of its names, per top-level
area, after removing the paths and tokens in the allowlist and the lines
marked ``rebrand-<phase>: keep``. The check fails when any area, or the number
of tracked paths that carry such a name, rises above the committed baseline.
The baseline itself may only go down: with ``--base`` the committed baseline
is also capped by the baseline of the base revision, so a pull request cannot
raise it.

Names of phases that are not done yet (everything else that still says
``nova`` or ``neva``) are allowed, so work in flight keeps using the names
the code has today; their total is reported for information only.

A phase with ``blocks_when_only = [...]`` is the final, blocking guard (R8).
It becomes active by itself once every other phase except the listed ones is
done, without being marked done. Its names then count everywhere except the
names of the listed phases (still allowed until they land). The change that
activates it records the measured counts as a blocking baseline
(``"blocking": true``); from then on every area may only go down, as before,
until it reaches zero.

The spelling ``Lakespace`` (lowercase ``s``) is refused outright; types use
``LakeSpace``.

Usage:
  rebrand_guard.py [--base <rev>]   check against the baseline
  rebrand_guard.py --update         write the current counts as the baseline

The allowlist (``.github/rebrand-guard/allowlist.toml``) gives a reason and
the rebrand phase that removes every entry; an entry whose phase is done is
refused. See the naming rules in AGENTS.md.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tomllib
from collections import Counter
from dataclasses import dataclass
from pathlib import Path

CONFIG_DIR = Path(".github/rebrand-guard")
ALLOWLIST = CONFIG_DIR / "allowlist.toml"
PHASES = CONFIG_DIR / "phases.toml"
BASELINE = CONFIG_DIR / "baseline.json"

OLD_NAME = re.compile(r"nova|neva", re.IGNORECASE)
MISSPELLED = re.compile(r"Lakespace")
AREAS = ("backend", "docs", "engine", "docker", "frontend")
PATHS_KEY = "paths"


@dataclass(frozen=True)
class Phase:
    id: str
    done: bool
    names: tuple[re.Pattern[str], ...]
    # Where the names count; empty means everywhere.
    paths: tuple[re.Pattern[str], ...] = ()
    # For the blocking phase: the phases that may still be pending when it
    # activates, and their names, which it does not count.
    blocks_when_only: tuple[str, ...] = ()
    exempt: tuple[re.Pattern[str], ...] = ()

    def applies_to(self, path: str) -> bool:
        return not self.paths or any(p.match(path) for p in self.paths)

    @property
    def keep_marker(self) -> str:
        return f"rebrand-{self.id.lower()}: keep"


@dataclass(frozen=True)
class Allowlist:
    paths: tuple[re.Pattern[str], ...]
    tokens: tuple[re.Pattern[str], ...]
    # Names of finished phases; empty until the first phase is done.
    enforced: tuple[Phase, ...] = ()
    # True once a blocking phase is active: every old name counts.
    blocking: bool = False


def glob_regex(glob: str) -> re.Pattern[str]:
    """A path glob as a regex: ``**`` spans directories, ``*`` and ``?`` do not."""
    out = []
    i = 0
    while i < len(glob):
        if glob.startswith("**/", i):
            out.append("(?:.*/)?")
            i += 3
        elif glob.startswith("**", i):
            out.append(".*")
            i += 2
        elif glob[i] == "*":
            out.append("[^/]*")
            i += 1
        elif glob[i] == "?":
            out.append("[^/]")
            i += 1
        else:
            out.append(re.escape(glob[i]))
            i += 1
    return re.compile("".join(out) + r"\Z")


def load_phases(text: str) -> tuple[Phase, ...]:
    """Parses the phases; each names its scope and at least one old-name pattern."""
    data = tomllib.loads(text)
    unknown = set(data) - {"phases"}
    if unknown:
        raise ValueError(f"unknown phases sections: {sorted(unknown)}")
    phases = []
    seen = set()
    for entry in data.get("phases", []):
        pid = str(entry.get("id", "")).strip()
        if not re.fullmatch(r"R[0-9]+(?:[a-z][0-9]?)?|W[0-9]+", pid) or pid in seen:
            raise ValueError(
                f"phase id {pid!r} must be a unique R<n>, R<n><part>, R<n><part><step> or W<n>"
            )
        seen.add(pid)
        if not isinstance(entry.get("done"), bool):
            raise ValueError(f"phase {pid} needs done = true or false")
        if not str(entry.get("scope", "")).strip():
            raise ValueError(f"phase {pid} lacks scope")
        names = entry.get("names") or []
        if not names:
            raise ValueError(f"phase {pid} lists no names")
        paths = entry.get("paths", [])
        if not isinstance(paths, list):
            raise ValueError(f"phase {pid} paths must be a list of globs")
        pending = entry.get("blocks_when_only", [])
        if not isinstance(pending, list):
            raise ValueError(f"phase {pid} blocks_when_only must be a list of phase ids")
        phases.append(Phase(
            pid, entry["done"], tuple(re.compile(n) for n in names),
            tuple(glob_regex(g) for g in paths), tuple(str(p) for p in pending),
        ))
    by_id = {p.id: p for p in phases}
    for index, phase in enumerate(phases):
        unknown = [p for p in phase.blocks_when_only if p not in by_id or p == phase.id]
        if unknown:
            raise ValueError(f"phase {phase.id} blocks_when_only names unknown phases {unknown}")
        if phase.blocks_when_only:
            exempt = tuple(n for p in phase.blocks_when_only for n in by_id[p].names)
            phases[index] = Phase(
                phase.id, phase.done, phase.names, phase.paths, phase.blocks_when_only, exempt
            )
    return tuple(phases)


def blocking_phases(phases: tuple[Phase, ...]) -> tuple[Phase, ...]:
    """Blocking phases that are active: every phase but them and the ones they
    wait for is done."""
    active = []
    for phase in phases:
        if not phase.blocks_when_only:
            continue
        waiting = {phase.id, *phase.blocks_when_only}
        if all(p.done for p in phases if p.id not in waiting):
            active.append(phase)
    return tuple(active)


def load_allowlist(text: str, phases: tuple[Phase, ...] = ()) -> Allowlist:
    """Parses the allowlist; every entry must name a reason and a phase, and
    no entry may outlive the phase that removes it."""
    data = tomllib.loads(text)
    done = {p.id for p in phases if p.done}
    unknown = set(data) - {"paths", "tokens"}
    if unknown:
        raise ValueError(f"unknown allowlist sections: {sorted(unknown)}")
    for section in ("paths", "tokens"):
        for entry in data.get(section, []):
            key = "glob" if section == "paths" else "pattern"
            missing = [k for k in (key, "reason", "removed_in") if not str(entry.get(k, "")).strip()]
            if missing:
                raise ValueError(f"allowlist {section} entry {entry} lacks {', '.join(missing)}")
            if entry["removed_in"] in done:
                raise ValueError(
                    f"allowlist {section} entry {entry[key]!r} outlived phase"
                    f" {entry['removed_in']}, which is done: remove it"
                )
    blocking = blocking_phases(phases)
    return Allowlist(
        paths=tuple(glob_regex(e["glob"]) for e in data.get("paths", [])),
        tokens=tuple(re.compile(e["pattern"]) for e in data.get("tokens", [])),
        enforced=tuple(p for p in phases if p.done and p not in blocking) + blocking,
        blocking=bool(blocking),
    )


def area_of(path: str) -> str:
    top = path.split("/", 1)[0]
    return top if top in AREAS else "other"


def strip_tokens(line: str, allow: Allowlist) -> str | None:
    """The line without allowlisted tokens, or None when no old name is left."""
    if not OLD_NAME.search(line):
        return None
    for token in allow.tokens:
        line = token.sub("", line)
    return line if OLD_NAME.search(line) else None


def has_old_name(line: str, allow: Allowlist) -> bool:
    """True when the line carries any old name after allowlisted tokens."""
    return strip_tokens(line, allow) is not None


def counts_line(line: str, allow: Allowlist, path: str = "") -> bool:
    """True when the line, in ``path``, carries a name of a finished phase
    that applies there and the line does not mark as kept for that phase."""
    rest = strip_tokens(line, allow)
    if rest is None:
        return False
    return any(
        phase.applies_to(path)
        and phase.keep_marker not in line
        and any(n.search(_without(rest, phase.exempt)) for n in phase.names)
        for phase in allow.enforced
    )


def _without(line: str, names: tuple[re.Pattern[str], ...]) -> str:
    for name in names:
        line = name.sub("", line)
    return line


def scan_text(path: str, text: str, allow: Allowlist) -> tuple[int, int, list[str]]:
    """Counted lines, lines with any old name, and misspellings of one file."""
    count = 0
    total = 0
    misspelled = []
    for number, line in enumerate(text.splitlines(), 1):
        if has_old_name(line, allow):
            total += 1
            if counts_line(line, allow, path):
                count += 1
        if MISSPELLED.search(line):
            misspelled.append(f"{path}:{number}: {line.strip()[:160]}")
    return count, total, misspelled


def tracked_files() -> list[str]:
    out = subprocess.run(
        ["git", "ls-files", "-z"], check=True, capture_output=True
    ).stdout.decode()
    return [p for p in out.split("\0") if p]


def read_text(path: str) -> str | None:
    """The file as text, or None for a binary file, a symlink or a deleted path."""
    if os.path.islink(path):
        return None
    try:
        raw = Path(path).read_bytes()
    except FileNotFoundError:
        return None
    if b"\0" in raw[:8192]:
        return None
    return raw.decode("utf-8", errors="replace")


def scan(files: list[str], allow: Allowlist) -> tuple[Counter[str], int, list[str]]:
    """Counted lines per area (and paths), all old-name lines, misspellings."""
    counts: Counter[str] = Counter({area: 0 for area in (*AREAS, "other", PATHS_KEY)})
    total = 0
    misspelled: list[str] = []
    for path in files:
        if any(p.match(path) for p in allow.paths):
            continue
        if counts_line(path, allow, path):
            counts[PATHS_KEY] += 1
        text = read_text(path)
        if text is None:
            continue
        lines, old, bad = scan_text(path, text, allow)
        counts[area_of(path)] += lines
        total += old
        misspelled.extend(bad)
    return counts, total, misspelled


def baseline_at(rev: str) -> dict[str, int] | None:
    """The committed baseline at a revision, or None before the guard existed."""
    data = baseline_file_at(rev)
    return None if data is None else data["counts"]


def baseline_file_at(rev: str) -> dict | None:
    shown = subprocess.run(
        ["git", "show", f"{rev}:{BASELINE.as_posix()}"], capture_output=True
    )
    if shown.returncode != 0:
        return None
    return json.loads(shown.stdout)


def added_lines(base: str, allow: Allowlist) -> list[str]:
    """Lines the change adds that carry an old name, for the failure report."""
    diff = subprocess.run(
        ["git", "diff", "--unified=0", "--no-color", f"{base}...HEAD"],
        check=True, capture_output=True,
    ).stdout.decode("utf-8", errors="replace")
    found = []
    path = ""
    for line in diff.splitlines():
        if line.startswith("+++ "):
            path = line[6:] if line.startswith("+++ b/") else ""
        elif line.startswith("+") and path and not any(p.match(path) for p in allow.paths):
            if counts_line(line[1:], allow, path):
                found.append(f"{path}: {line[1:].strip()[:160]}")
    return found


def compare(current: Counter[str], limit: dict[str, int]) -> list[str]:
    return [
        f"{key}: {current[key]} > baseline {limit.get(key, 0)}"
        for key in sorted(current)
        if current[key] > limit.get(key, 0)
    ]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--base", help="base revision of a pull request")
    parser.add_argument("--update", action="store_true", help="rewrite the baseline")
    args = parser.parse_args(argv)

    allow = load_allowlist(ALLOWLIST.read_text(), load_phases(PHASES.read_text()))
    current, total, misspelled = scan(tracked_files(), allow)
    report = {key: current[key] for key in sorted(current)}

    if args.update:
        written: dict = {"counts": report}
        if allow.blocking:
            written["blocking"] = True
        BASELINE.write_text(json.dumps(written, indent=2) + "\n")
        print(f"baseline written: {written}")
        return 0

    stored = json.loads(BASELINE.read_text())
    committed = stored["counts"]
    limit = dict(committed)
    if allow.blocking and not stored.get("blocking"):
        print(
            "::error::the final guard (R8) is active: run .github/scripts/rebrand_guard.py"
            " --update to record its baseline, which then may only go down"
        )
        return 1
    if args.base:
        base_file = baseline_file_at(args.base)
        before = None if base_file is None else base_file["counts"]
        # The change that activates the final guard counts every old name for
        # the first time: its baseline starts the ratchet instead of being
        # compared with the narrower one before it.
        if before is not None and bool(base_file.get("blocking")) == allow.blocking:
            raised = compare(Counter(committed), before)
            for item in raised:
                print(f"::error::the baseline may only go down; {item}")
            if raised:
                return 1
            limit = {k: min(v, before.get(k, v)) for k, v in committed.items()}

    done = ", ".join(p.id for p in allow.enforced) or "none"
    print(f"names of finished phases ({done}) outside the allowlist: {report}")
    print(f"all old-name lines, for information (later phases are allowed): {total}")
    failures = compare(current, limit)
    for item in misspelled:
        print(f"::error::write LakeSpace or lakespace, not Lakespace: {item}")
    if failures:
        for item in failures:
            print(f"::error::old names went up: {item}")
        if args.base:
            print("lines this change adds with names a finished phase renamed:")
            for line in added_lines(args.base, allow):
                print(f"  {line}")
        print(
            "Use the new names (AGENTS.md, 'Naming: LakeSpace'). A name that must stay"
            " goes in .github/rebrand-guard/allowlist.toml with a reason and a phase, or"
            " a single line carries the comment 'rebrand-<phase>: keep'."
        )
    if failures or misspelled:
        return 1
    lower = [k for k in sorted(current) if current[k] < limit.get(k, 0)]
    if lower:
        print(
            "counts went down in "
            + ", ".join(lower)
            + ": run .github/scripts/rebrand_guard.py --update to lock the gain in"
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
