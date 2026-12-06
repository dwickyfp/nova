#!/usr/bin/env python3
"""Print the remaining occurrence counts by review owner. Run from the repository root."""
import re
import sys
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / ".github/scripts"))
import rebrand_guard as guard

MATCH = re.compile("nova|neva", re.I)
PHYSICAL = re.compile(
    r"(?i)^(?:init[-_]nova(?:[-_]system)?|nova_(?:meta(?:_.*)?|control|engine(?:_app|_owner)?|"
    r"planner|executor|writer|maintenance|policy_admin|task_worker|task_service_.*|stream_writer|"
    r"users|user_roles|object_ownership)|nova-(?:lake|stages|backup|warehouse))$"
)
GRAMMAR = re.compile(r"Nova\w*Context|nova[A-Z]\w*|NOVA-(?:BEGIN|END)|Nova(?:Engine|Session|ActionPlan|Proxy)")
AREAS = ("backend", "docs", "frontend", "engine", "docker", "other")


def owner(path, line, match):
    """Route explicit contracts before using the owner of the containing file."""
    start, end = match.span()
    left = re.search(r"[\w-]*$", line[:start]).group()
    right = re.match(r"[\w-]*", line[end:]).group()
    token = left + match.group() + right
    if token in {"novalidate", "noValue"}:
        return "R8"
    if "rebrand-r3c: keep" in line or token.lower() == "novaduck":
        return "R3e"
    if "rebrand-r5c: keep" in line and line[end:].startswith(":"):
        return "R5d"
    if line[:start].endswith(("/workspaces/", "dwickyfp/")):
        return "R9"
    if token == "nova" and re.match(
        r"\.(?:principal|active_role|security_context_version|service_identity|must_change_password|"
        r"workspace_roles|session_id|stage_|catalog_sync_|request_id|news_enabled)", line[end:]
    ):
        return "R7"
    if PHYSICAL.fullmatch(token):
        return "R7"
    if path.startswith("frontend/"):
        return "R6"
    if (path.startswith("backend/app/proxy/") and
            re.match(r" (?:MySQL|Flight|gateway)", line[end:], re.I)):
        return "R1a"
    if (GRAMMAR.fullmatch(token) or path.endswith(".g4") or
            any(part in path for part in ("/sql_frontend/", "/sql_dialect/grammar/"))):
        return "R3a"
    if match.group().lower() == "neva" or "/assistant/" in path or "test_neva" in path:
        return "R4"
    if re.match(r"nova-(?:code|sqlstate|statement-index|query-id|commit-outcome|hint)\b", token):
        return "R1a"
    if path.startswith(("docker/", "deploy/", ".github/")) or "/compose" in path:
        return "R5e"
    if path.startswith("engine/"):
        return "R2a"
    if path.startswith("backend/"):
        return "R3f"
    return "R6g"


def main():
    allow = guard.load_allowlist(guard.ALLOWLIST.read_text(), guard.load_phases(guard.PHASES.read_text()))
    counts = Counter()
    for path in guard.tracked_files():
        if any(pattern.match(path) for pattern in allow.paths):
            continue
        for line in (guard.read_text(path) or "").splitlines():
            rest = guard.strip_tokens(line, allow)
            if rest is None:
                continue
            for match in MATCH.finditer(rest):
                counts[owner(path, rest, match), guard.area_of(path), match.group().lower()] += 1
    print("| Review phase | " + " | ".join(AREAS) + " | Total | Persona |")
    print("| --- |" + " ---: |" * (len(AREAS) + 2))
    for phase in sorted({key[0] for key in counts}):
        values = [counts[phase, area, "nova"] for area in AREAS]
        persona = sum(counts[phase, area, "neva"] for area in AREAS)
        print("|", phase, "|", " | ".join(map(str, [*values, sum(values), persona])), "|")


if __name__ == "__main__":
    main()
