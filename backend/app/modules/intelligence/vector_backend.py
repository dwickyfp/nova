"""The engine boundary of LakeSpace AI Search projections.

A projection is one table per index version: the source key, the indexed
content, its metadata, the embedding and the content hash of each source row.
``vector_backend`` serves it on the selected engine:

- StarRocks (until W5): ``_NOVA_AI_SEARCH`` on the administrative connection,
  with HNSW vector and GIN full-text indexes.
- The LakeSpace gateway (``LAKESPACE_ENGINE=nova``): an Iceberg v3 table in
  the AI Search schema of the configured gateway database, built and read by
  the AI Search service principal under its own role
  (:mod:`app.modules.intelligence.gateway_store`). Ranking is exact:
  ``VECTOR_COSINE_SIMILARITY`` or ``VECTOR_L2_DISTANCE`` for semantic search
  and whole-word ``REGEXP_LIKE`` for lexical search.
"""

from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass
from typing import Any, Literal

from app.modules.intelligence import gateway_store


def _admin():
    """Engine administration for this module (system_metadata)."""
    from app.sql_frontend.engine import current_engine

    return current_engine().admin("system_metadata")


_INDEX_ID = re.compile(r"^[0-9a-f]{32}$")
_DATABASE = "_NOVA_AI_SEARCH"
#: Lexical search matches at most this many distinct words of a query.
_MAX_TERMS = 32


class VectorBackendError(ValueError):
    """A requested vector configuration is unsupported or unavailable."""


@dataclass(frozen=True)
class SearchProjection:
    index_id: str
    version: int
    dimensions: int
    metric: Literal["cosine", "l2"]
    lexical_only: bool = False
    #: The index's filter columns, in definition order. The gateway projection
    #: stores each one's value as text in ``filter_<position>``.
    filter_columns: tuple[str, ...] = ()

    def __post_init__(self) -> None:
        if self.metric not in {"cosine", "l2"}:
            raise VectorBackendError("Unsupported vector metric")

    def _compact(self) -> str:
        compact = self.index_id.replace("-", "").lower()
        if not _INDEX_ID.fullmatch(compact) or self.version < 1:
            raise VectorBackendError("Invalid search projection identity")
        return compact

    def table(self) -> str:
        """The StarRocks projection table."""
        return f"`{_DATABASE}`.`IDX_{self._compact()}_V{self.version}`"

    def gateway_table(self) -> str:
        """The gateway projection table in the configured database."""
        return gateway_store.table(
            gateway_store.SEARCH_SCHEMA, f"idx_{self._compact()}_v{self.version}"
        )


@dataclass(frozen=True)
class ProjectionRow:
    """One source row as the projection stores it."""

    source_key: str
    content: str
    metadata: dict[str, Any]
    content_hash: str
    model_id: str | None
    model_revision: str | None
    #: A newly computed embedding, or ``None`` for a lexical-only index.
    vector: list[float] | None = None
    #: The row's embedding is copied from the previous version: the content
    #: hash and the embedding model are unchanged.
    reuse: bool = False
    #: The previous version's embedding of a reused row, when the engine
    #: returned it (the gateway); StarRocks copies it inside the engine.
    previous_vector: list[float] | None = None


def filter_value(value: Any) -> str:
    """A filter value as text, as both projections compare it."""
    return str(value).lower() if isinstance(value, bool) else str(value)


def _check_vector(projection: SearchProjection, vector: list[float], top_k: int) -> None:
    if projection.lexical_only:
        raise VectorBackendError("This search projection has no vector index")
    if len(vector) != projection.dimensions or not 1 <= top_k <= 1000:
        raise VectorBackendError("Query vector dimensions or top_k are invalid")
    if any(
        isinstance(value, bool)
        or not isinstance(value, (int, float))
        or not math.isfinite(value)
        for value in vector
    ):
        raise VectorBackendError("Query vector contains invalid values")


def _quote_columns(columns: list[str] | tuple[str, ...]) -> str:
    from app.modules.agents.semantic.expressions import quote_identifier

    return ",".join(quote_identifier(column) for column in columns)


