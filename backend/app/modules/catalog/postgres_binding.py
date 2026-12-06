"""The gateway identity and source endpoint approved at credential entry."""

from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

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
        cls, connection_id: str, endpoint_revision: int, endpoint: Endpoint,
    ) -> PostgresBinding:
        if not endpoint.database or endpoint_revision < 1 or not 1 <= endpoint.port <= 65535:
            raise ValueError("Invalid PostgreSQL connection binding")
        return cls(UUID(connection_id), endpoint_revision, endpoint.host.lower(),
                   endpoint.port, endpoint.database)
