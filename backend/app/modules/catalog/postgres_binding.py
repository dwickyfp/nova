"""The gateway identity and source endpoint approved at credential entry."""

from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from app.core.metadata_schema import metadata_database
from app.modules.access_control.security_context import SecurityContext

from . import legacy_connections
from .sources.base import Endpoint


@dataclass(frozen=True, slots=True)
class PostgresBinding:
    connection_id: UUID
    endpoint_revision: int
    host: str
    port: int
    database: str

    @classmethod
    def for_endpoint(
        cls,
        connection_id: str,
        endpoint_revision: int,
        endpoint: Endpoint,
    ) -> PostgresBinding:
        if (
            not endpoint.database
            or endpoint.database.casefold() == metadata_database()
            or endpoint_revision < 1
            or not 1 <= endpoint.port <= 65535
        ):
            raise ValueError("Invalid PostgreSQL connection binding")
        return cls(
            UUID(connection_id),
            endpoint_revision,
            endpoint.host.lower(),
            endpoint.port,
            endpoint.database,
        )


#: The gateway's error code for an object the caller's role cannot see.
_NOT_FOUND = "LAKESPACE_OBJECT_NOT_FOUND"


async def gateway_connection_exists(name: str, identity: SecurityContext) -> bool | None:
    """Whether the caller's role sees gateway connection ``name``.

    ``None`` when the gateway gave no clear answer. A create uses this to know
    whether it made the gateway connection itself, and so may remove it again.
    """
    from app.core.exceptions import StarRocksError
    from app.sql_frontend.engine import current_engine

    from .errors import safe_catalog_name

    identifier = safe_catalog_name(name).replace('"', '""')
    try:
        async with current_engine().connect_as_caller(
            identity.principal, "", identity=identity
        ) as session:
            result = await session.execute(
                f'DESCRIBE CONNECTION "{identifier}"', role=identity.active_role
            )
    except StarRocksError as exc:
        return False if (exc.engine_error or {}).get("code") == _NOT_FOUND else None
    if getattr(result, "error", None):
        engine_error = getattr(result, "engine_error", None) or {}
        return False if engine_error.get("code") == _NOT_FOUND else None
    return True


async def gateway_binding(
    name: str, identity: SecurityContext, expected: Endpoint
) -> PostgresBinding | None:
    """Capture the engine object an administrator is entering credentials for."""
    from app.core.exceptions import StarRocksError
    from app.sql_frontend.engine import current_engine

    from .errors import CatalogError, safe_catalog_name
    from .sources import parse_endpoint

    engine = current_engine()
    identifier = safe_catalog_name(name).replace('"', '""')
    try:
        async with engine.connect_as_caller(
            identity.principal, "", identity=identity
        ) as session:
            result = await session.execute(
                f'DESCRIBE CONNECTION "{identifier}"', role=identity.active_role
            )
    except StarRocksError as exc:
        raise CatalogError(
            f"The gateway could not verify the PostgreSQL connection: {exc.message}"
        ) from None
    if getattr(result, "error", None):
        raise CatalogError("The gateway could not verify the PostgreSQL connection")
    try:
        props = {row[0]: row[1] for row in result.rows}
        if props["type"] != "POSTGRES" or legacy_connections.managed_name(props["secret"]) != name:
            raise ValueError
        endpoint = parse_endpoint("postgres", props["endpoint"])
        bound = PostgresBinding.for_endpoint(
            props["object_id"], int(props["endpoint_revision"]), endpoint
        )
        if bound != PostgresBinding.for_endpoint(
            str(bound.connection_id), bound.endpoint_revision, expected
        ):
            raise ValueError
    except (ValueError, TypeError, KeyError, IndexError, CatalogError):
        raise CatalogError(
            "The gateway connection does not match the saved PostgreSQL endpoint"
        ) from None
    return bound