class StarRocksVectorBackend:
    """Create isolated version tables and query them through StarRocks indexes."""

    async def health(self) -> dict[str, bool]:
        async def enabled(name: str) -> bool:
            result = await _admin().execute(f'ADMIN SHOW FRONTEND CONFIG LIKE "{name}"')
            return bool(result["rows"]) and str(result["rows"][0][2]).lower() == "true"

        return {
            "vector": await enabled("enable_experimental_vector"),
            "full_text": await enabled("enable_experimental_gin"),
        }

    async def create_index(self, projection: SearchProjection) -> None:
        if not projection.lexical_only and not 1 <= projection.dimensions <= 4096:
            raise VectorBackendError("Embedding dimensions must be between 1 and 4096")
        table = projection.table()
        capabilities = await self.health()
        if not capabilities["full_text"] or (
            not projection.lexical_only and not capabilities["vector"]
        ):
            raise VectorBackendError(
                "Required StarRocks vector and full-text indexing must be enabled "
                "on a shared-nothing cluster"
            )
        metric = "cosine_similarity" if projection.metric == "cosine" else "l2_distance"
        vector_index = (
            ""
            if projection.lexical_only
            else "INDEX idx_vector (embedding) USING VECTOR ("
            '"index_type"="hnsw", '
            f'"metric_type"="{metric}", "dim"="{projection.dimensions}", "M"="16"), '
        )
        embedding_column = (
            "embedding ARRAY<FLOAT>, "
            if projection.lexical_only
            else "embedding ARRAY<FLOAT> NOT NULL, "
        )
        await _admin().execute(f"CREATE DATABASE IF NOT EXISTS `{_DATABASE}`")
        try:
            await _admin().execute(
                f"CREATE TABLE {table} ("
                "source_key VARCHAR(512) NOT NULL, content STRING NOT NULL, metadata JSON, "
                f"{embedding_column}content_hash VARCHAR(64) NOT NULL, "
                "model_id VARCHAR(64), model_revision VARCHAR(128), "
                "indexed_at DATETIME NOT NULL, "
                f"{vector_index}"
                'INDEX idx_content (content) USING GIN ("parser"="english", '
                '"imp_lib"="builtin")) '
                "DUPLICATE KEY(source_key) DISTRIBUTED BY HASH(source_key) BUCKETS 1 "
                'PROPERTIES("replication_num"="1")'
            )
        except Exception as exc:
            raise VectorBackendError(
                "StarRocks could not create the requested search projection"
            ) from exc

    async def drop_index(self, projection: SearchProjection) -> None:
        # StarRocks rejects DROP TABLE IF EXISTS in a database that does not
        # exist yet, which failed the very first index build on a new cluster.
        await _admin().execute(f"CREATE DATABASE IF NOT EXISTS `{_DATABASE}`")
        await _admin().execute(f"DROP TABLE IF EXISTS {projection.table()}")

    async def read_source(
        self, source: str, columns: list[str], keys: list[str], offset: int, limit: int
    ) -> list[list[Any]]:
        """One page of the index source, in key order."""
        from app.modules.agents.semantic.expressions import quote_source

        result = await _admin().execute(
            f"SELECT {_quote_columns(columns)} FROM {quote_source(source)} "
            f"ORDER BY {_quote_columns(keys)} LIMIT {int(offset)},{int(limit)}"
        )
        return [list(row) for row in result["rows"]]

    async def previous(
        self, projection: SearchProjection, source_keys: list[str]
    ) -> dict[str, tuple[str, list[float] | None]]:
        """The content hash of each key in a previous version; the embedding
        stays in the engine and is copied by :meth:`write`."""
        marks = ",".join("%s" for _ in source_keys)
        result = await _admin().execute(
            f"SELECT source_key,content_hash FROM {projection.table()} "
            f"WHERE source_key IN ({marks})",
            source_keys,
        )
        return {item[0]: (item[1], None) for item in result["rows"]}

    async def write(
        self,
        projection: SearchProjection,
        previous: SearchProjection | None,
        rows: list[ProjectionRow],
    ) -> None:
        table = projection.table()
        for row in rows:
            metadata = json.dumps(row.metadata, default=str)
            if row.reuse and previous is not None:
                await _admin().execute(
                    f"INSERT INTO {table} "
                    "(source_key,content,metadata,embedding,content_hash,model_id,"
                    "model_revision,indexed_at) SELECT %s,%s,parse_json(%s),"
                    f"embedding,%s,%s,%s,NOW() FROM {previous.table()} "
                    "WHERE source_key=%s AND content_hash=%s LIMIT 1",
                    [
                        row.source_key,
                        row.content,
                        metadata,
                        row.content_hash,
                        row.model_id,
                        row.model_revision,
                        row.source_key,
                        row.content_hash,
                    ],
                )
                continue
            literal = (
                "NULL"
                if row.vector is None
                else "[" + ",".join(str(x) for x in row.vector) + "]"
            )
            await _admin().execute(
                f"INSERT INTO {table} "
                "(source_key,content,metadata,embedding,content_hash,model_id,"
                "model_revision,indexed_at) VALUES "
                f"(%s,%s,parse_json(%s),{literal},%s,%s,%s,NOW())",
                [
                    row.source_key,
                    row.content,
                    metadata,
                    row.content_hash,
                    row.model_id,
                    row.model_revision,
                ],
            )

    @staticmethod
    def _filters(filters: dict[str, str]) -> tuple[str, list[str]]:
        clauses = [
            f"get_json_string(CAST(metadata AS VARCHAR), '$.{key}') = %s"
            for key in sorted(filters)
        ]
        return " AND ".join(clauses), [filters[key] for key in sorted(filters)]

    async def lexical(
        self, projection: SearchProjection, query: str, filters: dict[str, str], limit: int
    ) -> list[list[Any]]:
        filter_sql, params = self._filters(filters)
        clause = "content MATCH_ANY %s" + (f" AND {filter_sql}" if filter_sql else "")
        result = await _admin().execute(
            f"SELECT source_key,content,metadata FROM {projection.table()} "
            f"WHERE {clause} ORDER BY source_key LIMIT {int(limit)}",
            [query, *params],
        )
        return [list(row) for row in result["rows"]]

    async def semantic(
        self,
        projection: SearchProjection,
        vector: list[float],
        filters: dict[str, str],
        limit: int,
    ) -> list[list[Any]]:
        sql = self.vector_sql(projection, vector, limit)
        filter_sql, params = self._filters(filters)
        if filter_sql:
            sql = sql.replace(" ORDER BY ", f" WHERE {filter_sql} ORDER BY ", 1)
        result = await _admin().execute(sql, params)
        return [list(row) for row in result["rows"]]

    @staticmethod
    def vector_sql(projection: SearchProjection, vector: list[float], top_k: int) -> str:
        _check_vector(projection, vector, top_k)
        values = ",".join(str(float(value)) for value in vector)
        function = (
            "approx_cosine_similarity" if projection.metric == "cosine" else "approx_l2_distance"
        )
        direction = "DESC" if projection.metric == "cosine" else "ASC"
        distance = f"{function}(embedding, [{values}])"
        return (
            f"SELECT source_key, content, metadata, {distance} AS score "
            f"FROM {projection.table()} ORDER BY {distance} {direction} LIMIT {top_k}"
        )

    async def search(self, projection: SearchProjection, vector: list[float], top_k: int) -> dict:
        return await _admin().execute(self.vector_sql(projection, vector, top_k))

    async def explain(self, projection: SearchProjection, vector: list[float], top_k: int) -> dict:
        return await _admin().execute("EXPLAIN " + self.vector_sql(projection, vector, top_k))


