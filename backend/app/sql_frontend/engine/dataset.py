"""Typed read-query binding returned by the caller's gateway session."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Any

import pyarrow as pa

from app.sql_frontend.binding.models import BoundColumn
from app.sql_frontend.errors import SemanticError
from app.sql_frontend.parameters import BoundParameters, ParameterSpec, _session_datetime

FORMAT = "lakespace-dataset-query/1"


@dataclass(frozen=True)
class DatasetQuery:
    inner: str
    prepared: str
    digest: str
    columns: tuple[BoundColumn, ...]
    relations: tuple[tuple[str, str, str], ...]
    slots: tuple[tuple[str, int], ...]

    @classmethod
    def read(cls, result: Any) -> DatasetQuery:
        try:
            if result["format"] != FORMAT:
                raise ValueError
            inner, prepared, digest = (result[k] for k in ("inner", "prepared", "digest"))
            if not all(isinstance(v, str) and v for v in (inner, prepared, digest)):
                raise ValueError
            if len(digest) != 64 or any(c not in "0123456789abcdef" for c in digest):
                raise ValueError
            relations = []
            for relation in result["relations"]:
                if (
                    not isinstance(relation, list)
                    or len(relation) != 3
                    or not all(isinstance(part, str) and part for part in relation)
                ):
                    raise ValueError
                relations.append((relation[0], relation[1], relation[2]))
            columns = []
            for i, column in enumerate(result["columns"], 1):
                if (
                    not isinstance(column["name"], str)
                    or not isinstance(column["type"], str)
                    or type(column["nullable"]) is not bool
                ):
                    raise ValueError
                columns.append(BoundColumn(column["name"], column["type"], i, column["nullable"]))
            slots = []
            for name, index in result["slots"]:
                if not isinstance(name, str) or type(index) is not int or index < 0:
                    raise ValueError
                slots.append((name, index))
            if not 1 <= len(relations) <= 64 or not 1 <= len(columns) <= 512 or len(slots) > 4096:
                raise ValueError
            return cls(inner, prepared, digest, tuple(columns), tuple(relations), tuple(slots))
        except (TypeError, KeyError, ValueError):
            raise SemanticError("Invalid dataset query description from gateway") from None


def declarations(specs: tuple[ParameterSpec, ...], bound: BoundParameters | None) -> list[dict]:
    values = dict(bound.values) if bound else {}
    out = []
    for spec in specs:
        value = values.get(spec.name)
        out.append(
            {
                "name": spec.name,
                "kind": spec.type,
                "precision": spec.precision,
                "scale": spec.scale,
                "list_length": (
                    len(value) if isinstance(value, tuple) else 1 if spec.multiple else None
                ),
            }
        )
    return out


def arrow_arguments(query: DatasetQuery, bound: BoundParameters, zone: str) -> pa.RecordBatch:
    specs = {s.name: s for s in bound.specs}
    values = dict(bound.values)
    arrays = []
    size = 0
    expected: set[tuple[str, int]] = set()
    for name, value in values.items():
        expected.update((name, i) for i in range(len(value) if isinstance(value, tuple) else 1))
    if set(query.slots) != expected:
        raise SemanticError("Dataset parameter bindings changed")
    for name, index in query.slots:
        spec = specs[name]
        value = values[name]
        item = value[index] if isinstance(value, tuple) else value
        size += len(str(item).encode())
        if size > 1_048_576:
            raise SemanticError("Expanded query parameters exceed the execution limit")
        if isinstance(item, datetime):
            item = _session_datetime(item, zone)
        if spec.type == "decimal":
            assert spec.precision is not None and spec.scale is not None
            arrow_type = pa.decimal128(spec.precision, spec.scale)
        else:
            arrow_type = {
                "integer": pa.int64(),
                "string": pa.string(),
                "boolean": pa.bool_(),
                "timestamp": pa.timestamp("us"),
                "date": pa.date32(),
            }[spec.type]
        try:
            arrays.append(pa.array([item], type=arrow_type))
        except (pa.ArrowException, OverflowError, ValueError):
            raise SemanticError("Dataset input exceeds its declared type") from None
    return pa.RecordBatch.from_arrays(arrays, names=[str(i) for i in range(1, len(arrays) + 1)])
