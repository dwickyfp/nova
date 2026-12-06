"""Compare Ranger's and the LakeSpace policy engine's decisions (ADR-003 D1.7).

Per case (user, role, table) both engines answer:

* activation: may the user activate the role. StarRocks decides this, not
  Ranger: a role granted to the user directly (`SET ROLE`). The expected
  answer comes from the snapshot's role membership.
* table and column access: SELECT on the table, and on each column.
* the row filter: Ranger's filter text, LakeSpace's compiled filter as SQL.
* each column's mask: its type and its value expression.

Expressions are compared after normalization: case outside string
literals, quoting, table qualifiers, casts of literals, redundant
parentheses and the spelling of decimal numbers do not count.

Mask outputs are not compared here; the LakeSpace mask functions' unit tests
check them against the transforms of the pinned StarRocks service
definition. The one intended difference in output is listed in
INTENDED with its reason.
"""

from __future__ import annotations

import re
from collections import defaultdict
from typing import Any

#: Differences in mask output kept on purpose. Decisions match for these;
#: the values the mask produces differ.
INTENDED = {
    "MASK_HASH": (
        "On a text column, LakeSpace's MASK_HASH is the canonical lower-case hex SHA-256 of the "
        "value "
        "(64 characters). StarRocks' Ranger MASK_HASH is the upper-case hex of that hex "
        "text (128 characters). Both hide the value and keep equal values equal."
    ),
}

#: Ranger mask type -> the descriptor both sides are reduced to.
RANGER_MASKS = {
    "MASK": "shape",
    "MASK_HASH": "hash",
    "MASK_NULL": "null",
    "MASK_DATE_SHOW_YEAR": "year",
}

_QUOTED = re.compile(r"('(?:[^']|'')*')")
_TYPE = r"[a-z_][a-z0-9_]*(?: ?\([0-9, ]*\))?"
#: A cast of a literal or of a bare column: the planner's coercion to the
#: policy parameter's type, not part of the decision.
_CAST = re.compile(
    r"cast ?\( ?('(?:[^']|'')*'|-?\d+(?:\.\d+)?|null|[a-z_][\w$]*) as " + _TYPE + r" ?\)"
)
_QUALIFIED = re.compile(r"(?<![\w$'.])(?:[a-z_][\w$]*\.)+(?=[a-z_][\w$]*)")
_NUMBER = re.compile(r"(?<![\w.])(\d+)\.(\d*?)0*(?![\d\w])")


def _outside_quotes(text: str, change: Any) -> str:
    parts = _QUOTED.split(text)
    return "".join(part if i % 2 else change(part) for i, part in enumerate(parts))


def _strip_parens(text: str) -> str:
    while text.startswith("(") and text.endswith(")"):
        depth = 0
        for i, char in enumerate(text):
            depth += char == "("
            depth -= char == ")"
            if depth == 0 and i < len(text) - 1:
                return text
        text = text[1:-1]
    return text


def normalize(sql: str | None) -> str | None:
    """An expression in a form both engines' spellings reduce to."""
    if sql is None:
        return None

    def words(part: str) -> str:
        part = re.sub(r"\s+", " ", part.lower()).replace('"', "").replace("`", "")
        part = _QUALIFIED.sub("", part)
        return _NUMBER.sub(lambda m: m.group(1) + ("." + m.group(2) if m.group(2) else ""), part)

    text = _outside_quotes(sql, words)
    while True:
        unwrapped = _CAST.sub(r"\1", text)
        if unwrapped == text:
            break
        text = unwrapped
    text = _outside_quotes(text, lambda part: re.sub(r" ?([(),=<>!+*/-]) ?", r"\1", part))
    # Parentheses around one operand of a conjunction.
    text = _strip_parens(text)
    # Parentheses around a whole operand of a conjunction.
    text = re.sub(r"(?:^|(?<=\band))\(([^()]*)\)(?=and\b|$)", r" \1 ", text)
    return re.sub(r" ?\band\b ?", " and ", text).strip()


