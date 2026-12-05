"""Move the app's pipes to gateway pipes at the W5 cutover (W5 R8, Migrated pipes).

The cutover operator runs each step as the administrator ``--actor`` with
``ACCOUNTADMIN`` active; no step signs in as a pipe's owner (imported users
have no password, D3.6)::

    python -m app.modules.pipes.migration export --actor NAME --out FILE
    python -m app.modules.pipes.migration plan   --export FILE --stages FILE
    python -m app.modules.pipes.migration files  --export FILE --stages FILE --actor NAME
                                                 --targets FILE --out FILE [--decisions FILE]
    python -m app.modules.pipes.migration apply  --export FILE --stages FILE --actor NAME
                                                 [--decisions FILE]
    python -m app.modules.pipes.migration resume --export FILE --stages FILE --actor NAME
                                                 --verified FILE [--decisions FILE]

``export`` reads every app pipe and its ``FINISHED`` files from the metadata
store into the pipes file. The other steps read only that file, the stages
file and the gateway, so they run again with the same result.

``plan`` translates each pipe whose ``INSERT INTO t [(columns)] SELECT *``
reads one stage path into ``CREATE PIPE ... AS COPY INTO t FROM @stage
PATTERN = '...' FORMAT = (...) ON_ERROR = SKIP_FILE``: a file that fails is
skipped, as the app's pipe skipped it, and the definition is written as the
gateway shows it again. A transformation in the ``SELECT``, a glob ``PATTERN``
cannot express or a format the gateway does not load is only reported. The
stages file maps each app stage (``database.schema.stage``) to the gateway
stage on the same location (W5 step 4a)::

    {"sales.raw.landing": {"stage": "sales.public.landing",
                           "format": "(TYPE = CSV HEADER = TRUE)"}}

``format`` replaces the translated format; a CSV stage whose layout the app
detected at each run needs it. A pipe on an app stage without an entry waits
for its external stage.

``files`` checks each pipe's ``FINISHED`` files against the gateway stage
(``LIST``): same path, size and ETag (the app's ``file_version``). Each match
becomes a loaded file of the pipe's target in the ``lakespace-migrate``
targets file (``--targets``, written to ``--out``), so the import commit
records it and the gateway pipe never loads it again. A file that changed or
disappeared gets no key and needs a decision (``--decisions``)::

    {"sales.orders_pipe": {"skip": ["2026/12/01.csv"], "force": ["2026/12/02.csv"]}}

``skip`` records the file's current version as loaded, so it is never
loaded; ``force`` leaves it to load once. Run it after the external stages
exist and before ``lakespace-migrate load``.

``apply`` creates each translated pipe suspended (``AUTO_INGEST = FALSE``),
gives it to its owner (``GRANT OWNERSHIP ON PIPE ... TO ROLE <owner role>``,
``ALTER PIPE ... SET RUN_AS_USER = <creator>``) and verifies it (``SHOW
PIPES``: definition, owner role, run-as user). A pipe that already exists with
the same definition is not created again; one with another definition is
reported. The app's pipe is suspended only after its gateway pipe is
verified.

``resume`` resumes a verified gateway pipe only when every ``FINISHED`` file
has a key or a decision and its target table is ``verified`` in the
``lakespace-migrate verify`` report (``--verified``), which fails
``loaded_files_missing`` when a key is not in the verified snapshot.

Each command prints a JSON report and exits 0 when its result passes, 2 when
a pipe is held or reported, and 1 on a refusal. Reports name pipes, tables,
stages and files, never a credential.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import sys
import uuid
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from app.modules.access_control.security_context import SecurityContext
from app.modules.pipes.gateway import GatewayPipeError
from app.sql_frontend.engine.assertion import fold_role

#: What a pipes file says it is; another format is refused.
EXPORT_FORMAT = "lakespace-app-pipes/1"
#: What a report says it is.
REPORT_FORMAT = "lakespace-pipe-migration/1"
#: The schema migrated tables and pipes are in (W5 step 6).
TARGET_SCHEMA = "public"
#: The formats a gateway ``COPY INTO`` loads, by the app's format name.
FORMATS = {"csv": "CSV", "parquet": "PARQUET", "json": "JSON"}
#: The app's CSV ``FILES()`` options and their ``FORMAT`` properties.
_CSV_OPTIONS = {"csv.column_separator": "DELIMITER", "csv.enclose": "QUOTE"}
_SIMPLE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
#: Characters a gateway (Rust) regular expression escapes.
_REGEX_META = set("\\.+*?()|[]{}^$#&-~")


class MigrationRefused(ValueError):
    """An input this tool does not read: the whole run stops."""


@dataclass
class Finding:
    code: str
    detail: str

    def as_dict(self) -> dict[str, str]:
        return {"code": self.code, "detail": self.detail}


@dataclass
class Translation:
    """A pipe as the gateway's: its names and statements, or why not."""

    pipe: str
    target: str
    stage: str | None = None
    pipe_name: str | None = None
    create_sql: str | None = None
    body: str | None = None
    owner_role: str | None = None
    run_as_user: str | None = None
    findings: list[Finding] = field(default_factory=list)

    @property
    def ready(self) -> bool:
        return self.statements() is not None

    def statements(self) -> tuple[str, str, str] | None:
        """The gateway pipe's name, its ``CREATE PIPE`` and its stage, when
        nothing holds it."""
        if self.findings or not (self.pipe_name and self.create_sql and self.stage):
            return None
        return self.pipe_name, self.create_sql, self.stage


