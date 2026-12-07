"""Pipe administration through the authenticated caller's SQL pipeline."""

from __future__ import annotations

import json

from app.common.identifiers import check_identifier
from app.core.exceptions import LakeSpaceException
from app.modules.pipes import gateway
from app.modules.pipes.schemas import PipeCreate
from app.modules.query.service import query_service
from app.modules.query.sql_pipeline import redact_for_output


class PipeError(LakeSpaceException):
    """An invalid request or a redacted SQL execution failure."""

    def __init__(self, message: str):
        super().__init__(message, status_code=400)


def _qualified(name: str, database: str | None) -> str:
    name = check_identifier(name, field="pipe name")
    if database:
        return f"`{check_identifier(database, field='database')}`.`{name}`"
    return f"`{name}`"


def _properties(raw: str | dict | None) -> dict[str, str]:
    if not raw:
        return {}
    if isinstance(raw, dict):
        return {str(k): str(v) for k, v in raw.items()}
    raw = raw.strip()
    if raw.startswith("{"):
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                return _properties(parsed)
        except json.JSONDecodeError:
            pass
    properties = {}
    for token in raw.split(";" if ";" in raw else ","):
        if "=" in token:
            key, value = token.split("=", 1)
            properties[key.strip().strip('"')] = value.strip().strip('"')
    return properties


def _pipe(row: dict) -> dict:
    lower = {key.casefold(): value for key, value in row.items()}
    created = lower.get("created_time") or lower.get("create_time")
    return {
        "name": lower.get("pipe_name", lower.get("name", "")),
        "database": lower.get("database_name", lower.get("database", "")),
        "state": lower.get("state", "UNKNOWN"),
        "sql": lower.get("insert_sql") or lower.get("sql") or lower.get("source"),
        "properties": _properties(lower.get("properties")),
        "created_at": str(created) if created else None,
    }


class PipeService:
    """Pipes as the caller. On LakeSpace they are the gateway's pipes
    (:mod:`app.modules.pipes.gateway`); on StarRocks, StarRocks pipes."""

    async def _query(self, sql: str, *, database: str | None = None, **caller) -> list[dict]:
        result = await query_service.execute(sql=sql, database=database, **caller)
        if result.error:
            raise PipeError(redact_for_output(result.error))
        # SHOW/DESCRIBE may return a persisted source statement containing keys.
        return [
            {
                str(column): redact_for_output(value) if isinstance(value, str) else value
                for column, value in zip(result.columns, row, strict=True)
            }
            for row in result.rows
        ]

    async def list_pipes(
        self, database: str | None = None, schema: str | None = None, **caller
    ) -> list[dict]:
        return await gateway.list_pipes(database, schema, **caller)

    async def get_pipe(
        self, name: str, database: str | None = None, schema: str | None = None, **caller
    ) -> dict | None:
        return await gateway.get_pipe(name, database, schema, **caller)

    async def create_pipe(self, data: dict, **caller) -> dict:
        body = PipeCreate.model_validate(data)
        return await gateway.create_pipe(body, **caller)

    async def suspend_pipe(
        self, name: str, database: str | None = None, schema: str | None = None, **caller
    ) -> dict:
        return await gateway.alter_pipe(name, "SUSPEND", database, schema, **caller)

    async def resume_pipe(
        self, name: str, database: str | None = None, schema: str | None = None, **caller
    ) -> dict:
        return await gateway.alter_pipe(name, "RESUME", database, schema, **caller)

    async def drop_pipe(
        self, name: str, database: str | None = None, schema: str | None = None, **caller
    ) -> dict:
        return await gateway.drop_pipe(name, database, schema, **caller)

    async def list_pipe_files(
        self, name: str, database: str | None = None, schema: str | None = None, **caller
    ) -> list[dict]:
        return await gateway.list_pipe_files(name, database, schema, **caller)


pipe_service = PipeService()