class GatewayVectorBackend:
    """Projections as Iceberg v3 tables of the AI Search service on the gateway."""

    async def health(self) -> dict[str, bool]:
        # Exact ranking needs no engine flag: the functions are always served.
        return {"vector": True, "full_text": True}

    @staticmethod
    async def _run(sql: str, *, max_rows: int | None = None) -> list[list[Any]]:
        async with gateway_store.search_session() as session:
            return await gateway_store.run(
                session, sql, role=gateway_store.search_role(), max_rows=max_rows
            )

    @staticmethod
    def _columns(projection: SearchProjection) -> list[str]:
        return [
            "source_key", "content", "metadata", "embedding", "content_hash", "model_id",
            "model_revision", "indexed_at",
            *(f"filter_{position}" for position in range(len(projection.filter_columns))),
        ]

    async def create_index(self, projection: SearchProjection) -> None:
        if not projection.lexical_only and not 1 <= projection.dimensions <= 4096:
            raise VectorBackendError("Embedding dimensions must be between 1 and 4096")
        embedding = "ARRAY(DOUBLE)" if projection.lexical_only else "ARRAY(DOUBLE) NOT NULL"
        filters = "".join(
            f', "filter_{position}" VARCHAR'
            for position in range(len(projection.filter_columns))
        )
        try:
            async with gateway_store.search_session() as session:
                role = gateway_store.search_role()
                await gateway_store.run(
                    session,
                    "CREATE SCHEMA IF NOT EXISTS "
                    + gateway_store.schema(gateway_store.SEARCH_SCHEMA),
                    role=role,
                )
                await gateway_store.run(
                    session,
                    f"CREATE TABLE {projection.gateway_table()} ("
                    '"source_key" VARCHAR NOT NULL, "content" VARCHAR NOT NULL, '
                    f'"metadata" VARCHAR, "embedding" {embedding}, '
                    '"content_hash" VARCHAR NOT NULL, "model_id" VARCHAR, '
                    '"model_revision" VARCHAR, "indexed_at" TIMESTAMPTZ NOT NULL'
                    f"{filters})",
                    role=role,
                )
        except Exception as exc:
            raise VectorBackendError(
                "The engine could not create the requested search projection"
            ) from exc

    async def drop_index(self, projection: SearchProjection) -> None:
        async with gateway_store.search_session() as session:
            role = gateway_store.search_role()
            # The schema exists before the first projection is dropped.
            await gateway_store.run(
                session,
                "CREATE SCHEMA IF NOT EXISTS " + gateway_store.schema(gateway_store.SEARCH_SCHEMA),
                role=role,
            )
            await gateway_store.run(
                session, f"DROP TABLE IF EXISTS {projection.gateway_table()}", role=role
            )

    async def read_source(
        self, source: str, columns: list[str], keys: list[str], offset: int, limit: int
    ) -> list[list[Any]]:
        """One page of the index source in key order, read by the AI Search service."""
        select = ",".join(gateway_store.identifier(column) for column in columns)
        ordering = ",".join(gateway_store.identifier(column) for column in keys)
        return await self._run(
            f"SELECT {select} FROM {gateway_store.relation(source)} "
            f"ORDER BY {ordering} LIMIT {int(limit)} OFFSET {int(offset)}",
            max_rows=int(limit),
        )

    async def previous(
        self, projection: SearchProjection, source_keys: list[str]
    ) -> dict[str, tuple[str, list[float] | None]]:
        """The content hash and embedding of each key in a previous version."""
        if not source_keys:
            return {}
        keys = ",".join(gateway_store.string(key) for key in source_keys)
        rows = await self._run(
            'SELECT "source_key","content_hash","embedding" '
            f'FROM {projection.gateway_table()} WHERE "source_key" IN ({keys})'
        )
        return {
            row[0]: (row[1], [float(value) for value in row[2]] if row[2] is not None else None)
            for row in rows
        }

    async def write(
        self,
        projection: SearchProjection,
        previous: SearchProjection | None,
        rows: list[ProjectionRow],
    ) -> None:
        """Insert one batch of rows in one statement (one table commit)."""
        del previous  # the embedding of a reused row was read by previous()
        if not rows:
            return
        values = []
        for row in rows:
            embedding = row.previous_vector if row.reuse else row.vector
            if embedding is None and not projection.lexical_only:
                raise VectorBackendError("A search projection row has no embedding")
            filters = [
                "NULL" if row.metadata.get(column) is None
                else gateway_store.string(filter_value(row.metadata[column]))
                for column in projection.filter_columns
            ]
            values.append(
                "("
                + ",".join([
                    gateway_store.string(row.source_key),
                    gateway_store.string(row.content),
                    gateway_store.string(json.dumps(row.metadata, default=str)),
                    "NULL" if embedding is None else gateway_store.vector(embedding),
                    gateway_store.string(row.content_hash),
                    "NULL" if row.model_id is None else gateway_store.string(row.model_id),
                    "NULL" if row.model_revision is None
                    else gateway_store.string(row.model_revision),
                    "CURRENT_TIMESTAMP",
                    *filters,
                ])
                + ")"
            )
        columns = ",".join(f'"{column}"' for column in self._columns(projection))
        await self._run(
            f"INSERT INTO {projection.gateway_table()} ({columns}) VALUES " + ",".join(values)
        )

    @staticmethod
    def _filters(projection: SearchProjection, filters: dict[str, str]) -> str:
        clauses = []
        for key in sorted(filters):
            if key not in projection.filter_columns:
                raise VectorBackendError("Filter is not declared on this search index")
            position = projection.filter_columns.index(key)
            clauses.append(f'"filter_{position}" = {gateway_store.string(filters[key])}')
        return " AND ".join(clauses)

    @staticmethod
    def lexical_pattern(query: str) -> str | None:
        """A whole-word, any-word pattern of the query's words; ``None`` without any."""
        terms = list(dict.fromkeys(re.findall(r"\w+", query.lower())))[:_MAX_TERMS]
        if not terms:
            return None
        return r"\b(" + "|".join(terms) + r")\b"

    async def lexical(
        self, projection: SearchProjection, query: str, filters: dict[str, str], limit: int
    ) -> list[list[Any]]:
        pattern = self.lexical_pattern(query)
        if pattern is None:
            return []
        clause = f"REGEXP_LIKE(\"content\", {gateway_store.string(pattern)}, 'i')"
        filter_sql = self._filters(projection, filters)
        if filter_sql:
            clause += f" AND {filter_sql}"
        return await self._run(
            f'SELECT "source_key","content","metadata" FROM {projection.gateway_table()} '
            f'WHERE {clause} ORDER BY "source_key" LIMIT {int(limit)}',
            max_rows=int(limit),
        )

    def vector_sql(
        self,
        projection: SearchProjection,
        vector: list[float],
        top_k: int,
        filters: dict[str, str] | None = None,
    ) -> str:
        _check_vector(projection, vector, top_k)
        function = (
            "VECTOR_COSINE_SIMILARITY" if projection.metric == "cosine" else "VECTOR_L2_DISTANCE"
        )
        direction = "DESC" if projection.metric == "cosine" else "ASC"
        score = f'{function}("embedding", {gateway_store.vector(vector)})'
        filter_sql = self._filters(projection, filters or {})
        where = f" WHERE {filter_sql}" if filter_sql else ""
        return (
            f'SELECT "source_key","content","metadata",{score} AS "score" '
            f'FROM {projection.gateway_table()}{where} ORDER BY "score" {direction} '
            f"LIMIT {int(top_k)}"
        )

    async def semantic(
        self,
        projection: SearchProjection,
        vector: list[float],
        filters: dict[str, str],
        limit: int,
    ) -> list[list[Any]]:
        return await self._run(
            self.vector_sql(projection, vector, limit, filters), max_rows=int(limit)
        )

    async def search(self, projection: SearchProjection, vector: list[float], top_k: int) -> dict:
        rows = await self.semantic(projection, vector, {}, top_k)
        return {"columns": ["source_key", "content", "metadata", "score"], "rows": rows}

    async def explain(self, projection: SearchProjection, vector: list[float], top_k: int) -> dict:
        rows = await self._run("EXPLAIN " + self.vector_sql(projection, vector, top_k))
        return {"rows": rows}