@dataclass
class FileCheck:
    """A pipe's ``FINISHED`` files against its gateway stage."""

    keyed: list[dict[str, Any]] = field(default_factory=list)
    skipped: list[str] = field(default_factory=list)
    forced: list[str] = field(default_factory=list)
    needs_decision: list[dict[str, str]] = field(default_factory=list)

    @property
    def decided(self) -> bool:
        return not self.needs_decision


# ── inputs ───────────────────────────────────────────────────────────


def _read_json(path: Path, what: str) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        # Only the position: the file may hold names that are not ours to print.
        where = f" at line {error.lineno}" if isinstance(error, json.JSONDecodeError) else ""
        raise MigrationRefused(f"{what} {path} cannot be read{where}") from None


def read_export(path: Path) -> list[dict[str, Any]]:
    data = _read_json(path, "pipes file")
    if not isinstance(data, dict) or data.get("format") != EXPORT_FORMAT:
        raise MigrationRefused(f"pipes file {path} is not {EXPORT_FORMAT}")
    pipes = data.get("pipes")
    if not isinstance(pipes, list):
        raise MigrationRefused(f"pipes file {path} lists no pipes")
    return pipes


def read_stages(path: Path) -> dict[str, dict[str, str]]:
    data = _read_json(path, "stages file")
    if not isinstance(data, dict):
        raise MigrationRefused(f"stages file {path} is not an object")
    stages: dict[str, dict[str, str]] = {}
    for app_stage, entry in data.items():
        if isinstance(entry, str):
            entry = {"stage": entry}
        if not isinstance(entry, dict) or not isinstance(entry.get("stage"), str) or (
            set(entry) - {"stage", "format"}
        ):
            raise MigrationRefused(f"stages file: {app_stage} needs {{\"stage\": ...}}")
        if len(entry["stage"].split(".")) != 3:
            raise MigrationRefused(
                f"stages file: {app_stage} maps to {entry['stage']}, not database.schema.stage"
            )
        stages[app_stage.lstrip("@")] = entry
    return stages


def read_decisions(path: Path | None) -> dict[str, dict[str, set[str]]]:
    if path is None:
        return {}
    data = _read_json(path, "decisions file")
    if not isinstance(data, dict):
        raise MigrationRefused(f"decisions file {path} is not an object")
    decisions: dict[str, dict[str, set[str]]] = {}
    for pipe, entry in data.items():
        if not isinstance(entry, dict) or set(entry) - {"skip", "force"}:
            raise MigrationRefused(f"decisions file: {pipe} takes only skip and force lists")
        skip, force = set(entry.get("skip", [])), set(entry.get("force", []))
        if skip & force:
            raise MigrationRefused(f"decisions file: {pipe} both skips and forces a file")
        decisions[pipe] = {"skip": skip, "force": force}
    return decisions


