"""The SQL examples of the ``/docs`` pages, as a reader would run them.

Every ``sql`` fence of a listed page is one worksheet script, run in page
order on one session context: the pages of a section build on each other
(the task guides start from "Prepare the task examples"). A fence whose info
string says ``no-run`` is not run: a syntax outline, an administrator's
statement the example user does not run, or a statement that needs a service
the test gateway does not have (model training). ``fails=CODE`` expects the
engine's error code instead of success, and ``waits`` runs the fence again for
up to a minute until it succeeds (a dynamic table's first refresh, a time
travel point the table has reached).

The page list is the set of guides whose examples must run on the engine
built from this commit (project rule: a docs example ships only after a live
run proves it).
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

CONTENT = (
    Path(__file__).resolve().parents[3] / "frontend/src/features/docs/content"
)

#: Section → (schema the examples select, as ``schema`` in ``lake`` or
#: ``database.schema``; pages in reading order). A page that builds on
#: another's tables comes after it.
SECTIONS: dict[str, tuple[str, tuple[str, ...]]] = {
    "sql": (
        "sql_demo",
        (
            "sql/02-databases-and-tables.md",
            "sql/03-querying-data.md",
            "sql/04-changing-data.md",
            "sql/05-views-and-materialized-views.md",
            "sql/08-lakespace-sql-reference.md",
            "sql/01-sql-workspace.md",
            "sql/09-mysql-clients.md",
            "sql/10-user-defined-functions.md",
            "administration/04-backup-and-restore.md",
            "notebooks/03-lakespace.md",
            "ai-ml/10-machine-learning-sql.md",
        ),
    ),
    "iceberg": ("iceberg_demo.sales", ("data/05-iceberg-catalogs.md",)),
    "tasks": (
        "task_demo",
        (
            "tasks/00-example-tables.md",
            "tasks/02-create-a-task.md",
            "tasks/03-schedules.md",
            "tasks/04-multi-statement-and-python-tasks.md",
            "tasks/05-task-graphs.md",
            "tasks/06-manage-and-monitor-tasks.md",
            "tasks/07-streams.md",
            "tasks/08-stream-triggered-tasks.md",
            "tasks/09-reference.md",
        ),
    ),
    "stages": (
        "stage_demo",
        (
            "data/02-stages.md",
            "sql/06-query-files-in-stages.md",
            "sql/07-load-data-from-files.md",
            "sql/11-unload-data-to-stages.md",
            "sql/12-pipes.md",
        ),
    ),
}

_FENCE = re.compile(
    r"^(?P<indent>[ \t]*)```sql(?P<info>[^\n]*)\n(?P<body>.*?)^(?P=indent)```", re.S | re.M
)


@dataclass(frozen=True)
class Example:
    page: str
    index: int
    sql: str
    run: bool
    fails: str | None
    waits: bool = False

    @property
    def label(self) -> str:
        return f"{self.page} #{self.index + 1}"


def examples(page: str) -> list[Example]:
    text = (CONTENT / page).read_text()
    found = []
    for index, match in enumerate(_FENCE.finditer(text)):
        indent = match["indent"]
        lines = [
            line[len(indent):] if line.startswith(indent) else line
            for line in match["body"].splitlines()
        ]
        info = match["info"].split()
        fails = next((word.split("=", 1)[1] for word in info if word.startswith("fails=")), None)
        found.append(
            Example(
                page, index, "\n".join(lines).strip(), "no-run" not in info, fails,
                "waits" in info,
            )
        )
    return found


def section_examples(section: str) -> list[Example]:
    return [example for page in SECTIONS[section][1] for example in examples(page)]


#: Statements after which a reader waits for the work they queued.
_QUEUES_WORK = re.compile(r"\b(EXECUTE\s+TASK|ALTER\s+PIPE\s+\S+\s+REFRESH)\b", re.I)


def queues_work(sql: str) -> bool:
    return bool(_QUEUES_WORK.search(sql))


_STATEMENT = re.compile(
    r"\bUSE\s+(?P<use>SCHEMA|DATABASE)\s+(?P<used>[\w.]+)"
    r"|\bCREATE\s+(?:OR\s+REPLACE\s+)?"
    r"(?P<kind>DATABASE|SCHEMA|TABLE|STREAM|STAGE|TASK|PIPE|VIEW|DYNAMIC\s+TABLE|FUNCTION)\s+"
    r"(?:IF\s+NOT\s+EXISTS\s+)?(?P<name>[\w.]+)"
    r"|\bALTER\s+(?P<renamed>TABLE|VIEW)\s+[\w.]+\s+RENAME\s+TO\s+(?P<target>[\w.]+)",
    re.I,
)


def section_scope(section: str) -> tuple[str, str]:
    """``(database, schema)`` a section's examples select: its schema is
    ``schema`` in ``lake`` or ``database.schema``."""
    qualified = SECTIONS[section][0].lower()
    database, _, schema = qualified.rpartition(".")
    return database or "lake", schema


def created_objects(sql: str, database: str, schema: str) -> list[tuple[str, str]]:
    """``(kind, name)`` of each database, schema, table, view, dynamic table,
    stream, stage, task, pipe and function a script creates, or renames a
    table or view to, read in order from the current ``database.schema``
    (``USE`` in the script moves it). Names are fully qualified and lower
    case; ``kind`` is lowercase with ``_`` for a space (``dynamic_table``)."""
    found = []
    current = [database.lower(), schema.lower()]
    for match in _STATEMENT.finditer(sql):
        if match["use"]:
            parts = match["used"].lower().split(".")
            if match["use"].upper() == "DATABASE":
                current = [parts[-1], "public"]
            else:
                current = [*current[: 2 - len(parts)], *parts][-2:]
            continue
        kind = "_".join((match["kind"] or match["renamed"]).lower().split())
        parts = (match["name"] or match["target"]).lower().split(".")
        if kind == "database":
            found.append((kind, parts[-1]))
        elif kind == "schema":
            found.append((kind, ".".join([current[0], *parts][-2:])))
        else:
            found.append((kind, ".".join([*current, *parts][-3:])))
    return found
