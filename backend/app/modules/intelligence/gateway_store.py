"""The intelligence derived stores on the LakeSpace gateway (W5 R1).

What: Feature View tables and AI Search projections are tables the app
derives from governed data. On StarRocks they stay in ``_NOVA_FEATURES`` and
``_NOVA_AI_SEARCH`` on the administrative connection until W5. With
``LAKESPACE_ENGINE=nova`` they are Iceberg v3 tables in the configured
gateway database (``LAKESPACE_ENGINE_DATABASE``) and never use an
administrative identity:

- a Feature View table is created, counted and dropped in the caller's own
  gateway session, so it holds what the caller's role may read and that role
  owns it;
- an AI Search projection is built and ranked by the AI Search service
  principal (``LAKESPACE_AI_SEARCH_PRINCIPAL``) under its own role, which owns
  the projection schema and must be granted ``SELECT`` on each index's
  source. The caller's access to the source is checked before a query and
  every hit is read again from the source as the caller.

How: this module names the tables and writes gateway SQL. Gateway sessions
take no bound parameters, so values are written as checked literals.
"""

from __future__ import annotations

import math
import re
from collections.abc import AsyncIterator, Iterable
from contextlib import asynccontextmanager
from typing import Any

#: The schemas of the derived stores in the configured gateway database.
FEATURE_SCHEMA = "lakespace_features"
SEARCH_SCHEMA = "lakespace_ai_search"

_SIMPLE = re.compile(r"^[A-Za-z_][A-Za-z0-9_$]{0,254}$")


class GatewayStoreError(ValueError):
    """A name or value cannot be written as gateway SQL."""


def on_gateway() -> bool:
    """Whether this process runs governed SQL on the LakeSpace gateway."""
    from app.sql_frontend.engine import current_engine

    return current_engine().name == "nova"


def identifier(name: str) -> str:
    """One name part as the gateway reads an unquoted name: folded to lower case.

    It is written quoted, so a reserved word stays a name. A name that is not
    a plain identifier is refused rather than read with another case.
    """
    if name.startswith("`") and name.endswith("`"):
        name = name[1:-1]
    if not _SIMPLE.fullmatch(name):
        raise GatewayStoreError("Invalid name for the gateway")
    return '"' + name.lower() + '"'


def relation(name: str) -> str:
    """A one- to three-part relation name as gateway SQL."""
    parts = name.split(".")
    if not 1 <= len(parts) <= 3:
        raise GatewayStoreError("Invalid relation for the gateway")
    return ".".join(identifier(part) for part in parts)


def string(value: Any) -> str:
    """A SQL string literal; an embedded quote is doubled."""
    text = str(value)
    if "\x00" in text:
        raise GatewayStoreError("A value holds a NUL character")
    return "'" + text.replace("'", "''") + "'"


def vector(values: Iterable[float]) -> str:
    """An embedding as an ``ARRAY(DOUBLE)`` expression; only finite numbers."""
    numbers = []
    for value in values:
        if isinstance(value, bool) or not isinstance(value, int | float):
            raise GatewayStoreError("A vector holds a value that is not a number")
        number = float(value)
        if not math.isfinite(number):
            raise GatewayStoreError("A vector holds a value that is not finite")
        numbers.append(repr(number))
    if not numbers:
        raise GatewayStoreError("A vector holds no value")
    return f"CAST(ARRAY_CONSTRUCT({', '.join(numbers)}) AS ARRAY(DOUBLE))"


def database() -> str:
    """The configured gateway database of the derived stores, quoted."""
    from app.core.config import settings

    return identifier(settings.LAKESPACE_ENGINE_DATABASE)


def schema(name: str) -> str:
    """A derived store's schema in the configured database."""
    return f"{database()}.{identifier(name)}"


def table(schema_name: str, table_name: str) -> str:
    """A derived table in the configured database."""
    return f"{schema(schema_name)}.{identifier(table_name)}"


def caller_session(user: dict[str, Any]) -> Any:
    """The caller's own gateway session for a request's ``user``."""
    from app.modules.intelligence.metadata_repository import user_actor
    from app.sql_frontend.engine import current_engine

    actor = user_actor(user)
    # The gateway signs in by identity assertion and never takes the login password.
    return current_engine().connect_as_caller(actor.principal, "", identity=actor)


