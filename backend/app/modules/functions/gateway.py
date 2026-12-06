"""User functions on the LakeSpace engine: the gateway's SQL functions (W5 R1).

On LakeSpace a user function is a governed schema object (grammar/ddl.md
§10): ``CREATE FUNCTION db.schema.name(args) RETURNS type AS 'expression'``.
Each request runs the function DDL or ``SHOW USER FUNCTIONS`` in the caller's
own gateway session, signed in by identity under the active role, so the
gateway decides who may create, call, list or drop a function. The gateway
serves SQL functions only: no Java or Python functions and no global
functions, and it drops a function by name.
"""

from __future__ import annotations

from typing import Any

from app.common.identifiers import check_column_type, check_identifier
from app.core.exceptions import LakeSpaceException
from app.modules.access_control.security_context import SecurityContext
from app.modules.functions.schemas import UDFCreate, UDFResponse

#: The schema a function is in when the request names none.
DEFAULT_SCHEMA = "public"


class GatewayFunctionError(LakeSpaceException):
    """A refused request, or the gateway's refusal with its message."""

    def __init__(self, message: str, status_code: int = 400):
        super().__init__(message, status_code=status_code)


def on_gateway() -> bool:
    """Whether functions are the gateway's: the process runs on the LakeSpace engine."""
    from app.sql_frontend.engine import current_engine

    return current_engine().name == "nova"


def _quote(part: str, field: str) -> str:
    return '"' + check_identifier(part, field=field).replace('"', '""') + '"'


def _string(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def _function_name(name: str, database: str | None, schema: str | None) -> str:
    if not database:
        raise GatewayFunctionError("A function on LakeSpace is named with its database")
    return ".".join(
        (
            _quote(database, "database"),
            _quote(schema or DEFAULT_SCHEMA, "schema"),
            _quote(name, "function name"),
        )
    )


async def _run(sql: str, actor: SecurityContext) -> list[dict[str, Any]]:
    """One statement in the caller's gateway session; its rows by column."""
    from app.common.sql_guard import redact_sql_credentials
    from app.sql_frontend.engine import current_engine

    try:
        async with current_engine().connect_as_caller(
            actor.principal, "", identity=actor
        ) as session:
            result = await session.execute(sql, role=actor.active_role)
    except Exception as exc:  # noqa: BLE001 - the engine's refusal, redacted
        raise GatewayFunctionError(redact_sql_credentials(str(exc))[:2000]) from None
    if getattr(result, "error", None):
        raise GatewayFunctionError(redact_sql_credentials(str(result.error))[:2000])
    return [dict(zip(result.columns, row, strict=True)) for row in result.rows]


def _text(value: Any) -> str:
    return "" if value is None else str(value)


def _function(row: dict[str, Any]) -> UDFResponse:
    """A ``SHOW USER FUNCTIONS`` row as the API's function."""
    arguments = _text(row.get("arguments")).strip()
    if arguments.startswith("(") and arguments.endswith(")"):
        arguments = arguments[1:-1]
    return UDFResponse(
        name=_text(row.get("name")),
        database=_text(row.get("database_name")),
        schema_name=_text(row.get("schema_name")) or None,
        function_type=_text(row.get("language")) or "SQL",
        scope="database",
        args=arguments,
        return_type=_text(row.get("return_type")),
        body=row.get("body"),
    )


async def list_functions(
    actor: SecurityContext, database: str | None
) -> tuple[list[UDFResponse], list[str]]:
    """The functions the caller's role may call, and every database holding one.

    ``database`` narrows the functions; the databases stay the full set so
    the page's filter keeps every choice.
    """
    rows = await _run("SHOW USER FUNCTIONS IN ACCOUNT", actor)
    functions = [_function(row) for row in rows]
    databases = sorted({f.database for f in functions if f.database})
    if database:
        functions = [f for f in functions if f.database == database]
    return functions, databases


def create_statement(data: UDFCreate) -> str:
    """The gateway's ``CREATE FUNCTION`` for ``data``; refused when it has no LakeSpace form."""
    if data.function_type != "sql":
        raise GatewayFunctionError(
            "LakeSpace runs SQL functions only; Java and Python functions are not available"
        )
    if data.scope == "global":
        raise GatewayFunctionError(
            "A function on LakeSpace belongs to a schema; choose its database"
        )
    if not data.body.strip():
        raise GatewayFunctionError("A SQL function needs an expression")
    arguments = ", ".join(
        f"{_quote(str(arg.get('name', '')), 'argument name')} "
        f"{check_column_type(str(arg.get('type', '')))}"
        for arg in data.args
    )
    qualified = _function_name(data.name, data.database, data.schema_name)
    return_type = check_column_type(data.return_type)
    return f"CREATE FUNCTION {qualified}({arguments}) RETURNS {return_type} AS {_string(data.body)}"


async def create_function(data: UDFCreate, actor: SecurityContext) -> str:
    sql = create_statement(data)
    await _run(sql, actor)
    return sql


async def drop_function(
    database: str, schema: str | None, name: str, actor: SecurityContext
) -> str:
    """Drops the function; one the role cannot see is reported as missing."""
    qualified = _function_name(name, database, schema)
    listed = await _run(
        f"SHOW USER FUNCTIONS LIKE {_string(name)} IN SCHEMA "
        f"{_quote(database, 'database')}.{_quote(schema or DEFAULT_SCHEMA, 'schema')}",
        actor,
    )
    # LIKE matches `_` as any character: drop only the function of this name.
    if not any(row.get("name") == name for row in listed):
        raise LookupError(f"Function {database}.{schema or DEFAULT_SCHEMA}.{name} does not exist")
    sql = f"DROP FUNCTION {qualified}"
    await _run(sql, actor)
    return sql
