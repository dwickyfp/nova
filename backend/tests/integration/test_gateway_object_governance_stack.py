"""Tagging and commenting a table made with SQL, on a real gateway (W5 R19 B2).

LakeSpace's own databases are not harvested, so a table created in a worksheet
has no securable until its first tag or comment. The gateway runs on the CI
catalog stack with the policy store, the user store and the catalog store on
the disposable PG17 metadata fixture; the app's web workload writes the
securables. Reading registers nothing; the first write registers the table
and its columns once the caller's own gateway session lists them; a role the
gateway shows nothing to can neither see nor tag the table. Nothing here
reaches StarRocks.
"""

from __future__ import annotations

import base64
import os
from contextlib import AsyncExitStack
from pathlib import Path
from uuid import uuid4

import pytest
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from app.common import audit
from app.core import metadata_scope
from app.modules.access_control.security_context import SecurityContext
from app.modules.catalog.gateway_objects import GOVERNED, ObjectName
from app.modules.catalog.governance import MetadataNotFound, governance_service
from app.modules.catalog.metadata_schemas import AnnotationWrite, TagWrite
from app.modules.pipes import migration as m
from app.sql_frontend.engine import selection
from app.sql_frontend.engine.gateway import GatewayClient
from app.sql_frontend.engine.lakespace import LakeSpaceEngine
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_policy_roles import ADMIN, store  # noqa: F401

from . import policy_store_seed as seed
from .test_lakespace_dataset_inspection import catalog_config
from .test_lakespace_gateway_e2e import KEY, running_gateway

pytestmark = [pytest.mark.gateway, pytest.mark.metadata_pg]


def _session(name: str, role: str) -> dict:
    """A signed-in user's session as the API hands it to the catalog service."""
    return {"username": name, "active_role": role, "assigned_roles": [role],
            "session_id": f"governance-{uuid4().hex[:12]}", "security_context_version": 1}


async def test_a_table_made_with_sql_is_tagged_and_commented(
    store, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> None:
    stack_dir = os.environ.get("LAKESPACE_INSPECT_TEST_CATALOG")
    if not stack_dir:
        pytest.skip("requires the disposable catalog stack")
    iceberg = catalog_config(Path(stack_dir))
    database = "govern_" + uuid4().hex[:12]
    # A schema of its own: the catalog is shared with the other stack tests.
    space = "s_" + uuid4().hex[:12]
    schema = f"{database}.{space}"
    table = f"{schema}.orders"
    orders = ObjectName(database, space, "orders")
    email = ObjectName(database, space, "orders", "email")

    events: list = []

    async def persist(actor, identity, event, *, success: bool) -> None:
        events.append((event.action, event.status, event.object_name))

    monkeypatch.setattr(audit, "_persist", persist)
    web = await store.database("web")
    monkeypatch.setattr(metadata_scope, "metadata_db", lambda: web)
    config = {
        "listen": "127.0.0.1:0",
        "assertion_keys": {KEY.kid: base64.b64encode(
            KEY.private_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        ).decode()},
        "coordinator": {"name": database.replace("_", "-"), "db": iceberg["engine_db"]},
        "policy_store": {"db": store.environment.role_config("lakespace_meta_engine").dsn,
                         "epoch": store.epoch, "reconcile_secs": 5},
        "databases": [{"name": database, "iceberg": iceberg}],
        "users": [],
        "roles": [],
    }
    await seed.user(store, ADMIN.principal, ["accountadmin"])
    await seed.roles(store, "reader")
    await seed.user(store, "bob", ["reader"])
    await seed.on_database(store, database, "accountadmin", "USAGE", "CREATE SCHEMA")
    async with AsyncExitStack() as cleanup:
        address = cleanup.enter_context(running_gateway(config, tmp_path, tmp_path / "audit.log"))
        engine = LakeSpaceEngine(GatewayClient("grpc://" + address, timeout_seconds=30), KEY)
        cleanup.callback(engine._client.close)
        monkeypatch.setattr(selection, "_ENGINE", engine)  # what current_engine() returns
        run = m._gateway(m._actor(ADMIN.principal))
        await seed.own_schema(run, schema)
        await run(f"CREATE TABLE {table} (id BIGINT NOT NULL, email VARCHAR)")
        cleanup.push_async_callback(run, f"DROP TABLE {table}")

        admin = _session(ADMIN.principal, "ACCOUNTADMIN")
        async with metadata_scope.acting_as(SecurityContext.from_session(admin)):
            # Read from the caller's session: nothing is stored yet.
            shown = await governance_service.resolve(
                admin, catalog=database, database=space, object_name="orders"
            )
            assert (shown.id, shown.securable_type, shown.can_edit) == (orders.id, "table", True)
            assert [column.column_name for column in shown.columns] == ["id", "email"]
            assert await store.inspect(
                "SELECT id FROM lakespace_meta.catalog_securables WHERE catalog_name=%s",
                (database,),
            ) == []

            tagged = await governance_service.put_tags(
                email.id, [TagWrite(key="pii", value="email")], admin, email
            )
            assert [(tag.key, tag.value) for tag in tagged.tags] == [("pii", "email")]
            commented = await governance_service.annotate(
                orders.id, AnnotationWrite(comment="One row per order"), admin, orders
            )
            assert commented.comment == "One row per order"

            detail = await governance_service.resolve(
                admin, catalog=database, database=space, object_name="orders"
            )
            assert detail.comment == "One row per order"
            assert {column.column_name: [tag.key for tag in column.tags]
                    for column in detail.columns} == {"id": [], "email": ["pii"]}

        registered = await store.inspect(
            "SELECT securable_type, object_name, column_name, dropped_at "
            "FROM lakespace_meta.catalog_securables WHERE catalog_name=%s "
            "ORDER BY securable_type, column_name", (database,),
        )
        assert [(row["securable_type"], row["column_name"]) for row in registered] == [
            ("catalog", ""), ("column", "email"), ("column", "id"), ("database", ""),
            ("table", ""),
        ]
        assert all(row["dropped_at"] is None for row in registered)
        [catalog] = await store.inspect(
            "SELECT kind, properties_json FROM lakespace_meta.catalog_catalogs WHERE name=%s",
            (database,),
        )
        assert catalog["kind"] == "native" and GOVERNED in catalog["properties_json"]
        assert ("REGISTER", "SUCCESS", f"{email.catalog}.{space}.orders.email") in events
        assert ("ANNOTATE", "SUCCESS", f"{database}.{space}.orders") in events
        # No tag value or comment text reaches the audit log.
        assert not any("One row per order" in str(event) for event in events)

        # bob's role holds no grant: the gateway lists nothing, so the table
        # is neither shown nor written for him, and the refusal is audited.
        bob = _session("bob", "reader")
        async with metadata_scope.acting_as(SecurityContext.from_session(bob)):
            with pytest.raises(MetadataNotFound):
                await governance_service.resolve(
                    bob, catalog=database, database=space, object_name="orders"
                )
            with pytest.raises(MetadataNotFound):
                await governance_service.put_tags(
                    orders.id, [TagWrite(key="gold")], bob, orders
                )
        assert events[-1][:2] == ("SET_TAG", "DENIED")