@asynccontextmanager
async def search_session() -> AsyncIterator[Any]:
    """A gateway session of the AI Search service under its own role."""
    from app.core.config import settings
    from app.sql_frontend.engine import current_engine
    from app.sql_frontend.engine.assertion import AI_SEARCH

    async with current_engine().connect_as_service_principal(
        settings.LAKESPACE_AI_SEARCH_PRINCIPAL, "", purpose=AI_SEARCH,
        role=settings.LAKESPACE_AI_SEARCH_ROLE,
    ) as session:
        yield session


class FeatureBuildRefused(PermissionError):
    """A scheduled Feature View build cannot sign in as the view's owner.

    The message is safe to record on the run: it names what is missing, never
    a credential or an engine error's text.
    """


def feature_build_session(view: dict[str, Any]) -> Any:
    """A gateway session for a scheduled build of ``view``, as its owner (W5 R7).

    The task worker's account acts as the view's owner under the role the view
    records, for ``feature_view:<view uuid>``. The gateway checks the
    ``IMPERSONATE`` grant on the owner, fixes the role and admits only this
    view's build statements. A view that records no owner role is refused,
    never built under the owner's default role.
    """
    from app.core.config import settings
    from app.sql_frontend.engine import current_engine
    from app.sql_frontend.engine.assertion import TASK_WORKER_IMPERSONATION
    from app.sql_frontend.engine.port import ActingAs

    service, service_role = (
        settings.WORKER_IMPERSONATION_USER, settings.WORKER_IMPERSONATION_ROLE,
    )
    if not service or not service_role:
        raise FeatureBuildRefused("No task worker account is configured for scheduled runs.")
    owner, role, view_id = view.get("owner_name"), view.get("owner_role"), view.get("id")
    if not owner or not role or not view_id:
        raise FeatureBuildRefused("The Feature View records no owner role for scheduled runs.")
    acting = ActingAs(str(owner), str(role), f"feature_view:{str(view_id).lower()}")
    return current_engine().connect_as_service_principal(
        service, settings.WORKER_IMPERSONATION_PASSWORD,
        purpose=TASK_WORKER_IMPERSONATION, role=service_role, acting_as=acting,
    )


async def run(
    session: Any, sql: str, *, role: str, max_rows: int | None = None
) -> list[list[Any]]:
    """Run one statement on a gateway session under its role; its rows. An
    engine error raises."""
    from app.core.exceptions import StarRocksError

    result = await session.execute(sql, role=role, max_rows=max_rows)
    if result.error:
        raise StarRocksError(result.error)
    return [list(row) for row in result.rows]


def search_role() -> str:
    """The AI Search service's role."""
    from app.core.config import settings

    return settings.LAKESPACE_AI_SEARCH_ROLE


# ── caller SQL on the selected engine ───────────────────────────────


def engine_identifier(name: str) -> str:
    """A column name for the caller's query on the selected engine."""
    if on_gateway():
        return identifier(name)
    from app.modules.agents.semantic.expressions import quote_identifier

    return quote_identifier(name)


def engine_relation(name: str) -> str:
    """A relation name for the caller's query on the selected engine."""
    if on_gateway():
        return relation(name)
    from app.modules.agents.semantic.expressions import quote_source

    return quote_source(name)


def engine_literal(value: Any) -> str:
    """A string value for the caller's query on the selected engine. StarRocks
    reads it from base64, so no value is ever spliced into SQL text there."""
    if on_gateway():
        return string(value)
    import base64

    return f"FROM_BASE64('{base64.b64encode(str(value).encode()).decode()}')"


def engine_database(name: str) -> str | None:
    """The database to select for a query on ``name``. StarRocks names are
    ``database.table``; a gateway name is fully qualified as
    ``database.schema.table``, and a shorter one uses the session's default."""
    parts = name.split(".")
    if on_gateway():
        return parts[0] if len(parts) == 3 else None
    return parts[-2] if len(parts) >= 2 else None
