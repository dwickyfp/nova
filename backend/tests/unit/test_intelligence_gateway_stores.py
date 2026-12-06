"""The intelligence derived stores on the LakeSpace gateway (W5 R1).

Feature View tables are written in the caller's own gateway session and AI
Search projections by the AI Search service principal under its own role.
Neither reaches the StarRocks administrative connection on the gateway, and
StarRocks keeps ``_NOVA_FEATURES`` and ``_NOVA_AI_SEARCH`` until W5.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from types import SimpleNamespace

import pytest

from app.core.config import settings
from app.modules.intelligence import feature_store, gateway_store, search, vector_backend
from app.modules.intelligence.vector_backend import (
    GatewayVectorBackend,
    ProjectionRow,
    SearchProjection,
    VectorBackendError,
)
from app.sql_frontend.engine.assertion import AssertionRefused, sign_assertion

INDEX = "93b5079d-7fc1-4553-8fa9-189d0a6edbc1"
VIEW = "0f8fad5b-d9cb-469f-a165-70867728950e"
USER = {"username": "alice", "active_role": "ANALYST", "session_id": "s-1",
        "encrypted_password": "never-read"}


class _Session:
    """A gateway session that records each statement and its role."""

    def __init__(self, answers: dict[str, list[list]] | None = None) -> None:
        self.statements: list[tuple[str, str]] = []
        self.answers = answers or {}

    async def execute(self, sql, *, role, max_rows=None):
        self.statements.append((sql, role))
        rows = next((rows for prefix, rows in self.answers.items() if sql.startswith(prefix)), [])
        return SimpleNamespace(error=None, columns=[], rows=rows)


class _Engine:
    """The gateway engine: records who signed in; no administrative connection."""

    name = "nova"

    def __init__(self, session: _Session) -> None:
        self.session = session
        self.callers: list[tuple] = []
        self.services: list[tuple] = []

    def connect_as_caller(self, username, password, *, database=None, identity=None):
        @asynccontextmanager
        async def opened():
            self.callers.append((username, password, identity.active_role))
            yield self.session

        return opened()

    def connect_as_service_principal(self, principal, password, *, purpose, role=None,
                                     acting_as=None):
        @asynccontextmanager
        async def opened():
            self.services.append((principal, password, purpose, role, acting_as))
            yield self.session

        return opened()

    def admin(self, purpose):
        raise AssertionError(f"the gateway path used the administrative connection ({purpose})")


@pytest.fixture
def gateway(monkeypatch):
    session = _Session()
    engine = _Engine(session)
    monkeypatch.setattr("app.sql_frontend.engine.current_engine", lambda: engine)
    monkeypatch.setattr(settings, "LAKESPACE_ENGINE_DATABASE", "lake")
    def actor(user):
        return SimpleNamespace(principal=user["username"], active_role=user["active_role"])

    monkeypatch.setattr("app.modules.intelligence.metadata_repository.user_actor", actor)
    monkeypatch.setattr(feature_store, "user_actor", actor)
    return engine


# ── names and literals ──────────────────────────────────────────────


def test_names_are_folded_and_quoted_and_odd_names_are_refused() -> None:
    assert gateway_store.identifier("Order") == '"order"'
    assert gateway_store.identifier("`amount`") == '"amount"'
    assert gateway_store.relation("Sales.Public.Orders") == '"sales"."public"."orders"'
    for bad in ('a"b', "a b", "1a", "", "a;drop"):
        with pytest.raises(gateway_store.GatewayStoreError):
            gateway_store.identifier(bad)
    with pytest.raises(gateway_store.GatewayStoreError):
        gateway_store.relation("a.b.c.d")


def test_values_are_literals_and_vectors_hold_finite_numbers_only() -> None:
    assert gateway_store.string("it's") == "'it''s'"
    with pytest.raises(gateway_store.GatewayStoreError):
        gateway_store.string("a\x00b")
    assert gateway_store.vector([1, 0.5]) == "CAST(ARRAY_CONSTRUCT(1.0, 0.5) AS ARRAY(DOUBLE))"
    for bad in ([float("nan")], [float("inf")], [True], ["1"], []):
        with pytest.raises(gateway_store.GatewayStoreError):
            gateway_store.vector(bad)


def test_the_ai_search_purpose_signs_a_service_assertion() -> None:
    from tests.unit.test_identity_assertion import NOW, _decode, _key

    token = sign_assertion(
        _key(), principal="svc_ai_search", role="ai_search", security_context_version=1,
        session="search", kind="service", purpose="ai_search", now=NOW,
    )
    assert _decode(token.split(".")[1])["purpose"] == "ai_search"
    with pytest.raises(AssertionRefused):
        sign_assertion(
            _key(), principal="alice", role="analyst", security_context_version=1,
            session="s", kind="user", purpose="ai_search", now=NOW,
        )


# ── Feature View tables ────────────────────────────────────────────


def test_a_feature_table_is_named_in_the_engine_database(gateway) -> None:
    assert feature_store.FeatureStoreService._physical(VIEW, 2) == (
        '"lake"."lakespace_features"."fv_0f8fad5bd9cb469fa16570867728950e_v2"'
    )


async def test_a_feature_table_is_created_in_the_callers_session(gateway) -> None:
    gateway.session.answers = {"SELECT COUNT(*)": [[42, 40]]}
    relation = feature_store.FeatureStoreService._physical(VIEW, 1)
    counts = await feature_store.FeatureStoreService._materialize_on_gateway(
        relation, ["Customer_Id", "event_at", "spend"], ["spend"], "sales.public.Orders", USER
    )
    # The row count, then each feature column's non-null count (frame 19a).
    assert counts == [42, 40]
    assert gateway.callers == [("alice", "", "ANALYST")]
    assert gateway.services == []
    assert gateway.session.statements == [
        ('CREATE SCHEMA IF NOT EXISTS "lake"."lakespace_features"', "ANALYST"),
        (f"DROP TABLE IF EXISTS {relation}", "ANALYST"),
        (f'CREATE TABLE {relation} AS SELECT "customer_id","event_at","spend" '
         'FROM "sales"."public"."orders"', "ANALYST"),
        (f'SELECT COUNT(*),COUNT("spend") FROM {relation}', "ANALYST"),
    ]


async def test_a_feature_table_is_dropped_in_the_callers_session(gateway) -> None:
    relation = feature_store.FeatureStoreService._physical(VIEW, 3)
    await feature_store.FeatureStoreService._discard(relation, USER)
    assert gateway.session.statements == [(f"DROP TABLE IF EXISTS {relation}", "ANALYST")]
    assert gateway.callers == [("alice", "", "ANALYST")]


async def test_a_feature_lookup_reads_the_source_with_gateway_names_and_literals(
    gateway, monkeypatch
) -> None:
    assert feature_store._literal("o'neil") == "'o''neil'"
    assert gateway_store.engine_identifier("Customer_Id") == '"customer_id"'
    assert gateway_store.engine_relation("sales.public.orders") == (
        '"sales"."public"."orders"'
    )


def test_starrocks_keeps_its_names_and_base64_literals(monkeypatch) -> None:
    monkeypatch.setattr("app.sql_frontend.engine.current_engine",
                        lambda: SimpleNamespace(name="starrocks"))
    assert feature_store.FeatureStoreService._physical(VIEW, 1) == (
        "`_NOVA_FEATURES`.`FV_0f8fad5bd9cb469fa16570867728950e_V1`"
    )
    assert gateway_store.engine_literal("a") == "FROM_BASE64('YQ==')"
    assert gateway_store.engine_identifier("amount") == "`amount`"
    assert vector_backend.vector_backend._selected() is vector_backend.vector_backend.starrocks


# ── AI Search projections ──────────────────────────────────────────


PROJECTION = SearchProjection(INDEX, 2, 3, "cosine", filter_columns=("region", "active"))
TABLE = '"lake"."lakespace_ai_search"."idx_93b5079d7fc145538fa9189d0a6edbc1_v2"'


def test_the_projection_is_an_engine_table_of_the_search_schema(gateway) -> None:
    assert PROJECTION.gateway_table() == TABLE
    assert vector_backend.vector_backend._selected() is vector_backend.vector_backend.gateway


async def test_projections_are_built_by_the_ai_search_service_under_its_role(gateway) -> None:
    await vector_backend.vector_backend.create_index(PROJECTION)
    assert gateway.callers == []
    assert {entry[:4] for entry in gateway.services} == {
        ("svc_ai_search", "", "ai_search", "ai_search")
    }
    statements = gateway.session.statements
    assert statements[0] == ('CREATE SCHEMA IF NOT EXISTS "lake"."lakespace_ai_search"',
                             "ai_search")
    created = statements[1][0]
    assert created.startswith(f"CREATE TABLE {TABLE} (")
    assert '"embedding" ARRAY(DOUBLE) NOT NULL' in created
    assert '"indexed_at" TIMESTAMPTZ NOT NULL' in created
    assert created.endswith('"filter_0" VARCHAR, "filter_1" VARCHAR)')

    lexical = SearchProjection(INDEX, 1, 0, "cosine", lexical_only=True)
    gateway.session.statements.clear()
    await vector_backend.vector_backend.create_index(lexical)
    assert '"embedding" ARRAY(DOUBLE),' in gateway.session.statements[1][0]


async def test_a_failed_projection_create_is_a_backend_error(gateway, monkeypatch) -> None:
    async def refused(session, sql, *, role, max_rows=None):
        raise RuntimeError("LAKESPACE_PERMISSION_DENIED")

    monkeypatch.setattr(gateway_store, "run", refused)
    with pytest.raises(VectorBackendError, match="could not create"):
        await GatewayVectorBackend().create_index(PROJECTION)


async def test_a_batch_is_written_in_one_insert_with_reused_embeddings(gateway) -> None:
    rows = [
        ProjectionRow("[1]", "red shoes", {"region": "EU", "active": True}, "h1", "m", "r1",
                      vector=[1.0, 0.0, 0.0]),
        ProjectionRow("[2]", "it's blue", {"region": None, "active": False}, "h2", "m", "r1",
                      reuse=True, previous_vector=[0.0, 1.0, 0.0]),
    ]
    await GatewayVectorBackend().write(PROJECTION, None, rows)
    [(sql, role)] = gateway.session.statements
    assert role == "ai_search"
    assert sql.startswith(
        f'INSERT INTO {TABLE} ("source_key","content","metadata","embedding","content_hash",'
        '"model_id","model_revision","indexed_at","filter_0","filter_1") VALUES ('
    )
    assert "CAST(ARRAY_CONSTRUCT(1.0, 0.0, 0.0) AS ARRAY(DOUBLE))" in sql
    assert "CAST(ARRAY_CONSTRUCT(0.0, 1.0, 0.0) AS ARRAY(DOUBLE))" in sql
    assert "'it''s blue'" in sql
    assert "CURRENT_TIMESTAMP,'EU','true')" in sql
    assert "CURRENT_TIMESTAMP,NULL,'false')" in sql

    with pytest.raises(VectorBackendError, match="no embedding"):
        await GatewayVectorBackend().write(
            PROJECTION, None, [ProjectionRow("[3]", "x", {}, "h3", "m", "r1")])


async def test_previous_embeddings_and_hashes_come_back_by_key(gateway) -> None:
    gateway.session.answers = {"SELECT": [["[1]", "h1", [1, 0, 0]], ["[2]", "h2", None]]}
    found = await GatewayVectorBackend().previous(PROJECTION, ["[1]", "[2]"])
    assert found == {"[1]": ("h1", [1.0, 0.0, 0.0]), "[2]": ("h2", None)}
    [(sql, _)] = gateway.session.statements
    assert sql.endswith(f"""FROM {TABLE} WHERE "source_key" IN ('[1]','[2]')""")
    assert await GatewayVectorBackend().previous(PROJECTION, []) == {}


async def test_the_source_is_read_in_key_order_by_the_service(gateway) -> None:
    await vector_backend.vector_backend.read_source(
        "sales.public.docs", ["id", "body", "region"], ["id"], 64, 32)
    assert gateway.session.statements == [(
        'SELECT "id","body","region" FROM "sales"."public"."docs" ORDER BY "id" '
        "LIMIT 32 OFFSET 64", "ai_search")]
    assert gateway.services[0][2] == "ai_search"


async def test_lexical_search_matches_whole_words_with_declared_filters(gateway) -> None:
    assert GatewayVectorBackend.lexical_pattern("Red, red SHOES!") == r"\b(red|shoes)\b"
    assert GatewayVectorBackend.lexical_pattern("  ,;  ") is None
    await vector_backend.vector_backend.lexical(PROJECTION, "red shoes", {"region": "EU"}, 40)
    [(sql, _)] = gateway.session.statements
    assert sql == (
        f'SELECT "source_key","content","metadata" FROM {TABLE} '
        "WHERE REGEXP_LIKE(\"content\", '\\b(red|shoes)\\b', 'i') AND \"filter_0\" = 'EU' "
        'ORDER BY "source_key" LIMIT 40'
    )
    gateway.session.statements.clear()
    assert await vector_backend.vector_backend.lexical(PROJECTION, "!!", {}, 40) == []
    assert gateway.session.statements == []
    with pytest.raises(VectorBackendError):
        await vector_backend.vector_backend.lexical(PROJECTION, "red", {"secret": "x"}, 40)


async def test_semantic_search_ranks_by_the_metric(gateway) -> None:
    await vector_backend.vector_backend.semantic(PROJECTION, [1, 0, 0], {"active": "true"}, 8)
    [(sql, _)] = gateway.session.statements
    assert sql == (
        'SELECT "source_key","content","metadata",VECTOR_COSINE_SIMILARITY("embedding", '
        'CAST(ARRAY_CONSTRUCT(1.0, 0.0, 0.0) AS ARRAY(DOUBLE))) AS "score" '
        f'FROM {TABLE} WHERE "filter_1" = \'true\' ORDER BY "score" DESC LIMIT 8'
    )
    l2 = SearchProjection(INDEX, 2, 3, "l2")
    assert 'VECTOR_L2_DISTANCE("embedding"' in GatewayVectorBackend().vector_sql(l2, [1, 0, 0], 5)
    assert 'ORDER BY "score" ASC LIMIT 5' in GatewayVectorBackend().vector_sql(l2, [1, 0, 0], 5)
    for vector, top_k in [([1, 0], 5), ([float("nan"), 0, 0], 5), ([1, 0, 0], 0)]:
        with pytest.raises(VectorBackendError):
            GatewayVectorBackend().vector_sql(PROJECTION, vector, top_k)


async def test_a_dropped_projection_is_removed_by_the_service(gateway) -> None:
    await vector_backend.vector_backend.drop_index(PROJECTION)
    assert gateway.session.statements == [
        ('CREATE SCHEMA IF NOT EXISTS "lake"."lakespace_ai_search"', "ai_search"),
        (f"DROP TABLE IF EXISTS {TABLE}", "ai_search"),
    ]


def test_search_filters_are_declared_and_written_as_text() -> None:
    assert search._filters({"active": True, "region": "EU"}, ["region", "active"]) == {
        "active": "true", "region": "EU"}
    from fastapi import HTTPException

    with pytest.raises(HTTPException):
        search._filters({"secret": "x"}, ["region"])
    projection = search._projection(
        {"id": INDEX, "filter_columns": ["region"]},
        {"version": 1, "dimensions": 3, "metric": "cosine", "model_id": "m"},
    )
    assert projection.filter_columns == ("region",) and not projection.lexical_only


# ── training sets ──────────────────────────────────────────────────


async def test_a_training_set_runs_the_gateway_asof_query_as_the_caller(
    gateway, monkeypatch
) -> None:
    from unittest.mock import AsyncMock

    service = feature_store.FeatureStoreService()
    monkeypatch.setattr(service, "_authorized_group", AsyncMock(return_value=(
        {"entity_id": "customer"}, {"version": 1},
        [{"view_name": "spend", "version": 2}],
    )))
    monkeypatch.setattr(feature_store.entity_registry, "get", AsyncMock(
        return_value=SimpleNamespace(key_columns=["customer_id"])))
    monkeypatch.setattr(feature_store, "_source_access", AsyncMock(return_value=True))
    monkeypatch.setattr(service, "_view_version", AsyncMock(return_value={"definition": {
        "source_relation": "lake.sales.spend", "event_timestamp": "seen_at",
        "feature_columns": ["spend_7d"]}}))
    monkeypatch.setattr(feature_store, "_audit", AsyncMock())
    asked: list[dict] = []

    async def execute(**kwargs):
        asked.append(kwargs)
        return SimpleNamespace(error=None, columns=["a"], rows=[["2026-01-01", "2026-02-01"]])

    monkeypatch.setattr(feature_store.query_service, "execute", execute)

    class _Repo:
        async def record_training_set(self, record):
            self.record = record

    @asynccontextmanager
    async def metadata(actor):
        yield _Repo()

    monkeypatch.setattr(feature_store, "intelligence_metadata", metadata)
    body = feature_store.TrainingSetCreate(
        label_relation="lake.sales.labels", entity_keys=["customer_id"],
        event_timestamp="event_time", label_columns=["churned"], preview_rows=5,
    )
    result = await service.create_training_set("churn", body, USER)
    assert result["sql"] == (
        'SELECT l."customer_id" AS "customer_id", l."event_time" AS "event_time", '
        'l."churned" AS "churned", f1."spend_7d" AS "spend_7d" '
        'FROM "lake"."sales"."labels" AS l ASOF JOIN "lake"."sales"."spend" AS f1 '
        'MATCH_CONDITION (l."event_time" >= f1."seen_at") ON l."customer_id" = f1."customer_id"'
    )
    assert [call["sql"] for call in asked] == [
        'SELECT MIN("event_time"),MAX("event_time") FROM "lake"."sales"."labels"',
        result["sql"] + " LIMIT 5",
    ]
    # Each query runs as the caller under the active role, in the label's database.
    assert {(c["username"], c["role"], c["database"]) for c in asked} == {
        ("alice", "ANALYST", "lake")}
