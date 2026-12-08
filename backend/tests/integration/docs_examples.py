"""The SQL examples of the ``/docs`` pages, as a reader would run them.

Every ``sql`` fence of a listed page is one worksheet script, run in page
order on one session context: the pages of a section build on each other
(the task guides start from "Prepare the task examples"). A fence whose info
string says ``no-run`` is not run: a syntax outline, or an administrator's
statement the example user does not run. ``fails=CODE`` expects the engine's
error code instead of success.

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

#: Section → (schema the examples select, pages in reading order).
SECTIONS: dict[str, tuple[str, tuple[str, ...]]] = {
    "sql": (
        "sql_demo",
        (
            "sql/02-databases-and-tables.md",
            "sql/03-querying-data.md",
            "sql/04-changing-data.md",
            "sql/05-views-and-materialized-views.md",
            "sql/08-lakespace-sql-reference.md",
        ),
    ),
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


_CREATES = re.compile(
    r"\bCREATE\s+(?:OR\s+REPLACE\s+)?(TABLE|STREAM|STAGE|TASK|PIPE|VIEW|DYNAMIC\s+TABLE)\s+"
    r"(?:IF\s+NOT\s+EXISTS\s+)?([\w.]+)",
    re.I,
)
_RENAMES = re.compile(r"\bALTER\s+(TABLE|VIEW)\s+[\w.]+\s+RENAME\s+TO\s+([\w.]+)", re.I)


def created_objects(sql: str, schema: str) -> list[tuple[str, str]]:
    """``(kind, lake.<schema>.<name>)`` of each table, view, dynamic table,
    stream, stage, task and pipe a script creates or renames a table to.
    ``kind`` is lowercase with ``_`` for a space (``dynamic_table``)."""
    found = []
    for kind, name in _CREATES.findall(sql) + _RENAMES.findall(sql):
        kind = "_".join(kind.split())
        parts = name.lower().split(".")
        found.append((kind.lower(), ".".join((["lake", schema, *parts])[-3:])))
    return found
