#!/usr/bin/env python3
"""Rebrand R3a: the SQL frontend's own names. Idempotent; run from the repository root.

* Types and functions of the SQL frontend and its engine client become
  LakeSpace names everywhere they are used (``NovaSession`` becomes
  ``LakeSpaceSession``, ``open_nova_session`` becomes ``open_lakespace_session``
  and so on).
* The engine client module ``app.sql_frontend.engine.nova`` becomes
  ``app.sql_frontend.engine.lakespace``; its unit test and benchmark helper move
  with it.
* The product word in the prose and messages of ``backend/app/sql_frontend``
  becomes LakeSpace (the R3f rule), and the test lines that kept the old
  message (``rebrand-r3f: keep (R3a message)``) follow it.

Left alone:

* The vendored StarRocks grammar (``backend/app/sql_dialect``), its generated
  ``Nova*Context`` classes and the ``NOVA-BEGIN``/``NOVA-END`` drift markers:
  the grammar is removed with the W5 parser replacement.
* Files the StarRocks and Ranger removal deletes (``SKIP``), and applied
  metadata migrations.
* Stored and engine-visible values: internal table prefixes such as
  ``__nova_stream_``, the ``nova_ap_`` Autopilot names, the Flight keys and the
  StarRocks names (``NOVA_SYSTEM``, ``nova_admin``).
"""

import importlib.util
import re
import subprocess
from pathlib import Path

SKIP = re.compile(
    r"backend/app/sql_dialect/"
    r"|backend/metadata_migrations/"
    r"|backend/app/sql_frontend/(?:engine|binding|capabilities)/starrocks\.py$"
    r"|backend/app/integrations/ranger/"
    r"|docker/ranger/"
    r"|backend/docker-compose\.test-ranger\.yml$"
    r"|(?:^|/)coverage\.xml$"
    r"|^docs/(?:reports|evidence)/"
    r"|^scripts/rebrand/"
    r"|^\.github/rebrand-guard/"
)
SUFFIXES = {".py", ".md", ".toml", ".yml", ".yaml", ".sh", ".txt", ".json", ".ebnf"}
MOVES = {
    "backend/app/sql_frontend/engine/nova.py": "backend/app/sql_frontend/engine/lakespace.py",
    "backend/tests/unit/test_nova_session.py": "backend/tests/unit/test_lakespace_session.py",
    "backend/tests/benchmark/nova_session.py": "backend/tests/benchmark/lakespace_session.py",
}
NAMES = {
    "NovaActionPlan": "LakeSpaceActionPlan",
    "NovaCatalogProvider": "LakeSpaceCatalogProvider",
    "NovaCursor": "LakeSpaceCursor",
    "NovaEngine": "LakeSpaceEngine",
    "NovaLifecycleAdmin": "LakeSpaceLifecycleAdmin",
    "NovaSession": "LakeSpaceSession",
    "open_nova_session": "open_lakespace_session",
    "drop_nova_task": "drop_lakespace_task",
}
#: Types match as whole words; the two functions also inside longer names
#: such as their tests (``test_open_nova_session_...``).
IDENT = re.compile(r"\b(Nova[A-Za-z]+)\b|(open_nova_session|drop_nova_task)")
MODULES = [
    (re.compile(r"\bapp\.sql_frontend\.engine\.nova\b"), "app.sql_frontend.engine.lakespace"),
    (re.compile(r"\bapp/sql_frontend/engine/nova\.py\b"), "app/sql_frontend/engine/lakespace.py"),
    (re.compile(r"(\bfrom \.+)nova( import\b)"), r"\1lakespace\2"),
    (re.compile(r"\bengine/nova\.py\b"), "engine/lakespace.py"),
    (re.compile(r"\btests\.benchmark\.nova_session\b"), "tests.benchmark.lakespace_session"),
    (re.compile(r"\btest_nova_session\.py\b"), "test_lakespace_session.py"),
    (re.compile(r"\bbenchmark/nova_session\.py\b"), "benchmark/lakespace_session.py"),
    (re.compile(r"(\bfrom tests\.benchmark import )nova_session\b"), r"\1lakespace_session"),
    (re.compile(r"(_an?_)nova_session_"), r"\1lakespace_session_"),
]
#: A file that imports the module by its short name (``from
#: app.sql_frontend.engine import nova``) also renames its uses of that name.
IMPORTS_MODULE = re.compile(r"from app\.sql_frontend\.engine import [^\n]*\bnova\b")
MODULE_USE = re.compile(r"(?<![\w\"'=.-])nova(?=\.[A-Za-z_]|,|\s+as\b|\s*$)|\bnova_module\b")
#: Messages the user docs quote; they follow the renamed messages.
DOCS = "frontend/src/features/docs/content/"
DOC_MESSAGES = re.compile(
    r"\bNova(?= Kafka connection| Streams and cannot| sign-in; run it| loads routine loads)"
    r"|(?<=was not created through )Nova\b"
)
R3A_MESSAGE = re.compile(r"\s*# rebrand-r3f: keep \(R3a message\)")

_spec = importlib.util.spec_from_file_location(
    "r3f_product_word", Path(__file__).with_name("r3f-product-word.py")
)
_r3f = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_r3f)


def tracked() -> list[str]:
    out = subprocess.run(["git", "ls-files", "-z"], check=True, capture_output=True).stdout
    return [p for p in out.decode().split("\0") if p]


def move() -> None:
    for old, new in MOVES.items():
        if Path(old).exists() and not Path(new).exists():
            subprocess.run(["git", "mv", old, new], check=True)


def rename_line(path: str, line: str, imports_module: bool = False) -> str:
    if imports_module:
        line = MODULE_USE.sub(lambda m: m.group().replace("nova", "lakespace"), line)
    line = IDENT.sub(lambda m: NAMES.get(m.group(), m.group()), line)
    for pattern, replacement in MODULES:
        line = pattern.sub(replacement, line)
    if R3A_MESSAGE.search(line):
        line = _r3f.PRODUCT.sub(_r3f._product, R3A_MESSAGE.sub("", line))
    elif path.startswith(DOCS):
        line = DOC_MESSAGES.sub("LakeSpace", line)
    elif path.startswith("backend/app/sql_frontend/"):
        line = _r3f._rename_line(line)
    return line


def rename(path: str) -> bool:
    file = Path(path)
    if file.suffix not in SUFFIXES or file.is_symlink() or not file.exists():
        return False
    try:
        with open(file, newline="") as handle:
            source = handle.read()
    except UnicodeDecodeError:
        return False
    imports_module = bool(IMPORTS_MODULE.search(source))
    result = "".join(
        rename_line(path, line, imports_module) for line in source.splitlines(keepends=True)
    )
    if result == source:
        return False
    with open(file, "w", newline="") as handle:
        handle.write(result)
    return True


if __name__ == "__main__":
    move()
    changed = [path for path in tracked() if not SKIP.search(path) and rename(path)]
    print("\n".join(changed))
