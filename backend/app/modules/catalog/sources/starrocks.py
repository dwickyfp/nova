"""Another StarRocks cluster as a LakeSpace Catalog source.

The built-in engine is ``default_catalog`` and is registered at bootstrap; this
source is for a *different* StarRocks cluster, read through the MySQL protocol
on its FE query port. The engine's JDBC catalog uses the MariaDB driver for it,
the same driver class the FE swaps in for any MySQL-protocol source.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import ClassVar

from .base import (
    MATERIALIZED_VIEW,
    TABLE,
    VIEW,
    CatalogSource,
    Columns,
    Credentials,
    Endpoint,
    JdbcDriver,
    ObjectKind,
    ObjectKinds,
)


class StarRocksSource(CatalogSource):
    connector_type = "starrocks"
    label = "StarRocks"
    driver = JdbcDriver("mariadb-java-client-3.3.2.jar", "org.mariadb.jdbc.Driver")
    jdbc_scheme = "mariadb"
    system_schemas: ClassVar[frozenset[str]] = frozenset(
        {"_statistics_", "information_schema", "sys"}
    )
    default_port = 9030
    endpoint_format = "host[:port]"

    async def _rows(
        self, endpoint: Endpoint, credentials: Credentials, statements: list[tuple[str, list]]
    ) -> list[list[tuple]]:
        """Each statement's rows, on one connection to the other cluster."""
        import asyncmy

        from app import mysql_driver_guard  # noqa: F401 - refuse mapping parameters

        connection = await asyncmy.connect(
            host=endpoint.direct_host,
            port=endpoint.port,
            user=credentials.username,
            password=credentials.password,
            connect_timeout=self.connect_timeout,
        )
        results: list[list[tuple]] = []
        try:
            async with connection.cursor() as cursor:
                for sql, params in statements:
                    await cursor.execute(sql, params or None)
                    results.append(list(await cursor.fetchall()))
        finally:
            connection.close()
        return results

    async def read_databases(self, endpoint: Endpoint, credentials: Credentials) -> list[str]:
        (rows,) = await self._rows(endpoint, credentials, [("SHOW DATABASES", [])])
        return [str(row[0]) for row in rows]

    async def read_columns(
        self, endpoint: Endpoint, credentials: Credentials, databases: Sequence[str]
    ) -> Columns:
        if not databases:
            return {}
        placeholders = ", ".join(["%s"] * len(databases))
        (rows,) = await self._rows(endpoint, credentials, [(
            "SELECT TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION, COLUMN_NAME, COLUMN_TYPE, "
            "IS_NULLABLE, COLUMN_COMMENT FROM information_schema.columns "
            f"WHERE TABLE_SCHEMA IN ({placeholders}) "
            "ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION",
            list(databases),
        )])
        columns: Columns = {}
        for schema, table, ordinal, name, data_type, nullable, comment in rows:
            columns.setdefault((str(schema), str(table)), []).append({
                "ordinal": int(ordinal), "column_name": str(name), "data_type": data_type,
                "is_nullable": str(nullable).upper() == "YES", "column_comment": comment or None,
            })
        return columns

    async def read_objects(
        self, endpoint: Endpoint, credentials: Credentials, databases: Sequence[str]
    ) -> ObjectKinds:
        if not databases:
            return {}
        placeholders = ", ".join(["%s"] * len(databases))
        tables, views = await self._rows(endpoint, credentials, [
            ("SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM information_schema.tables "
             f"WHERE TABLE_SCHEMA IN ({placeholders})", list(databases)),
            ("SELECT TABLE_SCHEMA, TABLE_NAME FROM information_schema.materialized_views "
             f"WHERE TABLE_SCHEMA IN ({placeholders})", list(databases)),
        ])
        mvs = {(str(schema), str(name)) for schema, name in views}
        kinds: ObjectKinds = {}
        for schema, name, table_type in tables:
            key = (str(schema), str(name))
            if key in mvs:
                kinds[key] = ObjectKind(MATERIALIZED_VIEW, "Materialized view")
            elif "VIEW" in str(table_type or "").upper():
                kinds[key] = ObjectKind(VIEW, "View")
            else:
                kinds[key] = ObjectKind(TABLE, "Table")
        return kinds
