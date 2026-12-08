"""Where a Semantic View metric is used (frames 15 "Used in" and 15f "Used by").

Migration 0096 keeps ``semantic_metric_references``: agents and dashboards are
indexed by triggers from their own definitions; a workspace SQL file is
indexed here, in the transaction that saves it, from the metric names its text
gives a semantic view. The count for a metric covers everyone and carries no
name; the list names only the places the caller can open.

LakeSpace's SQL grammar does not run ``SEMANTIC_VIEW(...)`` yet (the engine reports
it as unsupported), so a file is read for references, never executed: comments
and string literals are dropped, then two forms are read:

* ``SEMANTIC_VIEW(<view> ... METRICS a, t.b ...)``: the names after METRICS,
  up to the next clause keyword or the closing parenthesis;
* ``SELECT a, b FROM SEMANTIC <view>``: the selected names, which count only
  where the view defines a metric of that name.

A qualified name (``orders.total``) counts as its last part, the metric name.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass

from psycopg.types.json import Jsonb

_COMMENT = re.compile(r"--[^\n]*|/\*.*?\*/", re.S)
_STRING = re.compile(r"'(?:[^']|'')*'")
_IDENT = r'(?:"[^"]+"|`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)'
_QUALIFIED = rf"{_IDENT}(?:\s*\.\s*{_IDENT})*"
_CALL = re.compile(rf"\bSEMANTIC_VIEW\s*\(\s*({_QUALIFIED})(.*?)\)", re.I | re.S)
_CLAUSE = re.compile(r"\b(METRICS|DIMENSIONS|FACTS|WHERE)\b", re.I)
_FROM_SEMANTIC = re.compile(rf"\bFROM\s+SEMANTIC\s+(?P<view>{_QUALIFIED})", re.I)
_SELECT = re.compile(r"\bSELECT\b", re.I)
#: At most this many references are kept per file.
MAX_REFERENCES = 500


@dataclass(frozen=True, order=True)
class MetricReference:
    """A metric named for a view: ``database`` is None when the name is unqualified."""

    view: str
    database: str | None
    metric: str


def _bare(name: str) -> str:
    return name.strip().strip('"`')


def _parts(qualified: str) -> list[str]:
    return [_bare(part) for part in re.split(r"\s*\.\s*", qualified.strip()) if part.strip()]


def _view(qualified: str) -> tuple[str, str | None]:
    parts = _parts(qualified)
    return parts[-1], (parts[-2] if len(parts) > 1 else None)


def _names(segment: str) -> list[str]:
    names = []
    for item in segment.split(","):
        item = re.split(r"\s+AS\s+|\s+", item.strip(), maxsplit=1, flags=re.I)[0]
        if re.fullmatch(_QUALIFIED, item or ""):
            names.append(_parts(item)[-1])
    return names


def extract_metric_references(sql: str) -> list[MetricReference]:
    """The (view, metric) names a SQL text gives, in order, without repeats."""
    text = _STRING.sub("''", _COMMENT.sub(" ", sql))
    found: list[MetricReference] = []
    for call in _CALL.finditer(text):
        view, database = _view(call.group(1))
        clauses = _CLAUSE.split(call.group(2))
        for index in range(1, len(clauses) - 1, 2):
            if clauses[index].upper() == "METRICS":
                found += [MetricReference(view, database, m) for m in _names(clauses[index + 1])]
    for query in _FROM_SEMANTIC.finditer(text):
        # The select list is what follows the nearest SELECT before this FROM.
        selects = list(_SELECT.finditer(text, 0, query.start()))
        if not selects:
            continue
        view, database = _view(query.group("view"))
        segment = text[selects[-1].end():query.start()]
        found += [MetricReference(view, database, m) for m in _names(segment)]
    unique = list(dict.fromkeys(found))
    return unique[:MAX_REFERENCES]


def is_sql_file(name: str) -> bool:
    return name.lower().endswith(".sql")


#: Index one file's references (entry id, ``reference_rows``). Only a metric the
#: named view defines in its live, else latest, version is kept, so text that
#: only looks like a reference indexes nothing. Run after deleting the file's
#: earlier rows.
INDEX_FILE_REFERENCES = (
    "INSERT INTO lakespace_meta.semantic_metric_references "
    "(view_id,metric_name,place_kind,place_id) "
    "SELECT DISTINCT v.id,r.metric,'sql_file',%s "
    "FROM jsonb_to_recordset(%s) AS r(view_name text,db text,metric text) "
    "JOIN lakespace_meta.config_semantic_views v ON lower(v.name)=lower(r.view_name) "
    "AND (r.db='' OR lower(v.database_name)=lower(r.db)) AND v.status<>'DEPRECATED' "
    "JOIN lakespace_meta.config_semantic_view_versions ver ON ver.view_id=v.id "
    "AND ver.version=coalesce(v.active_version,(SELECT max(x.version) FROM "
    "lakespace_meta.config_semantic_view_versions x WHERE x.view_id=v.id)) "
    "WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN "
    "jsonb_typeof(ver.definition->'metrics')='array' THEN ver.definition->'metrics' "
    "ELSE '[]'::jsonb END) m WHERE m->>'name'=r.metric) ON CONFLICT DO NOTHING"
)


def reference_rows(references: Iterable[tuple[str, str | None, str]]) -> Jsonb:
    """(view, database or None, metric) as the rows ``INDEX_FILE_REFERENCES`` reads."""
    return Jsonb([
        {"view_name": view, "db": database or "", "metric": metric}
        for view, database, metric in references
    ])
