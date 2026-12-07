"""The Intelligence derived stores on a writable gateway (W5 R1).

On LakeSpace a Feature View version is an Iceberg table the caller creates in
its own gateway session, so it holds only the rows the caller's role reads and
that role owns it. An AI Search projection is built, written and ranked by the
AI Search service principal under its own role. These tests run both against
the disposable catalog stack, with no StarRocks and no administrative
identity.
"""

from __future__ import annotations

import base64
import json
import os
from pathlib import Path
from uuid import uuid4

import pytest
from cryptography.fernet import Fernet
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from app.core import security
from app.core.config import settings
from app.core.exceptions import StarRocksError
from app.modules.intelligence import gateway_store
from app.modules.intelligence.feature_store import FeatureStoreService
from app.modules.intelligence.vector_backend import (
    GatewayVectorBackend,
    ProjectionRow,
    SearchProjection,
)
from app.sql_frontend.engine import selection, starrocks
from app.sql_frontend.engine.assertion import sign_assertion
from app.sql_frontend.engine.gateway import GatewayClient
from app.sql_frontend.engine.lakespace import LakeSpaceEngine

from .test_nova_dataset_inspection import catalog_config
from .test_nova_gateway_e2e import KEY, _studio_user, running_gateway

pytestmark = pytest.mark.gateway

#: The source rows: alice's role reads only the ``eu`` ones.
ROWS = [(1, "eu", "red fox"), (2, "eu", "blue whale"), (3, "us", "green frog")]


@pytest.fixture
def stores(tmp_path, monkeypatch):
    """A gateway whose ``maker`` owns a source table, ``analyst`` reads its
    ``eu`` rows and may create Feature View tables, ``reader`` reads nothing,
    and the AI Search service reads the source and owns the search schema."""
    stack = os.environ.get("LAKESPACE_INSPECT_TEST_CATALOG")
    if not stack:
        pytest.skip("requires the disposable catalog stack")
    monkeypatch.setattr(settings, "FERNET_KEY", Fernet.generate_key().decode())
    monkeypatch.setattr(security, "_fernet", None)
    run_id = uuid4().hex[:12]
    database = "intel_" + run_id
    source_schema = f"{database}.src_{run_id}"
    source = f"{source_schema}.notes"
    features = f"{database}.{gateway_store.FEATURE_SCHEMA}"
    feature_table = f"{features}.fv_notes_{run_id}_v1"
    search = f"{database}.{gateway_store.SEARCH_SCHEMA}"
    projection = SearchProjection(index_id=uuid4().hex, version=1, dimensions=2,
                                  metric="cosine", filter_columns=("region",))
    projection_table = f"{search}.idx_{projection.index_id}_v1"
    iceberg = catalog_config(Path(stack))
    config = {
        "coordinator": {"db": iceberg["engine_db"], "name": database.replace("_", "-")},
        "listen": "127.0.0.1:0",
        "assertion_keys": {KEY.kid: base64.b64encode(
            KEY.private_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        ).decode()},
        "databases": [{"name": database, "iceberg": iceberg}],
        "users": [
            {"name": "owner", "roles": ["maker"]},
            {"name": "alice", "roles": ["analyst"]},
            {"name": "bob", "roles": ["reader"]},
            {"name": settings.LAKESPACE_AI_SEARCH_PRINCIPAL, "kind": "service",
             "purposes": ["ai_search"], "roles": [settings.LAKESPACE_AI_SEARCH_ROLE]},
        ],
        "roles": [
            {"name": "maker", "grants": [], "privileges": [
                {"privilege": "create", "on": database},
                {"privilege": "create", "on": source_schema},
                {"privilege": "ownership", "on": source_schema},
                {"privilege": "ownership", "on": source},
            ]},
            # Without a policy store, owning a table grants DDL on it, not
            # reads: the creating role reads back what it builds by a grant.
            {"name": "analyst", "grants": [{"table": source, "row_filter": "region = 'eu'"},
                                           {"table": feature_table}],
             "privileges": [
                {"privilege": "create", "on": database},
                {"privilege": "create", "on": features},
                {"privilege": "ownership", "on": features},
                {"privilege": "ownership", "on": feature_table},
            ]},
            {"name": "reader", "grants": []},
            {"name": settings.LAKESPACE_AI_SEARCH_ROLE,
             "grants": [{"table": source}, {"table": projection_table}],
             "privileges": [
                {"privilege": "create", "on": database},
                {"privilege": "create", "on": search},
                {"privilege": "ownership", "on": search},
                {"privilege": "ownership", "on": projection_table},
            ]},
        ],
    }
    with running_gateway(config, tmp_path, tmp_path / "audit.log") as address:
        client = GatewayClient("grpc://" + address)
        engine = LakeSpaceEngine(GatewayClient("grpc://" + address, timeout_seconds=30), KEY,
                            system=starrocks.StarRocksEngine())
        monkeypatch.setattr(selection, "_ENGINE", engine)  # what current_engine() returns
        monkeypatch.setattr(settings, "LAKESPACE_ENGINE_DATABASE", database)
        try:
            assertion = sign_assertion(KEY, principal="owner", role="maker",
                                       security_context_version=1, session="setup")
            with client.open_session(assertion) as owner:
                def run(sql: str) -> None:
                    list(owner.query(sql).batches)

                run(f"CREATE SCHEMA {source_schema}")
                run(f"CREATE TABLE {source} (id BIGINT NOT NULL, region VARCHAR, "
                    "note VARCHAR)")
                run(f"INSERT INTO {source} VALUES "
                    + ",".join(f"({i}, '{region}', '{note}')" for i, region, note in ROWS))
                try:
                    yield {"source": source, "feature_table": feature_table,
                           "projection": projection}
                finally:
                    run(f"DROP TABLE {source}")
                    run(f"DROP SCHEMA {source_schema}")
        finally:
            client.close()
            engine._client.close()


