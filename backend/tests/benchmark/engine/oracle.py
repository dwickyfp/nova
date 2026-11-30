"""Canonical, lossless result hashing for the engine benchmark (BENCHMARK_PROTOCOL B9).

Results are compared as the client receives them. Each value is serialized
with an explicit type tag, so ``1`` and ``"1"`` and ``1.0`` never hash alike.
Unordered results are compared as a sorted multiset; ordered results keep
their row order. Floats use ``repr`` (shortest round-trip form); decimals and
temporal values arrive as text and are compared exactly as text.
"""

from __future__ import annotations

import hashlib
import json
import math
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import date, datetime, time
from decimal import Decimal
from typing import Any


def canonical_value(value: Any) -> list[Any]:
    if value is None:
        return ["null"]
    if isinstance(value, bool):
        return ["bool", value]
    if isinstance(value, int):
        return ["int", str(value)]
    if isinstance(value, float):
        if math.isnan(value):
            return ["float", "NaN"]
        return ["float", repr(value)]
    if isinstance(value, Decimal):
        return ["decimal", format(value, "f")]
    if isinstance(value, datetime):
        return ["datetime", value.isoformat()]
    if isinstance(value, date):
        return ["date", value.isoformat()]
    if isinstance(value, time):
        return ["time", value.isoformat()]
    if isinstance(value, str):
        return ["str", value]
    if isinstance(value, bytes):
        return ["bytes", value.hex()]
    if isinstance(value, list | tuple):
        return ["list", [canonical_value(item) for item in value]]
    if isinstance(value, dict):
        return ["map", [[str(key), canonical_value(item)] for key, item in sorted(value.items())]]
    raise TypeError(f"Unsupported result value type: {type(value).__name__}")


def _row(row: Sequence[Any]) -> str:
    return json.dumps([canonical_value(value) for value in row], separators=(",", ":"),
                      ensure_ascii=False)


@dataclass(frozen=True)
class CanonicalResult:
    columns: tuple[str, ...]
    rows: tuple[str, ...]
    ordered: bool

    @property
    def sha256(self) -> str:
        digest = hashlib.sha256()
        digest.update(json.dumps(["columns", list(self.columns), "ordered", self.ordered])
                      .encode())
        for row in self.rows:
            digest.update(b"\n")
            digest.update(row.encode())
        return digest.hexdigest()


def canonical(columns: Sequence[str], rows: Sequence[Sequence[Any]], *,
              ordered: bool) -> CanonicalResult:
    encoded = [_row(row) for row in rows]
    if not ordered:
        encoded.sort()
    return CanonicalResult(tuple(columns), tuple(encoded), ordered)


@dataclass(frozen=True)
class Comparison:
    equal: bool
    schema_mismatch: bool = False
    missing_rows: int = 0
    extra_rows: int = 0
    order_mismatch: bool = False


def compare(reference: CanonicalResult, candidate: CanonicalResult) -> Comparison:
    """Distinguish schema, missing/extra row and order differences (B9.7)."""
    if reference.columns != candidate.columns:
        return Comparison(False, schema_mismatch=True)
    expected: dict[str, int] = {}
    for row in reference.rows:
        expected[row] = expected.get(row, 0) + 1
    extra = 0
    for row in candidate.rows:
        if expected.get(row, 0) > 0:
            expected[row] -= 1
        else:
            extra += 1
    missing = sum(expected.values())
    if missing or extra:
        return Comparison(False, missing_rows=missing, extra_rows=extra)
    if reference.ordered and reference.rows != candidate.rows:
        return Comparison(False, order_mismatch=True)
    return Comparison(True)