# ── translation ──────────────────────────────────────────────────────


def _name(part: str) -> str:
    """A name part as the gateway reads it: bare when simple (folded like the
    migrated tables), quoted otherwise."""
    if _SIMPLE.fullmatch(part):
        return part
    return '"' + part.replace('"', '""') + '"'


def _string(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def _strip_quotes(part: str) -> str:
    part = part.strip()
    if len(part) >= 2 and part[0] == part[-1] and part[0] in "`\"":
        return part[1:-1]
    return part


def pattern_regex(segments: Iterable[str]) -> str | None:
    """The gateway ``PATTERN`` of the app's path globs, or ``None`` when a
    glob is more than ``*`` and ``?``. ``PATTERN`` matches the whole path
    below the stage."""
    parts = []
    for segment in segments:
        out = []
        for char in segment:
            if char == "*":
                out.append("[^/]*")
            elif char == "?":
                out.append("[^/]")
            elif char in "[]{}!":
                return None
            elif char in _REGEX_META:
                out.append("\\" + char)
            else:
                out.append(char)
        parts.append("".join(out))
    return "/".join(parts)


def _literal_folders(segments: list[str]) -> list[str]:
    """The folders before the first glob: listed directly with ``@stage/...``."""
    folders = []
    for segment in segments[:-1]:
        if any(c in segment for c in "*?[]{}"):
            break
        folders.append(segment)
    return folders


_INSERT = re.compile(
    r"^\s*INSERT\s+INTO\s+(?P<target>[^\s(]+)\s*(?:\((?P<columns>[^()]*)\))?\s*"
    r"SELECT\s+(?P<select>.+?)\s+FROM\s+(?P<source>.+?)\s*;?\s*$",
    re.IGNORECASE | re.DOTALL,
)
_ALIAS = r"(?:\s+(?:AS\s+)?[A-Za-z_`][A-Za-z0-9_`]*)?"


def _plain_source(source: str) -> bool:
    """Whether ``source`` is the one file source and nothing after it (an
    alias at most): no ``WHERE``, join or other clause."""
    if source.startswith("@"):
        return re.fullmatch(r"@\S+" + _ALIAS, source, re.IGNORECASE) is not None
    if not source.upper().startswith("FILES"):
        return False
    depth, quote = 0, ""
    for index, char in enumerate(source):
        if quote:
            if char == quote:
                quote = ""
        elif char in "'\"":
            quote = char
        elif char == "(":
            depth += 1
        elif char == ")":
            depth -= 1
            if depth == 0:
                rest = source[index + 1:]
                return re.fullmatch(_ALIAS + r"\s*", rest, re.IGNORECASE) is not None
    return False


def _format(source: dict[str, Any]) -> tuple[str | None, Finding | None]:
    kind = FORMATS.get(str(source.get("format", "")).lower())
    if kind is None:
        return None, Finding(
            "format", f"the gateway does not load {source.get('format')} files"
        )
    options = [tuple(o) for o in source.get("options") or []]
    if kind != "CSV":
        if options:
            return None, Finding("format_option", "the pipe sets format options")
        return f"(TYPE = {kind})", None
    if source.get("form") == "stage":
        return None, Finding(
            "csv_layout",
            "the app detected this CSV layout at each run; give the stage's format "
            "in the stages file",
        )
    props = []
    for key, value in options:
        key = key.strip().lower()
        if key in _CSV_OPTIONS:
            props.append(f"{_CSV_OPTIONS[key]} = {_string(value)}")
        elif key == "csv.skip_header" and value.strip() in {"0", "1"}:
            props.append(f"HEADER = {'TRUE' if value.strip() == '1' else 'FALSE'}")
        else:
            return None, Finding("format_option", f"the CSV option {key} has no equivalent")
    return "(" + " ".join(["TYPE = CSV", *props]) + ")", None


def translate(pipe: dict[str, Any], stages: dict[str, dict[str, str]]) -> Translation:
    """The gateway pipe for one app pipe, or the findings that hold it."""
    label = f"{pipe['database_name']}.{pipe['name']}"
    t = Translation(pipe=label, target=pipe["target_table"])
    source = pipe["source"]
    app_stage = str(source.get("stage_label", "")).lstrip("@")
    entry = stages.get(app_stage)
    if entry is None:
        t.findings.append(Finding(
            "waiting_for_external_stage",
            f"no gateway stage is named for app stage {app_stage}; create its external "
            "stage (W5 step 4a) and add it to the stages file",
        ))
        return t
    t.stage = entry["stage"]
    match = _INSERT.match(pipe["definition"])
    if match is None or match.group("select").strip() != "*" or not _plain_source(
        match.group("source").strip()
    ):
        t.findings.append(Finding(
            "transformation", "the pipe's SELECT is more than SELECT * FROM its files",
        ))
        return t
    regex = pattern_regex(source.get("segments") or [])
    if regex is None:
        t.findings.append(Finding("glob", "the pipe's path glob has no PATTERN equivalent"))
        return t
    file_format, problem = (entry["format"], None) if "format" in entry else _format(source)
    if problem is not None:
        t.findings.append(problem)
        return t
    database, table = str(pipe["target_table"]).split(".", 1)
    target = ".".join(_name(p) for p in (database, TARGET_SCHEMA, table))
    columns = match.group("columns")
    if columns is not None:
        target += " (" + ", ".join(
            _name(_strip_quotes(c)) for c in columns.split(",") if c.strip()
        ) + ")"
    folders = _literal_folders(list(source.get("segments") or []))
    stage_ref = "@" + ".".join(_name(p) for p in t.stage.split("."))
    if folders:
        stage_ref += "/" + "/".join(folders)
    t.body = (
        f"COPY INTO {target} FROM {stage_ref} PATTERN = {_string(regex)} "
        f"FORMAT = {file_format} ON_ERROR = SKIP_FILE"
    )
    t.pipe_name = ".".join(_name(p) for p in (pipe["database_name"], TARGET_SCHEMA, pipe["name"]))
    t.create_sql = f"CREATE PIPE {t.pipe_name} AUTO_INGEST = FALSE AS {t.body}"
    t.owner_role = fold_role(pipe["owner_role"])
    t.run_as_user = pipe["created_by"]
    if not _SIMPLE.fullmatch(t.owner_role):
        t.findings.append(Finding("owner_role", "the owner role is not a plain role name"))
    return t


def ownership_sql(t: Translation) -> list[str]:
    """Give the created pipe to its owner: the role first, then the user it
    runs as, which needs that role."""
    ready = t.statements()
    if ready is None or not t.owner_role or not t.run_as_user:
        raise MigrationRefused(f"{t.pipe} is not translated; it has no owner to give it to")
    user = '"' + t.run_as_user.replace('"', '""') + '"'
    return [
        f"GRANT OWNERSHIP ON PIPE {ready[0]} TO ROLE {t.owner_role}",
        f"ALTER PIPE {ready[0]} SET RUN_AS_USER = {user}",
    ]


# ── files ────────────────────────────────────────────────────────────


def _etag(value: Any) -> str:
    return str(value or "").strip().strip('"')


def check_files(
    pipe: dict[str, Any],
    listed: dict[str, tuple[int, str]],
    stage_id: str,
    decisions: dict[str, set[str]] | None,
) -> FileCheck:
    """``FINISHED`` files of ``pipe`` against the gateway stage's listing
    (path: size and ETag as listed). A file the stage holds unchanged is
    keyed; one that changed or is gone needs a decision unless one is given."""
    decisions = decisions or {"skip": set(), "force": set()}
    check = FileCheck()
    for f in pipe.get("finished_files", []):
        path, size, version = f["file_name"], int(f["file_size"]), _etag(f["file_version"])
        current = listed.get(path)
        key = None if current is None else {
            "stage": stage_id, "path": path, "size": current[0], "etag": current[1],
        }
        if key is not None and key["size"] == size and _etag(key["etag"]) == version:
            check.keyed.append(key)
        elif path in decisions["skip"]:
            check.skipped.append(path)
            if key is not None:
                check.keyed.append(key)
        elif path in decisions["force"]:
            check.forced.append(path)
        elif current is None:
            check.needs_decision.append({"file": path, "reason": "gone"})
        else:
            check.needs_decision.append({"file": path, "reason": "changed"})
    unknown = (decisions["skip"] | decisions["force"]) - {
        f["file_name"] for f in pipe.get("finished_files", [])
    }
    if unknown:
        raise MigrationRefused(
            f"decisions for {pipe['database_name']}.{pipe['name']} name files it never "
            f"loaded: {', '.join(sorted(unknown))}"
        )
    return check


def merge_targets(targets: dict[str, Any], keyed: dict[str, list[dict[str, Any]]]) -> None:
    """Set the loaded files of each target table (its export source,
    ``database.table``) in a ``lakespace-migrate`` targets file."""
    tables = targets.get("tables")
    if not isinstance(tables, list):
        raise MigrationRefused("the targets file lists no tables")
    by_source = {t.get("source"): t for t in tables if isinstance(t, dict)}
    missing = sorted(set(keyed) - set(by_source))
    if missing:
        raise MigrationRefused(
            "the targets file has no table for the pipe targets " + ", ".join(missing)
        )
    for source, files in keyed.items():
        unique = {(f["stage"], f["path"], f["size"], f["etag"]): f for f in files}
        by_source[source]["loaded_files"] = [unique[k] for k in sorted(unique)]


# ── the gateway ──────────────────────────────────────────────────────

#: One statement as the operator; its rows by column.
Run = Callable[[str], Awaitable[list[dict[str, Any]]]]


def _normalized(sql: str | None) -> str:
    return " ".join((sql or "").split()).rstrip(";").lower()


def _owned(shown: dict[str, Any], t: Translation) -> bool:
    return (str(shown.get("owner_role")) == t.owner_role
            and str(shown.get("run_as_user")) == t.run_as_user)


async def _shown(run: Run, pipe_name: str) -> dict[str, Any] | None:
    database, schema, name = (_strip_quotes(p) for p in pipe_name.split("."))
    rows = await run(
        f"SHOW PIPES LIKE {_string(name)} IN SCHEMA {_name(database)}.{_name(schema)}"
    )
    found = [r for r in rows if str(r.get("name", "")).lower() == name.lower()]
    return found[0] if found else None


async def stage_files(run: Run, stage: str, folders: list[str]) -> tuple[str, dict]:
    """The stage's object ID and its files below ``folders`` (path: size, ETag)."""
    name = ".".join(_name(p) for p in stage.split("."))
    described = await run(f"DESCRIBE STAGE {name}")
    values = {str(r.get("property")): r.get("value") for r in described}
    stage_id = values.get("object_id")
    if not stage_id:
        raise MigrationRefused(f"the gateway does not show the object ID of stage {stage}")
    path = "/".join(folders)
    listed = await run(f"LIST @{name}" + (f"/{path}" if path else ""))
    return str(stage_id), {
        str(r["name"]): (int(r["size"]), str(r.get("etag") or "")) for r in listed
    }


def _folders(pipe: dict[str, Any]) -> list[str]:
    return _literal_folders(list(pipe["source"].get("segments") or []))


async def _each(
    pipes: list[dict[str, Any]], stages: dict[str, dict[str, str]],
    step: Callable[[dict[str, Any], Translation, dict[str, Any]], Awaitable[None]],
) -> list[dict[str, Any]]:
    """Run ``step`` for each pipe. The gateway refusing one pipe's statement
    (already redacted) fails that pipe only; running the command again goes
    on from what the gateway shows."""
    rows = []
    for pipe in pipes:
        t = translate(pipe, stages)
        row: dict[str, Any] = {"pipe": t.pipe, "target": t.target}
        try:
            await step(pipe, t, row)
        except GatewayPipeError as error:
            row.update(status="failed", error=error.message)
        rows.append(row)
    return rows


def _held(t: Translation, row: dict[str, Any]) -> bool:
    """Whether the pipe is not translated: waiting or untranslatable."""
    if t.ready:
        return False
    waiting = any(f.code == "waiting_for_external_stage" for f in t.findings)
    row.update(status="waiting" if waiting else "untranslatable",
               findings=[f.as_dict() for f in t.findings])
    return True


async def files_step(
    pipes: list[dict[str, Any]], stages: dict[str, dict[str, str]],
    decisions: dict[str, dict[str, set[str]]], run: Run,
) -> tuple[list[dict[str, Any]], dict[str, list[dict[str, Any]]]]:
    keyed: dict[str, list[dict[str, Any]]] = {}

    async def step(pipe: dict[str, Any], t: Translation, row: dict[str, Any]) -> None:
        # Keys depend on the stage only: an untranslatable pipe's loaded
        # files are recorded too, so whatever later loads them skips them.
        if t.stage is None:
            row.update(status="waiting", findings=[f.as_dict() for f in t.findings])
            return
        stage_id, listed = await stage_files(run, t.stage, _folders(pipe))
        check = check_files(pipe, listed, stage_id, decisions.get(t.pipe))
        keyed.setdefault(t.target, []).extend(check.keyed)
        row.update(
            status="decided" if check.decided else "needs_decision",
            keyed=len(check.keyed), skipped=check.skipped, forced=check.forced,
            needs_decision=check.needs_decision,
        )

    return await _each(pipes, stages, step), keyed


async def apply_step(
    pipes: list[dict[str, Any]], stages: dict[str, dict[str, str]], run: Run,
    suspend_app_pipe: Callable[[dict[str, Any]], Awaitable[None]],
) -> list[dict[str, Any]]:
    async def step(pipe: dict[str, Any], t: Translation, row: dict[str, Any]) -> None:
        ready = t.statements()
        if ready is None:
            _held(t, row)
            return
        pipe_name, create_sql, _stage = ready
        row["gateway_pipe"] = pipe_name
        shown = await _shown(run, pipe_name)
        if shown is not None and _normalized(shown.get("definition")) != _normalized(t.body):
            row.update(status="exists_differs", findings=[Finding(
                "exists_differs", "a gateway pipe of this name has another definition",
            ).as_dict()])
            return
        if shown is None:
            await run(create_sql)
        else:
            row["already_created"] = True
        if shown is None or not _owned(shown, t):
            for sql in ownership_sql(t):
                await run(sql)
        shown = await _shown(run, pipe_name)
        if shown is None or not (
            _normalized(shown.get("definition")) == _normalized(t.body) and _owned(shown, t)
        ):
            row.update(status="not_verified", shown={
                k: (shown or {}).get(k) for k in ("owner_role", "run_as_user", "state")
            })
            return
        await suspend_app_pipe(pipe)
        row.update(status="verified", owner_role=t.owner_role, run_as_user=t.run_as_user,
                   state=str(shown.get("state")))

    return await _each(pipes, stages, step)


def verified_tables(path: Path) -> set[str]:
    """The export tables a ``lakespace-migrate verify`` report found ``verified``."""
    data = _read_json(path, "verify report")
    if not isinstance(data, dict) or data.get("kind") != "verify":
        raise MigrationRefused(f"{path} is not a lakespace-migrate verify report")
    return {
        str(t.get("source")) for t in data.get("tables", [])
        if isinstance(t, dict) and t.get("status") == "verified"
    }


async def resume_step(
    pipes: list[dict[str, Any]], stages: dict[str, dict[str, str]],
    decisions: dict[str, dict[str, set[str]]], verified: set[str], run: Run,
) -> list[dict[str, Any]]:
    async def step(pipe: dict[str, Any], t: Translation, row: dict[str, Any]) -> None:
        ready = t.statements()
        shown = None if ready is None else await _shown(run, ready[0])
        if ready is None or shown is None or not _owned(shown, t):
            row.update(status="held",
                       reasons=["the gateway pipe is not created and verified (apply)"])
            return
        reasons = []
        stage_id, listed = await stage_files(run, ready[2], _folders(pipe))
        check = check_files(pipe, listed, stage_id, decisions.get(t.pipe))
        if not check.decided:
            reasons.append(f"{len(check.needs_decision)} loaded files need a decision")
        if t.target not in verified:
            reasons.append(
                "its target table is not verified with its loaded files "
                "(lakespace-migrate verify)"
            )
        if reasons:
            row.update(status="held", reasons=reasons)
            return
        if str(shown.get("state", "")).lower() != "started":
            await run(f"ALTER PIPE {ready[0]} RESUME")
        row.update(status="resumed")

    return await _each(pipes, stages, step)


# ── report ───────────────────────────────────────────────────────────

_PASS = {"plan": {"translated"}, "files": {"decided"}, "apply": {"verified"},
         "resume": {"resumed"}}
_RESULT = {"plan": "TRANSLATED", "files": "CHECKED", "apply": "APPLIED", "resume": "RESUMED"}


def report(kind: str, rows: list[dict[str, Any]]) -> tuple[dict[str, Any], bool]:
    ok = all(r["status"] in _PASS[kind] for r in rows)
    counts: dict[str, int] = {}
    for r in rows:
        counts[r["status"]] = counts.get(r["status"], 0) + 1
    return {
        "format": REPORT_FORMAT, "kind": kind,
        "result": _RESULT[kind] if ok else "NOT_COMPLETE",
        "counts": counts, "pipes": rows,
    }, ok


def plan_rows(pipes: list[dict[str, Any]], stages: dict[str, dict[str, str]]) -> list[dict]:
    rows = []
    for pipe in pipes:
        t = translate(pipe, stages)
        row: dict[str, Any] = {"pipe": t.pipe, "target": t.target}
        if not _held(t, row):
            row.update(status="translated", gateway_pipe=t.pipe_name, create_sql=t.create_sql,
                       owner_role=t.owner_role, run_as_user=t.run_as_user)
        rows.append(row)
    return rows


# ── command line ─────────────────────────────────────────────────────


def _actor(name: str) -> SecurityContext:
    return SecurityContext(
        name, "ACCOUNTADMIN", session_id=f"pipe-migration-{uuid.uuid4().hex[:16]}",
    )


def _gateway(actor: SecurityContext) -> Run:
    from app.modules.pipes.gateway import _run as run_on_gateway

    caller = {"username": actor.principal, "role": actor.active_role,
              "session_id": actor.session_id, "security_context_version": 1}

    async def run(sql: str) -> list[dict[str, Any]]:
        return await run_on_gateway(sql, caller)

    return run


async def _metadata(actor: SecurityContext, body: Callable[[Any], Awaitable[Any]]) -> Any:
    from app.core.metadata_process import open_process_metadata

    database = await open_process_metadata("web")
    if database is None:
        raise MigrationRefused("the metadata store did not start")
    try:
        async with database.transaction(actor) as connection:
            return await body(connection)
    finally:
        await database.close()


async def export_pipes(actor: SecurityContext) -> dict[str, Any]:
    from app.modules.pipes.control import source_of
    from app.modules.pipes.repository import PipeRepository

    async def read(connection: Any) -> list[dict[str, Any]]:
        repository = PipeRepository(connection, actor)
        rows = await repository.list_pipes()
        out = []
        for row in rows:
            finished = await repository.files_in(row["id"], "FINISHED")
            out.append({
                "id": str(row["id"]), "database_name": row["database_name"],
                "name": row["name"], "target_table": row["target_table"],
                "definition": row["definition"], "source": source_of(row),
                "state": row["state"], "owner_role": row["owner_role"],
                "created_by": row["created_by"], "task_id": row["task_id"],
                "finished_files": [
                    {"file_name": f["file_name"], "file_version": f["file_version"],
                     "file_size": int(f["file_size"])}
                    for f in finished
                ],
            })
        return out

    return {"format": EXPORT_FORMAT, "pipes": await _metadata(actor, read)}


def _suspender(actor: SecurityContext) -> Callable[[dict[str, Any]], Awaitable[None]]:
    """Suspend the app pipe as ``ALTER PIPE ... SUSPEND`` does: its state and
    its task, at the revision read, then the audit entry."""

    async def suspend(pipe: dict[str, Any]) -> None:
        from app.modules.pipes.control import PipeCaller, PipeControl
        from app.modules.pipes.repository import PipeRepository
        from app.modules.task_orchestration.metadata_repository import TaskMetadataRepository

        async def body(connection: Any) -> dict[str, Any] | None:
            pipes = PipeRepository(connection, actor)
            row = await pipes.get_pipe_by_id(pipe["id"])
            if row is None:
                return None
            if row["state"] != "SUSPENDED":
                row = await pipes.update_pipe(row["id"], {"state": "SUSPENDED"},
                                              expected_revision=row["revision"])
            await TaskMetadataRepository(connection, actor).set_lifecycle(
                row["task_id"], "SUSPENDED")
            return row

        row = await _metadata(actor, body)
        if row is not None:
            caller = PipeCaller(actor.principal, actor.active_role, actor.session_id)
            await PipeControl._audit(caller, "ALTER_PIPE_SUSPEND", row, "SUCCESS")

    return suspend


def _write_private(path: Path, data: Any) -> None:
    # Owner-only from creation: a targets file holds catalog credentials.
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as out:
        os.fchmod(out.fileno(), 0o600)
        out.write(json.dumps(data, indent=2) + "\n")


async def _main(argv: list[str]) -> tuple[dict[str, Any], bool]:
    parser = argparse.ArgumentParser(prog="pipes.migration", description=__doc__.split("\n")[0])
    sub = parser.add_subparsers(dest="command", required=True)
    exp = sub.add_parser("export")
    exp.add_argument("--actor", required=True)
    exp.add_argument("--out", type=Path, required=True)
    for command in ("plan", "files", "apply", "resume"):
        p = sub.add_parser(command)
        p.add_argument("--export", type=Path, required=True)
        p.add_argument("--stages", type=Path, required=True)
        if command != "plan":
            p.add_argument("--actor", required=True)
            p.add_argument("--decisions", type=Path)
        if command == "files":
            p.add_argument("--targets", type=Path, required=True)
            p.add_argument("--out", type=Path, required=True)
        if command == "resume":
            p.add_argument("--verified", type=Path, required=True)
    args = parser.parse_args(argv)

    if args.command == "export":
        data = await export_pipes(_actor(args.actor))
        _write_private(args.out, data)
        return {"format": REPORT_FORMAT, "kind": "export", "result": "EXPORTED",
                "pipes": len(data["pipes"])}, True

    pipes, stages = read_export(args.export), read_stages(args.stages)
    if args.command == "plan":
        return report("plan", plan_rows(pipes, stages))
    actor = _actor(args.actor)
    run = _gateway(actor)
    decisions = read_decisions(args.decisions)
    if args.command == "files":
        targets = _read_json(args.targets, "targets file")
        rows, keyed = await files_step(pipes, stages, decisions, run)
        merge_targets(targets, keyed)
        _write_private(args.out, targets)
        return report("files", rows)
    if args.command == "apply":
        return report("apply", await apply_step(pipes, stages, run, _suspender(actor)))
    verified = verified_tables(args.verified)
    return report("resume", await resume_step(pipes, stages, decisions, verified, run))


def main(argv: list[str] | None = None) -> int:
    try:
        result, ok = asyncio.run(_main(sys.argv[1:] if argv is None else argv))
    except MigrationRefused as error:
        print(f"pipes.migration: {error}", file=sys.stderr)
        return 1
    print(json.dumps(result, indent=2))
    return 0 if ok else 2


if __name__ == "__main__":
    sys.exit(main())
