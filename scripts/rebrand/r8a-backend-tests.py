#!/usr/bin/env python3
"""Rebrand R8a: the names the backend's tests own (test files, test functions,
fixtures, helpers and test data) lose nova and neva. Idempotent; run from the
repository root.

A test-owned name is an identifier under ``backend/tests/`` that no file
outside the tests carries. Names the tests share with the application, the
engine, Docker or the frontend move with their owner in R8b to R8f, so a test
keeps calling what the code defines. Left as they are:

- ticket IDs (``nova101``, ``NOVA137``): history;
- StarRocks names (``NOVA_SYSTEM``, ``NOVA_DEMO``, ``nova_admin`` and the demo
  databases ``NOVA_RETAIL_FIELD``, ``NOVA_ANALYTICS``, ``NOVA_SALES``): removed in
  W5 B2;
- the metadata store's tables and functions (``nova_users`` and the rest): R8f;
- service principals (``nova_stream_writer``, ``nova_task_worker``): the
  application's ``nova_*`` naming convention and signed test vectors, R8b;
- English words that contain the letters (``renovation``, ``unevaluated``);
- lines marked ``rebrand-<phase>: keep``.

Test files named after an old name are moved (``git mv``), and every file in
the repository that names their module or path follows. ``nova`` becomes
``lakespace`` and ``neva`` becomes ``astro``, keeping the case:
``Nova`` → ``LakeSpace``, ``NOVA`` → ``LAKESPACE``.
"""

import re
import subprocess
from pathlib import Path

TESTS = "backend/tests/"
OWNERS = ("backend/app", "backend/metadata_migrations", "backend/metadata_import",
          "backend/scripts", "docker", "engine", "frontend", "deploy", "scripts")
IDENT = re.compile(r"[A-Za-z0-9_$]*(?:[Nn]ova|NOVA|[Nn]eva|NEVA)[A-Za-z0-9_$]*")
OLD = re.compile(r"nova|Nova|NOVA|neva|Neva|NEVA")
NEW = {"nova": "lakespace", "Nova": "LakeSpace", "NOVA": "LAKESPACE",
       "neva": "astro", "Neva": "Astro", "NEVA": "ASTRO"}
KEEP_LINE = re.compile(r"rebrand-[a-z0-9]+: keep")
SKIP = re.compile(
    r"(?i)nova\d"                                   # ticket IDs
    r"|NOVA_SYSTEM|NOVA_DEMO|nova_admin"  # StarRocks, W5 B2
    r"|nova_(?:retail_field|analytics|sales|business_360)"  # StarRocks demo data, W5 B2
    r"|nova_(?:stream_writer|task_\w+|task|worker_\w+)$"  # service principals: the
    # application's naming convention (``nova_*``) and the signed vectors, R8b
    r"|^(?:audit_)?nova_(?:users?|user_roles?|roles?|role_grants|data_polic\w*"
    r"|impersonation\w*|object_\w+|policy_\w+|scope_privileges\w*|meta\w*"
    r"|privilege|user_\w+)$"                        # metadata store objects, R8f
    r"|renovat|unevaluat|innovat|geneva|supernova"  # words and the Supernova benchmark
)


def tracked(*paths: str) -> list[str]:
    return subprocess.run(["git", "ls-files", "--", *paths],
                          capture_output=True, text=True, check=True).stdout.split()


def owned_elsewhere() -> set[str]:
    out = subprocess.run(["git", "grep", "-ohIE", "[A-Za-z0-9_$]*(nova|Nova|NOVA|neva|Neva|NEVA)"
                          "[A-Za-z0-9_$]*", "--", *OWNERS],
                         capture_output=True, text=True, check=True).stdout
    return set(out.split())


def prefixes(shared: set[str]) -> tuple[str, ...]:
    """Names the code builds from a prefix (``f"nova_q{i}"``, ``"__nova_" +
    kind``): a test name that starts with one is the code's, not the test's."""
    return tuple(t for t in shared if len(t) >= 6)


def renamed(token: str) -> str:
    return OLD.sub(lambda m: NEW[m.group(0)], token)


def main() -> None:
    # A test module's name is the test's own, wherever docs or CI cite it.
    shared = owned_elsewhere() - {Path(name).stem for name in tracked(TESTS)}
    built = prefixes(shared)

    def keep(token: str) -> bool:
        return token in shared or token.startswith(built) or bool(SKIP.search(token))

    def rename_line(line: str) -> str:
        if KEEP_LINE.search(line):
            return line
        return IDENT.sub(lambda m: m.group(0) if keep(m.group(0)) else renamed(m.group(0)), line)

    # Move the test files first; every file then follows their new names.
    moves = {}
    for name in tracked(TESTS):
        path = Path(name)
        stem = rename_line(path.stem)
        if stem != path.stem:
            target = path.with_name(stem + path.suffix)
            subprocess.run(["git", "mv", name, str(target)], check=True)
            moves[path.stem] = stem
    changed = 0
    for name in tracked(TESTS):
        path = Path(name)
        try:
            text = path.read_text(encoding="utf-8")
        except (UnicodeDecodeError, FileNotFoundError):
            continue
        result = "".join(rename_line(line) for line in text.splitlines(keepends=True))
        if result != text:
            path.write_text(result, encoding="utf-8")
            changed += 1
    # CI, docs and tooling that name a moved test module or path.
    if moves:
        module = re.compile(r"\b(" + "|".join(map(re.escape, moves)) + r")\b")
        for name in tracked("."):
            if name.startswith((TESTS, "docs/reports/", "docs/benchmarks/", "docs/design/",
                                "docs/research/", "docs/proposals/", "scripts/rebrand/")):
                continue
            path = Path(name)
            try:
                text = path.read_text(encoding="utf-8")
            except (UnicodeDecodeError, FileNotFoundError, IsADirectoryError):
                continue
            result = module.sub(lambda m: moves[m.group(1)], text)
            if result != text:
                path.write_text(result, encoding="utf-8")
                changed += 1
    print(f"r8a: {len(moves)} files moved, {changed} files changed")


if __name__ == "__main__":
    main()