def ranger_mask(mask: dict[str, Any] | None, column: str, text: bool = True) -> str | None:
    """Ranger's mask as a descriptor; None for the value itself.

    `MASK_HASH` on a column that is not text reads NULL in StarRocks: the
    128-digit hash text overflows when it is cast back to the column's type.
    """
    if not mask:
        return None
    kind = mask["type"]
    if kind == "MASK_HASH" and not text:
        return "null"
    if kind in RANGER_MASKS:
        return RANGER_MASKS[kind]
    expr = normalize(mask.get("expr"))
    if expr == column.lower():  # CUSTOM `{col}`: the value itself
        return None
    return "null" if expr == "null" else f"custom:{expr}"


def nova_mask(sql: str | None) -> str | None:
    """LakeSpace's compiled mask as a descriptor; None for the value itself."""
    if sql is None:
        return None
    text = normalize(sql)
    assert text is not None
    if text == "null":
        return "null"
    if text.startswith("lakespace$mask_shape("):
        return "shape"
    if text.startswith("lakespace$mask_year("):
        return "year"
    if text.startswith("encode(sha256(") and text.endswith(",'hex')"):
        return "hash"
    return f"custom:{text}"


def _family(descriptor: str | None) -> str:
    if descriptor is None:
        return "none"
    return descriptor.split(":", 1)[0]


def classify(case: dict[str, Any], ranger: dict[str, Any], nova: dict[str, Any],
             activate: bool) -> list[tuple[str, dict[str, Any]]]:
    """The mismatch classes of one case, each with what differed."""
    table = case["table"]
    if nova["activate"] != activate:
        return [(f"activation:{activate}->{nova['activate']}", {})]
    if not activate:
        return []
    found: list[tuple[str, dict[str, Any]]] = []
    if ranger["table"] != nova["table"]:
        found.append((f"table_access:{ranger['table']}->{nova['table']}", {}))
    for column, allowed in sorted(ranger["columns"].items()):
        if allowed != nova["table"]:
            found.append((f"column_access:{allowed}->{nova['table']}",
                          {"column": f"{table}.{column}"}))
    if not (ranger["table"] and nova["table"]):
        return found
    left, right = normalize(ranger["row_filter"]), normalize(nova.get("row_filter"))
    if left != right:
        found.append(("row_filter", {"ranger": ranger["row_filter"],
                                     "nova": nova.get("row_filter")}))
    columns = set(ranger["masks"]) | set(nova.get("masks", {}))
    for column in sorted(columns):
        left_mask = ranger_mask(ranger["masks"].get(column), column,
                                column in case.get("text_columns", (column,)))
        right_mask = nova_mask(nova.get("masks", {}).get(column))
        if left_mask != right_mask:
            found.append((
                f"mask:{_family(left_mask)}->{_family(right_mask)}",
                {"column": f"{table}.{column}", "ranger": ranger["masks"].get(column),
                 "nova": nova.get("masks", {}).get(column)},
            ))
    return found


def compare(cases: list[dict[str, Any]], ranger: dict[str, dict], nova: dict[str, dict],
            activation: dict[str, bool]) -> dict[str, Any]:
    """The report: decision counts, mismatch classes with an example each."""
    classes: dict[str, dict[str, Any]] = {}
    counts: dict[str, int] = defaultdict(int)
    for case in cases:
        key = case["key"]
        left, right = ranger[key], nova[key]
        counts["cases"] += 1
        counts["activated"] += activation[key]
        if activation[key]:
            counts["table_allowed"] += bool(left["table"])
            counts["row_filtered"] += left["table"] and left["row_filter"] is not None
            counts["masked_columns"] += len(left["masks"]) if left["table"] else 0
        for name, detail in classify(case, left, right, activation[key]):
            if case.get("inherits"):
                name += " (through role inheritance)"
            entry = classes.setdefault(name, {"cases": 0})
            entry["cases"] += 1
            entry.setdefault("example", {"case": key, **detail})
    return {
        "counts": dict(counts),
        "mismatch_classes": dict(sorted(classes.items())),
        "intended_output_differences": INTENDED,
    }
