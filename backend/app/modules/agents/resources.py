"""Explicit resource scope, intersected with the caller's existing permissions."""

from __future__ import annotations

import math
from typing import Any

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, model_serializer, model_validator


class SearchBinding(BaseModel):
    model_config = ConfigDict(extra="forbid")
    index: str = Field(min_length=1, max_length=128)
    filters: dict[str, str | int | float | bool] = Field(default_factory=dict, max_length=16)

    @model_validator(mode="after")
    def valid_filters(self) -> SearchBinding:
        if any(isinstance(v, float) and not math.isfinite(v) for v in self.filters.values()):
            raise ValueError("Filter numbers must be finite")
        if any(not k or len(k) > 128 for k in self.filters):
            raise ValueError("Invalid filter column")
        return self


_NAME = r"^[A-Za-z_][A-Za-z0-9_$]{0,127}$"


class TableBinding(BaseModel):
    """A table an agent may query with SQL, and the columns it may use (frame 11a)."""

    model_config = ConfigDict(extra="forbid")
    #: ``database.table`` in the default catalog.
    table: str = Field(pattern=r"^[A-Za-z_][A-Za-z0-9_$]{0,127}\.[A-Za-z_][A-Za-z0-9_$]{0,127}$")
    columns: list[str] = Field(min_length=1, max_length=512)

    @model_validator(mode="after")
    def valid_columns(self) -> TableBinding:
        import re

        if any(not re.fullmatch(_NAME, column) for column in self.columns):
            raise ValueError("Invalid column name")
        if len({c.casefold() for c in self.columns}) != len(self.columns):
            raise ValueError("Columns must be unique")
        from app.sql_frontend.bound_select import SYSTEM_SCHEMAS

        if self.table.split(".")[0].casefold() in SYSTEM_SCHEMAS:
            raise ValueError("System tables cannot be bound to an agent")
        return self


class ResourceBindings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    search_indexes: list[SearchBinding] = Field(default_factory=list, max_length=32)
    feature_groups: list[str] = Field(default_factory=list, max_length=32)
    tables: list[TableBinding] = Field(default_factory=list, max_length=32)

    @model_serializer(mode="wrap")
    def _without_empty_tables(self, handler: Any) -> dict[str, Any]:
        # Agents without tables keep their stored bindings, and so their
        # version fingerprints, exactly as before tables existed.
        data = handler(self)
        if isinstance(data, dict) and not data.get("tables"):
            data.pop("tables", None)
        return data

    @model_validator(mode="after")
    def unique_names(self) -> ResourceBindings:
        names = [item.index for item in self.search_indexes]
        if len(names) != len(set(names)) or len(self.feature_groups) != len(
            set(self.feature_groups)
        ):
            raise ValueError("Resource bindings must be unique")
        if any(not name or len(name) > 128 for name in [*names, *self.feature_groups]):
            raise ValueError("Invalid resource name")
        tables = [item.table.casefold() for item in self.tables]
        if len(tables) != len(set(tables)):
            raise ValueError("Resource bindings must be unique")
        return self


def table_bindings(bindings: dict | None) -> dict[str, frozenset[str]]:
    """``"db.table"`` → the columns an agent may use, from stored bindings."""
    return {
        str(item["table"]).casefold():
            frozenset(str(c).casefold() for c in item.get("columns") or ())
        for item in (bindings or {}).get("tables") or ()
        if isinstance(item, dict) and item.get("table")
    }


async def table_columns(user: dict, name: Any) -> tuple[str, ...]:
    """A table's column names, read from the catalog as ``user`` with their role."""
    from app.core.security import session_can_connect, session_password
    from app.modules.query.service import delegated_connection_for
    from app.sql_frontend.context import ExecutionContext
    from app.sql_frontend.engine.selection import current_engine
    from app.sql_frontend.errors import SemanticError

    encrypted = str(user.get("encrypted_password") or "")
    delegated = delegated_connection_for(str(user["username"]))
    if delegated is None and not session_can_connect(encrypted):
        raise HTTPException(401, "Sign in again to check table access")
    context = ExecutionContext(
        username=str(user["username"]), role=user.get("active_role"),
        session_id=user.get("session_id"),
        security_context_version=int(user.get("security_context_version") or 1),
        database=name.database, encrypted_password=encrypted, connection=delegated,
    )
    provider = current_engine().catalog(
        context, (lambda: "") if delegated is not None else (lambda: session_password(encrypted)))
    try:
        if await provider.resolve_table(name) is None:
            return ()
        return tuple(column.name for column in await provider.get_columns(name))
    except SemanticError:
        return ()


async def validate_resources(fields: dict[str, Any], user: dict) -> None:
    if "resource_bindings" not in fields:
        return
    from app.modules.intelligence.feature_store import feature_store
    from app.modules.intelligence.search import search_service

    bindings = ResourceBindings.model_validate(fields["resource_bindings"] or {})
    indexes = (
        {item["name"]: item for item in await search_service.list(user)}
        if bindings.search_indexes
        else {}
    )
    for binding in bindings.search_indexes:
        definition = indexes.get(binding.index)
        if definition is None or not definition.get("active_version"):
            raise HTTPException(422, "Search index is unavailable or unauthorized")
        if set(binding.filters) - set(definition.get("filter_columns") or []):
            raise HTTPException(422, "Fixed filters must use the index's filter columns")
    if bindings.tables:
        from app.sql_frontend.binding.models import TableName

        for bound in bindings.tables:
            database, table = bound.table.split(".")
            name = TableName(table, database)
            available = {c.casefold() for c in await table_columns(user, name)}
            if not available:
                raise HTTPException(422, f"Table {bound.table} is unavailable or unauthorized")
            unknown = [c for c in bound.columns if c.casefold() not in available]
            if unknown:
                raise HTTPException(422, f"{bound.table} has no column {unknown[0]}")
    if bindings.feature_groups:
        groups = {
            item["name"]
            for item in await feature_store.list_groups(user)
            if item.get("active_version")
        }
        if set(bindings.feature_groups) - groups:
            raise HTTPException(422, "Feature Group is unavailable or unauthorized")
    fields["resource_bindings"] = bindings.model_dump()


def scoped_filters(bindings: dict, name: str, requested: dict) -> dict:
    binding = next(
        (item for item in bindings.get("search_indexes", []) if item["index"] == name), None
    )
    if binding is None:
        raise ValueError("Search index is not bound to this agent")
    fixed = binding.get("filters") or {}
    if any(
        key in requested and (type(requested[key]) is not type(value) or requested[key] != value)
        for key, value in fixed.items()
    ):
        raise ValueError("Search filters conflict with this agent's resource scope")
    return {**requested, **fixed}


async def authorized_resources(bindings: dict, user: dict) -> dict:
    from app.modules.intelligence.feature_store import feature_store
    from app.modules.intelligence.search import search_service

    indexes = (
        {item["name"] for item in await search_service.list(user) if item.get("active_version")}
        if bindings.get("search_indexes")
        else set()
    )
    groups = (
        {
            item["name"]
            for item in await feature_store.list_groups(user)
            if item.get("active_version")
        }
        if bindings.get("feature_groups")
        else set()
    )
    authorized: dict[str, Any] = {
        "search_indexes": [
            item for item in bindings.get("search_indexes", []) if item["index"] in indexes
        ],
        "feature_groups": [name for name in bindings.get("feature_groups", []) if name in groups],
    }
    if bindings.get("tables"):
        # Tables stay as bound: every query is checked against the binding and
        # then runs as the caller, whose role the engine authorizes.
        authorized["tables"] = list(bindings["tables"])
    return authorized