async def _read(user: dict, sql: str) -> list[list]:
    async with gateway_store.caller_session(user) as session:
        return await gateway_store.run(session, sql, role=user["active_role"])


async def test_a_feature_view_table_holds_what_the_caller_reads_and_is_dropped(
    stores,
) -> None:
    alice = _studio_user("alice", "analyst")
    relation = gateway_store.relation(stores["feature_table"])

    counts = await FeatureStoreService._materialize_on_gateway(
        relation, ["id", "region"], ["region"], stores["source"], alice
    )

    assert counts == [2, 2]  # the analyst's row filter applied to the build
    assert await _read(alice, f"SELECT id, region FROM {relation} ORDER BY id") == [
        [1, "eu"], [2, "eu"],
    ]
    with pytest.raises(StarRocksError):
        await _read(_studio_user("bob", "reader"), f"SELECT id FROM {relation}")

    await FeatureStoreService._discard(relation, alice)
    with pytest.raises(StarRocksError):
        await _read(alice, f"SELECT id FROM {relation}")


async def test_the_ai_search_service_builds_and_ranks_a_projection(stores) -> None:
    backend = GatewayVectorBackend()
    projection: SearchProjection = stores["projection"]
    await backend.create_index(projection)
    try:
        page = await backend.read_source(stores["source"], ["id", "region", "note"],
                                         ["id"], offset=0, limit=10)
        assert page == [list(row) for row in ROWS]  # the service reads the whole source
        vectors = {1: [1.0, 0.0], 2: [0.0, 1.0], 3: [0.7, 0.7]}
        await backend.write(projection, None, [
            ProjectionRow(source_key=str(i), content=note, metadata={"region": region},
                          content_hash=f"h{i}", model_id="m", model_revision="1",
                          vector=vectors[i])
            for i, region, note in ROWS
        ])

        hits = await backend.semantic(projection, [1.0, 0.1], {}, 2)
        assert [hit[0] for hit in hits] == ["1", "3"]
        assert json.loads(hits[0][2]) == {"region": "eu"}
        eu = await backend.semantic(projection, [0.7, 0.7], {"region": "eu"}, 3)
        assert {hit[0] for hit in eu} == {"1", "2"}
        assert [row[0] for row in await backend.lexical(projection, "whale fox", {}, 10)] == [
            "1", "2",
        ]
        previous = await backend.previous(projection, ["2"])
        assert previous == {"2": ("h2", [0.0, 1.0])}
    finally:
        await backend.drop_index(projection)
    with pytest.raises(StarRocksError):
        await backend.previous(projection, ["2"])