class EngineVectorBackend:
    """The projection boundary of the selected engine (``current_engine()``)."""

    def __init__(self) -> None:
        self.starrocks = StarRocksVectorBackend()
        self.gateway = GatewayVectorBackend()

    def _selected(self) -> StarRocksVectorBackend | GatewayVectorBackend:
        return self.gateway if gateway_store.on_gateway() else self.starrocks

    async def health(self) -> dict[str, bool]:
        return await self._selected().health()

    async def create_index(self, projection: SearchProjection) -> None:
        await self._selected().create_index(projection)

    async def drop_index(self, projection: SearchProjection) -> None:
        await self._selected().drop_index(projection)

    async def read_source(
        self, source: str, columns: list[str], keys: list[str], offset: int, limit: int
    ) -> list[list[Any]]:
        return await self._selected().read_source(source, columns, keys, offset, limit)

    async def previous(
        self, projection: SearchProjection, source_keys: list[str]
    ) -> dict[str, tuple[str, list[float] | None]]:
        return await self._selected().previous(projection, source_keys)

    async def write(
        self,
        projection: SearchProjection,
        previous: SearchProjection | None,
        rows: list[ProjectionRow],
    ) -> None:
        await self._selected().write(projection, previous, rows)

    async def lexical(
        self, projection: SearchProjection, query: str, filters: dict[str, str], limit: int
    ) -> list[list[Any]]:
        return await self._selected().lexical(projection, query, filters, limit)

    async def semantic(
        self,
        projection: SearchProjection,
        vector: list[float],
        filters: dict[str, str],
        limit: int,
    ) -> list[list[Any]]:
        return await self._selected().semantic(projection, vector, filters, limit)

    async def search(self, projection: SearchProjection, vector: list[float], top_k: int) -> dict:
        return await self._selected().search(projection, vector, top_k)

    async def explain(self, projection: SearchProjection, vector: list[float], top_k: int) -> dict:
        return await self._selected().explain(projection, vector, top_k)


vector_backend = EngineVectorBackend()
