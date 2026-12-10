"""The Functions page's UDF listing on a writable gateway (W5 R1).

On LakeSpace a SQL function is a schema object with an owner and ``USAGE``.
The listing runs ``SHOW USER FUNCTIONS`` in the caller's own gateway session,
so a role sees exactly the functions it may call. These tests create a
function on the disposable catalog stack, with no StarRocks, and list it as a
role with ``USAGE`` and as one without.
"""

from __future__ import annotations

import base64
import os
from pathlib import Path
from uuid import uuid4

import pytest
from cryptography.fernet import Fernet
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from app.core import security
from app.core.config import settings
from app.core.metadata_scope import actor_for
from app.modules.functions import gateway as functions
from app.sql_frontend.engine import selection
from app.sql_frontend.engine.assertion import sign_assertion
from app.sql_frontend.engine.gateway import GatewayClient
from app.sql_frontend.engine.lakespace import LakeSpaceEngine

from .test_lakespace_dataset_inspection import catalog_config
from .test_lakespace_gateway_e2e import KEY, _studio_user, running_gateway

pytestmark = pytest.mark.gateway


@pytest.fixture
def function(tmp_path, monkeypatch):
    stack = os.environ.get("LAKESPACE_INSPECT_TEST_CATALOG")
    if not stack:
        pytest.skip("requires the disposable catalog stack")
    # The signed-in sessions carry an encrypted session password.
    monkeypatch.setattr(settings, "FERNET_KEY", Fernet.generate_key().decode())
    monkeypatch.setattr(security, "_fernet", None)
    namespace = "functions_" + uuid4().hex
    schema = "lake." + namespace
    name = schema + ".add_one"
    iceberg = catalog_config(Path(stack))
    config = {
        "coordinator": {"db": iceberg["engine_db"], "name": namespace},
        "listen": "127.0.0.1:0",
        "assertion_keys": {KEY.kid: base64.b64encode(
            KEY.private_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        ).decode()},
        "databases": [{"name": "lake", "iceberg": iceberg}],
        "users": [{"name": user, "roles": [role]} for user, role in
                  (("owner", "maker"), ("alice", "analyst"), ("bob", "reader"))],
        "roles": [
            {"name": "maker", "grants": [], "privileges": [
                {"privilege": "create", "on": "lake"}, {"privilege": "create", "on": schema},
                {"privilege": "ownership", "on": schema},
                {"privilege": "create function", "on": schema},
            ]},
            {"name": "analyst", "grants": [], "privileges": [
                {"kind": "function", "privilege": "usage", "on": name},
            ]},
            {"name": "reader", "grants": []},
        ],
    }
    with running_gateway(config, tmp_path, tmp_path / "audit.log") as address:
        client = GatewayClient("grpc://" + address)
        engine = LakeSpaceEngine(GatewayClient("grpc://" + address, timeout_seconds=30), KEY)
        monkeypatch.setattr(selection, "_ENGINE", engine)  # what current_engine() returns
        try:
            assertion = sign_assertion(KEY, principal="owner", role="maker",
                                       security_context_version=1, session="setup")
            with client.open_session(assertion) as owner:
                def run(sql: str) -> None:
                    list(owner.query(sql).batches)

                run(f"CREATE SCHEMA {schema}")
                run(f"CREATE FUNCTION {name}(x BIGINT) RETURNS BIGINT AS 'x + 1'")
                try:
                    yield namespace
                finally:
                    run(f"DROP FUNCTION {name}")
                    run(f"DROP SCHEMA {schema}")
        finally:
            client.close()
            engine._client.close()


async def test_a_role_with_usage_lists_the_function_and_one_without_does_not(function) -> None:
    # A function's database and schema are listed apart; the databases are
    # the ones holding a function the caller may call.
    listed_functions, databases = await functions.list_functions(
        actor_for(_studio_user("alice", "analyst")), None
    )
    listed = [(f.name, f.database, f.schema_name, f.args, f.return_type, f.function_type, f.body)
              for f in listed_functions if f.schema_name == function]
    assert listed == [("add_one", "lake", function, "x BIGINT", "BIGINT", "SQL", "x + 1")]
    assert "lake" in databases

    hidden, _ = await functions.list_functions(actor_for(_studio_user("bob", "reader")), None)
    assert [f for f in hidden if f.schema_name == function] == []
