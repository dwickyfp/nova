from __future__ import annotations

import json
from unittest.mock import AsyncMock

import httpx
import pytest

from app.core import database as core_database
from app.core.config import settings
from app.core.redis import SessionStore
from app.integrations.ranger.client import RangerClient
from app.integrations.ranger.compiler import (
    compile_access_policy,
    compile_mask_policy,
    compile_row_filter_policy,
)
from app.integrations.ranger.schemas import RangerRole
from app.modules.access_control.security_context import SecurityContext, SecurityContextError
from app.modules.access_control.service import AccessControlService
from app.modules.ml_engine.spec import MLSecurityContext
from app.proxy.session import SessionState, parse_role_statement


@pytest.mark.parametrize("resource_type,accesses,keys", [
    ("database", ["create materialized view"], {"catalog", "database"}),
    ("table", ["insert", "alter"], {"catalog", "database", "table"}),
    ("materialized_view", ["refresh", "drop"], {"catalog", "database", "materialized_view"}),
])
def test_scoped_creation_and_maintenance_use_the_engine_resource_hierarchy(
    resource_type, accesses, keys,
):
    value = compile_access_policy(
        role="sandbox_builder", catalog="default_catalog", database="sandbox", table="*",
        accesses=accesses, resource_type=resource_type,
    )
    assert set(value.resources) == keys
    assert value.resources["database"].values == ["sandbox"]
    assert value.policy_items[0].roles == ["sandbox_builder"]
    assert {a.type for a in value.policy_items[0].accesses} == set(accesses)
    assert resource_type in value.name.split("/")


@pytest.mark.parametrize("resource_type,accesses,table", [
    ("database", ["select"], "*"),
    ("table", ["create materialized view"], "*"),
    ("materialized_view", ["insert"], "*"),
    ("database", ["create table"], "orders"),
    ("system", ["operate"], "*"),
])
def test_scoped_access_rejects_incompatible_or_broader_resources(
    resource_type, accesses, table,
):
    with pytest.raises(ValueError):
        compile_access_policy(
            role="sandbox_builder", catalog="default_catalog", database="sandbox", table=table,
            accesses=accesses, resource_type=resource_type,
        )


async def test_scoped_grant_requires_security_administrator_before_ranger_io():
    from unittest.mock import AsyncMock

    ranger = AsyncMock()
    with pytest.raises(RuntimeError, match="not authorized"):
        await AccessControlService(ranger).grant_access(
            SecurityContext(principal="alice", active_role="marketing"),
            role="sandbox_builder", catalog="default_catalog", database="sandbox", table="*",
            accesses=["create materialized view"], resource_type="database",
        )
    ranger.get_policy.assert_not_awaited()
    ranger.put_policy.assert_not_awaited()


@pytest.mark.parametrize("removed", [["drop"], ["drop", "refresh"]])
async def test_scoped_revocation_matches_the_exact_granted_policy(monkeypatch, removed):
    from unittest.mock import AsyncMock

    policy = compile_access_policy(
        role="sandbox_builder", catalog="default_catalog", database="sandbox", table="*",
        accesses=["drop", "refresh"], resource_type="materialized_view",
    ).model_copy(update={"id": 123})
    ranger = AsyncMock()
    ranger.get_policy.return_value = policy.to_api()
    ranger.put_policy.return_value = {"id": 123}
    service = AccessControlService(ranger)
    monkeypatch.setattr(service, "_record_policy_state", AsyncMock())
    monkeypatch.setattr(service, "_audit_admin", AsyncMock())
    await service.revoke_access(
        SecurityContext(principal="nova_admin", active_role="ACCOUNTADMIN"),
        role="sandbox_builder", catalog="default_catalog", database="sandbox", table="*",
        accesses=removed, resource_type="materialized_view",
    )
    ranger.get_policy.assert_awaited_once_with(policy.name)
    if len(removed) == 2:
        ranger.delete_policy.assert_awaited_once_with(123)
        ranger.put_policy.assert_not_awaited()
    else:
        replacement = ranger.put_policy.await_args.args[0]
        assert replacement.name == policy.name
        assert replacement.resources == policy.resources
        assert [a.type for a in replacement.policy_items[0].accesses] == ["refresh"]
        ranger.delete_policy.assert_not_awaited()


class _RedisRecorder:
    def __init__(self) -> None:
        self.mapping: dict = {}

    async def hset(self, _key: str, *, mapping: dict) -> None:
        self.mapping = mapping

    async def expire(self, _key: str, _ttl: int) -> None:
        return None


def test_security_context_requires_one_non_root_role() -> None:
    context = SecurityContext(principal="alice", active_role="marketing")
    assert context.active_role == "marketing"
    assert context.cache_partition() != context.switched("finance").cache_partition()

    for principal, role in (("", "marketing"), ("root", "marketing"), ("alice", "")):
        with pytest.raises(SecurityContextError):
            SecurityContext(principal=principal, active_role=role)
        with pytest.raises(SecurityContextError):
            SecurityContext(principal="alice", active_role="marketing,finance")


@pytest.mark.asyncio
async def test_session_store_requires_explicit_roles() -> None:
    store = SessionStore()
    recorder = _RedisRecorder()
    store._redis = recorder  # type: ignore[assignment]

    with pytest.raises(ValueError, match="explicit default role"):
        await store.create("alice", "encrypted", [])
    with pytest.raises(ValueError, match="active role"):
        await store.create("alice", "encrypted", ["analyst"], default_role="analyst")

    await store.create(
        "alice", "encrypted", ["analyst"], default_role="analyst", active_role="analyst"
    )
    assert recorder.mapping["default_role"] == "analyst"
    assert recorder.mapping["active_role"] == "analyst"


def test_proxy_role_parser_and_commit_are_fail_closed() -> None:
    assert parse_role_statement("SET ROLE marketing") == "marketing"
    assert parse_role_statement("USE ROLE 'finance'") == "finance"
    assert parse_role_statement("SET ROLE DEFAULT") == "DEFAULT"
    for statement in ("SET ROLE ALL", "SET ROLE NONE", "SET ROLE marketing, finance"):
        with pytest.raises(ValueError):
            parse_role_statement(statement)

    session = SessionState()
    session.establish_security(
        principal="alice",
        assigned_roles=("finance", "marketing"),
        default_role="marketing",
        active_role="marketing",
    )
    with pytest.raises(ValueError):
        session.commit_role("security_admin")
    assert session.active_role == "marketing"
    assert session.security_context_version == 1
    session.commit_role("finance")
    assert session.active_role == "finance"
    assert session.security_context_version == 2


def test_ranger_policy_compiler_separates_access_scope_and_mask(monkeypatch) -> None:
    monkeypatch.setattr("app.core.config.settings.RANGER_SERVICE_NAME", "nova_starrocks")
    access = compile_access_policy(
        role="marketing",
        catalog="default_catalog",
        database="analytics",
        table="sales",
        accesses=["SELECT"],
    ).to_api()
    assert access["policyItems"][0]["roles"] == ["marketing"]
    assert access["policyItems"][0]["accesses"] == [{"type": "select", "isAllowed": True}]
    assert access["resources"]["column"]["values"] == ["*"]

    scope = compile_row_filter_policy(
        role="marketing",
        catalog="default_catalog",
        database="analytics",
        table="sales",
        bindings=[
            ("city", "city", ["Jakarta", "Bandung"]),
            ("business_unit", "business_unit", ["Consumer"]),
        ],
    ).to_api()
    expression = scope["rowFilterPolicyItems"][0]["rowFilterInfo"]["filterExpr"]
    # Ranger substitutes the stored list as one quoted string ('Bandung,Jakarta'),
    # so the filter must match it with FIND_IN_SET, not an IN list.
    assert (
        "FIND_IN_SET(city, ${{GET_USER_ATTR_Q('nova_scope.marketing.city', "
        "'__nova_no_scope__')}}) > 0"
    ) in expression
    assert " IN (" not in expression
    assert " AND " in expression
    assert scope["policyItems"] == []

    mask = compile_mask_policy(
        role="marketing",
        catalog="default_catalog",
        database="analytics",
        table="customers",
        column="phone",
        mask_type="MASK",
    ).to_api()
    assert mask["dataMaskPolicyItems"][0]["roles"] == ["marketing"]


@pytest.mark.parametrize(
    ("mask_type", "value_expression"),
    [
        ("MASK_SHOW_LAST_4", None),
        ("MASK_SHOW_FIRST_4", None),
        ("CUSTOM", None),
        ("CUSTOM", "  "),
        ("MASK", "upper({col})"),
    ],
)
def test_mask_policy_rejects_types_ranger_does_not_define(mask_type, value_expression) -> None:
    from pydantic import ValidationError

    from app.modules.access_control.schemas import MaskPolicyRequest

    fields = {"role": "marketing", "database": "analytics", "table": "customers", "column": "phone"}
    with pytest.raises(ValidationError):
        MaskPolicyRequest(**fields, mask_type=mask_type, value_expression=value_expression)
    with pytest.raises(ValueError):
        compile_mask_policy(
            **fields,
            catalog="default_catalog",
            mask_type=mask_type,
            value_expression=value_expression,
        )


def test_mask_policy_accepts_custom_expression(monkeypatch) -> None:
    monkeypatch.setattr("app.core.config.settings.RANGER_SERVICE_NAME", "nova_starrocks")
    mask = compile_mask_policy(
        role="marketing",
        catalog="default_catalog",
        database="analytics",
        table="customers",
        column="phone",
        mask_type="CUSTOM",
        value_expression="concat('***', right({col}, 2))",
    ).to_api()
    info = mask["dataMaskPolicyItems"][0]["dataMaskInfo"]
    assert info == {"dataMaskType": "CUSTOM", "valueExpr": "concat('***', right({col}, 2))"}


def test_ranger_bootstrap_corrects_uppercase_mask_placeholder(monkeypatch, tmp_path) -> None:
    import importlib.util
    import json
    from pathlib import Path

    bootstrap_path = Path(__file__).resolve().parents[3] / "docker" / "ranger" / "bootstrap.py"
    definition = {
        "name": "starrocks",
        "dataMaskDef": {
            "maskTypes": [
                {"name": "MASK_HASH", "transformer": "cast(hex(sha2({COL}, 256)) AS {type})"},
                {"name": "MASK_NULL"},
            ]
        },
    }
    service_def = tmp_path / "starrocks-service-def.json"
    service_def.write_text(json.dumps(definition))
    monkeypatch.setenv("RANGER_PASSWORD", "unused")
    real_path = Path

    def fake_path(value, *args):
        return service_def if value == "/starrocks-service-def.json" else real_path(value, *args)

    monkeypatch.setattr("pathlib.Path", fake_path)
    spec = importlib.util.spec_from_file_location("nova_ranger_bootstrap", bootstrap_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    mask_types = module.SERVICE_DEF["dataMaskDef"]["maskTypes"]
    assert mask_types[0]["transformer"] == "cast(hex(sha2({col}, 256)) AS {type})"
    assert "transformer" not in mask_types[1]


@pytest.mark.asyncio
async def test_ranger_client_role_upsert_is_service_scoped(monkeypatch) -> None:
    monkeypatch.setattr("app.core.config.settings.RANGER_SERVICE_NAME", "nova_starrocks")
    calls: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        if request.method == "GET":
            return httpx.Response(404, request=request)
        return httpx.Response(201, json={"id": 7, "name": "marketing"}, request=request)

    async with httpx.AsyncClient(
        base_url="http://ranger.invalid", transport=httpx.MockTransport(handler)
    ) as http:
        result = await RangerClient(http).put_role(RangerRole(name="marketing"))

    assert result["id"] == 7
    assert all("serviceName=nova_starrocks" in str(call.url) for call in calls)
    assert "password" not in " ".join(str(call.url) for call in calls).lower()


@pytest.mark.asyncio
async def test_ranger_29_role_list_and_missing_role_response() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/roles/name/missing"):
            return httpx.Response(400, request=request)
        return httpx.Response(
            200,
            json={"totalCount": 1, "roles": [{"id": 7, "name": "marketing"}]},
            request=request,
        )

    async with httpx.AsyncClient(
        base_url="http://ranger.invalid", transport=httpx.MockTransport(handler)
    ) as http:
        client = RangerClient(http)
        assert [role["name"] for role in await client.list_roles()] == ["marketing"]
        assert await client.get_role("missing") is None


@pytest.mark.asyncio
async def test_ranger_policy_lookup_handles_managed_names_with_slashes() -> None:
    name = "nova-managed/access/city_reader/default_catalog/rbac_city_demo/city_sales"

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/service/public/v2/api/policy"
        return httpx.Response(
            200, json=[{"id": 19, "name": name, "policyItems": []}], request=request,
        )

    async with httpx.AsyncClient(
        base_url="http://ranger.invalid", transport=httpx.MockTransport(handler)
    ) as http:
        client = RangerClient(http)
        assert (await client.get_policy(name))["id"] == 19
        assert await client.get_policy("missing") is None


@pytest.mark.asyncio
async def test_assign_role_syncs_new_user_before_ranger_membership(monkeypatch) -> None:

    class Ranger:
        synced = False

        async def put_user_attributes(self, username, attributes):
            assert username == "rbac_jakarta" and attributes == {}
            self.synced = True

        async def get_role(self, name):
            assert name == "rbac_city_reader"
            return {"id": 1, "name": name, "users": []}

        async def put_role(self, role):
            assert self.synced
            assert [user.name for user in role.users] == ["rbac_jakarta"]

    class DB:
        async def execute_system(self, sql):
            assert sql.startswith("GRANT rbac_city_reader TO USER")

    ranger = Ranger()
    service = AccessControlService(ranger)

    async def no_audit(*_args, **_kwargs):
        return None

    monkeypatch.setattr(core_database, "db", DB())
    monkeypatch.setattr(service, "_audit_admin", no_audit)
    await service.assign_role(
        SecurityContext(principal="nova_admin", active_role="ACCOUNTADMIN"),
        role="rbac_city_reader", username="rbac_jakarta",
    )
    assert ranger.synced


@pytest.mark.asyncio
async def test_ranger_usersync_serializes_role_scoped_attributes() -> None:
    bodies: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "GET":
            return httpx.Response(
                200,
                json={"xuserInfoList": [{"name": "alice", "otherAttrsMap": {}}]},
                request=request,
            )
        bodies.append(json.loads(request.content))
        return httpx.Response(200, json=1, request=request)

    async with httpx.AsyncClient(
        base_url="http://ranger.invalid", transport=httpx.MockTransport(handler)
    ) as http:
        await RangerClient(http).put_user_attributes(
            "alice", {"nova_scope.marketing.city": "Bandung,Jakarta"}
        )

    attrs = json.loads(bodies[0]["vXUsers"][0]["otherAttributes"])
    assert attrs["nova_scope.marketing.city"] == "Bandung,Jakarta"
    assert bodies[0]["vXUsers"][0]["syncSource"] == "NOVA"


@pytest.mark.asyncio
async def test_effective_access_resolves_scope_and_mask_from_ranger(monkeypatch) -> None:
    monkeypatch.setattr("app.core.config.settings.RANGER_MANAGED_POLICY_PREFIX", "nova-managed")

    class Ranger:
        async def list_policies(self):
            resources = {
                "catalog": {"values": ["default_catalog"]},
                "database": {"values": ["analytics"]},
                "table": {"values": ["sales"]},
            }
            return [
                {
                    "name": "nova-managed/access/marketing/sales",
                    "policyType": 0,
                    "resources": resources,
                    "policyItems": [
                        {
                            "roles": ["marketing"],
                            "accesses": [{"type": "select", "isAllowed": True}],
                        }
                    ],
                },
                {
                    "name": "nova-managed/scope/marketing/sales",
                    "policyType": 2,
                    "resources": resources,
                    "rowFilterPolicyItems": [
                        {
                            "roles": ["marketing"],
                            "rowFilterInfo": {
                                "filterExpr": (
                                    "FIND_IN_SET(city, ${{GET_USER_ATTR_Q("
                                    "'nova_scope.marketing.city', '__none__')}}) > 0"
                                )
                            },
                        }
                    ],
                },
                {
                    "name": "nova-managed/mask/marketing/sales/phone",
                    "policyType": 1,
                    "resources": {**resources, "column": {"values": ["phone"]}},
                    "dataMaskPolicyItems": [
                        {
                            "roles": ["marketing"],
                            "dataMaskInfo": {"dataMaskType": "MASK"},
                        }
                    ],
                },
            ]

        async def get_user_attributes(self, principal):
            assert principal == "alice"
            return {"nova_scope.marketing.city": "Jakarta,Bandung"}

    result = await AccessControlService(Ranger()).effective_access(
        principal="alice", active_role="marketing", resource="analytics.sales"
    )

    assert result["object_access"] == ["SELECT"]
    assert result["row_restrictions"] == ["city IN ('Jakarta','Bandung')"]
    assert result["column_restrictions"] == {"phone": "MASK"}


@pytest.mark.asyncio
async def test_effective_access_includes_accountadmin_bootstrap_policy(monkeypatch) -> None:
    class Ranger:
        async def list_policies(self):
            return [
                {
                    "service": settings.RANGER_SERVICE_NAME,
                    "name": "all - database, table, column",
                    "policyType": 0,
                    "isEnabled": True,
                    "resources": {
                        "catalog": {"values": ["default_catalog"]},
                        "database": {"values": ["*"]},
                        "table": {"values": ["*"]},
                    },
                    "policyItems": [
                        {
                            "roles": ["ACCOUNTADMIN"],
                            "accesses": [
                                {"type": "select", "isAllowed": True},
                                {"type": "usage", "isAllowed": True},
                            ],
                        }
                    ],
                }
            ]

        async def get_user_attributes(self, principal):
            return {}

    service = AccessControlService(Ranger())
    result = await service.effective_access(
        principal="nova_admin",
        active_role="ACCOUNTADMIN",
        resource="NOVA_SALES.fact_sales",
    )

    assert result["object_access"] == ["SELECT", "USAGE"]
    assert result["policy_health"] == "ACTIVE"

    from app.modules.agents import access as agent_access


    async def dependencies(_agent):
        return [("table", "NOVA_SALES.fact_sales"), ("database", "NOVA_SALES")]

    monkeypatch.setattr("app.modules.access_control.service.access_control_service", service)
    monkeypatch.setattr(agent_access, "resolve_agent_dependencies", dependencies)
    items = await agent_access.verify_access(
        agent={}, role_name="ACCOUNTADMIN", username="nova_admin",
        encrypted_password="", session_id=None,
    )
    assert all(item.granted for item in items)


def test_ml_cache_scope_includes_principal_role_and_epoch() -> None:
    marketing = MLSecurityContext(
        username="alice", password="secret", role="marketing", security_context_version=1
    )
    finance = MLSecurityContext(
        username="alice", password="secret", role="finance", security_context_version=2
    )
    bob = MLSecurityContext(
        username="bob", password="secret", role="marketing", security_context_version=1
    )
    assert len({marketing.scope_key, finance.scope_key, bob.scope_key}) == 3


@pytest.mark.parametrize("hierarchy", ["user", "function", "materialized_view", "storage_volume"])
async def test_other_ranger_resource_hierarchies_cannot_authorize_table_or_stage_access(hierarchy):
    class Ranger:
        async def list_policies(self):
            return [
                {
                    "resources": {hierarchy: {"values": ["*"]}},
                    "policyItems": [{"roles": ["reader"], "accesses": [{"type": "delete"}]}],
                }
            ]

        async def get_user_attributes(self, principal):
            return {}

    result = await AccessControlService(Ranger()).effective_access(
        principal="alice",
        active_role="reader",
        resource="sandbox.public",
    )
    assert result["object_access"] == []
    assert result["policies"] == []


@pytest.mark.parametrize("restriction", ["deny", "condition", "exclusion", "column"])
async def test_ranger_preview_fails_closed_when_full_object_access_cannot_be_proven(restriction):
    policy = {
        "resources": {
            "catalog": {"values": ["default_catalog"]},
            "database": {"values": ["sandbox"]},
            "table": {"values": ["public"]},
        },
        "policyItems": [{"roles": ["reader"], "accesses": [{"type": "select"}]}],
    }
    if restriction == "deny":
        policy["denyPolicyItems"] = [{"roles": ["reader"], "accesses": [{"type": "select"}]}]
    elif restriction == "condition":
        policy["policyItems"][0]["conditions"] = [{"type": "ip-address", "values": ["10.0.0.1"]}]
    elif restriction == "exclusion":
        policy["resources"]["table"]["isExcludes"] = True
    else:
        policy["resources"]["column"] = {"values": ["phone"]}

    class Ranger:
        async def list_policies(self):
            return [policy]

        async def get_user_attributes(self, principal):
            return {}

    result = await AccessControlService(Ranger()).effective_access(
        principal="alice",
        active_role="reader",
        resource="sandbox.public",
    )
    assert result["object_access"] == []
    assert result["object_access_comparison_supported"] is False
    assert result["policy_health"] == "UNSUPPORTED"


@pytest.mark.parametrize("role", [
    "ACCOUNTADMIN", "accountadmin", "AccountAdmin", "'ACCOUNTADMIN'", "`ACCOUNTADMIN`",
    '"ACCOUNTADMIN"', "[ACCOUNTADMIN]", " ACCOUNTADMIN ",
])
@pytest.mark.parametrize("operation", ["create_role", "drop_role", "revoke_role"])
async def test_accountadmin_mutations_rejected_before_ranger_or_engine(
    monkeypatch, role, operation,
):
    from app.common.identifiers import InvalidIdentifierError
    from app.modules.access_control.security_context import SecurityContext
    from app.modules.access_control.service import AccessControlError, AccessControlService

    ranger = AsyncMock()
    execute = AsyncMock()
    monkeypatch.setattr("app.core.database.db.execute_system", execute)
    service = AccessControlService(ranger=ranger)
    ranger.reset_mock()
    security = SecurityContext(principal="nova_admin", active_role="ACCOUNTADMIN")
    with pytest.raises((AccessControlError, InvalidIdentifierError)):
        if operation == "revoke_role":
            await service.revoke_role(security, role=role, username="alice")
        else:
            await getattr(service, operation)(security, role)
    assert not ranger.mock_calls
    execute.assert_not_awaited()


def test_ranger_bootstrap_opens_no_catalog_to_every_role(monkeypatch, tmp_path) -> None:
    """A new catalog (a LakeSpace foreign catalog, say) must stay closed until a policy
    grants it. Only Ranger's own ``all - *`` policies span every catalog, and the
    bootstrap gives those to ``ACCOUNTADMIN`` alone; every policy it writes for
    other roles names its catalog."""
    import importlib.util
    import json
    from pathlib import Path

    bootstrap_path = Path(__file__).resolve().parents[3] / "docker" / "ranger" / "bootstrap.py"
    service_def = tmp_path / "starrocks-service-def.json"
    service_def.write_text(json.dumps({"name": "starrocks", "dataMaskDef": {"maskTypes": []}}))
    monkeypatch.setenv("RANGER_PASSWORD", "unused")
    real_path = Path

    def fake_path(value, *args):
        return service_def if value == "/starrocks-service-def.json" else real_path(value, *args)

    monkeypatch.setattr("pathlib.Path", fake_path)
    spec = importlib.util.spec_from_file_location("nova_ranger_bootstrap_catalogs", bootstrap_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    policies: list[dict] = [
        {
            "id": 1,
            "service": module.SERVICE_NAME,
            "name": "all - catalog, database, table, column",
            "resources": {"catalog": {"values": ["*"]}},
            "policyItems": [{"users": ["root"], "accesses": [{"type": "select"}]}],
        }
    ]

    def fake_request(method, path, payload=None):
        if path.startswith("/service/plugins/definitions"):
            return 200, {"id": 1, "name": "starrocks"}
        if path.startswith("/service/plugins/services"):
            return 200, {"id": 1, "name": module.SERVICE_NAME}
        if path == "/service/public/v2/api/policy" and method == "GET":
            return 200, policies
        if path.startswith("/service/public/v2/api/policy"):
            policy = dict(payload)
            policies[:] = [p for p in policies if p.get("id") != policy.get("id")]
            policy.setdefault("id", len(policies) + 100)
            policies.append(policy)
            return 200, policy
        return 200, []

    monkeypatch.setattr(module, "request", fake_request)
    module.main()

    def roles(policy):
        return {
            role
            for key in ("policyItems", "rowFilterPolicyItems", "dataMaskPolicyItems")
            for item in policy.get(key, [])
            for role in item.get("roles", [])
        }

    for policy in policies:
        catalogs = policy.get("resources", {}).get("catalog", {}).get("values", [])
        if "*" in catalogs:
            assert roles(policy) <= {"ACCOUNTADMIN"}, policy["name"]
            assert all(
                "public" not in item.get("groups", []) for item in policy.get("policyItems", [])
            )
        elif roles(policy) - {"ACCOUNTADMIN"}:
            assert catalogs and "*" not in catalogs, policy["name"]


@pytest.mark.parametrize(
    "kind,database,table,access,expected",
    [
        ("catalog", "*", "*", "usage", {"catalog"}),
        ("database", "sales", "*", "create table", {"catalog", "database"}),
    ],
)
def test_role_grant_names_one_resource(kind, database, table, access, expected):
    policy = compile_access_policy(
        role="ANALYST", catalog="warehouse", database=database, table=table,
        resource_type=kind, accesses=[access],
    )
    assert set(policy.resources) == expected
    assert policy.resources["catalog"].values == ["warehouse"]
    assert not policy.policy_items[0].delegate_admin


def test_function_usage_names_the_database_and_function():
    policy = compile_access_policy(
        role="ANALYST", catalog="default_catalog", database="sales_db", table="fiscal_week",
        resource_type="function", accesses=["usage"],
    )
    assert set(policy.resources) == {"database", "function"}
    assert policy.resources["function"].values == ["fiscal_week"]
    assert [access.type for access in policy.policy_items[0].accesses] == ["usage"]
    for catalog, database, table, access in (
        ("snowflake_prod", "sales_db", "fiscal_week", "usage"),
        ("default_catalog", "*", "fiscal_week", "usage"),
        ("default_catalog", "sales_db", "*", "usage"),
        ("default_catalog", "sales_db", "fiscal_week", "drop"),
    ):
        with pytest.raises(ValueError):
            compile_access_policy(role="ANALYST", catalog=catalog, database=database,
                                  table=table, resource_type="function", accesses=[access])


async def test_function_grant_goes_through_the_admin_grant_path(monkeypatch):
    from app.modules.access_control.security_context import SecurityContext
    from app.sql_frontend.security import SecurityOperation, execute_security_operation

    grant = AsyncMock(return_value={"id": 7})
    monkeypatch.setattr("app.modules.access_control.service.access_control_service.grant_access",
                        grant)
    security = SecurityContext(principal="sec", active_role="SECURITYADMIN",
                               security_context_version=1, session_id="s")
    result = await execute_security_operation(
        SecurityOperation("grant_function", ("ANALYST", "sales_db", "fiscal_week", "USAGE")),
        security,
    )
    assert grant.await_args.kwargs == {
        "role": "ANALYST", "catalog": "default_catalog", "database": "sales_db",
        "table": "fiscal_week", "accesses": ["usage"], "resource_type": "function",
    }
    assert result.rows == [["GRANT USAGE ON FUNCTION", "ANALYST", "Ranger"]]


def test_grant_picker_refuses_wildcards_member_delegation_and_stage():
    from pydantic import ValidationError

    from app.modules.access_control.service import AccessControlError
    from app.modules.users.router import _grant_scope
    from app.modules.users.schemas import RolePrivilegeChange

    for changes in ({"object_name": "*"}, {"with_grant_option": True}):
        body = RolePrivilegeChange.model_validate(
            {"privilege": "SELECT", "scope": "TABLE", "database": "sales",
             "object_name": "refunds", **changes}
        )
        with pytest.raises(AccessControlError):
            _grant_scope(body)

    with pytest.raises(ValidationError):
        RolePrivilegeChange.model_validate(
            {"scope": "SEMANTIC VIEW", "privilege": "SELECT", "database": "sales",
             "object_name": "refunds"}
        )
    # STAGE is a LakeSpace scope; the StarRocks grant picker refuses it.
    stage = RolePrivilegeChange.model_validate(
        {"scope": "STAGE", "privilege": "USAGE", "catalog": "default_catalog",
         "database": "sales", "object_name": "landing"}
    )
    with pytest.raises(AccessControlError):
        _grant_scope(stage)


async def test_copy_sales_eu_refuses_entire_operation_before_publishing_bare_select():
    from app.modules.access_control.service import AccessControlError

    ranger = AsyncMock()
    ranger.get_role.return_value = {"name": "SALES_EU", "roles": []}
    ranger.list_policies.return_value = [
        {"name": "orders_read", "policyItems": [{"roles": ["SALES_EU"]}]},
        {
            "name": "orders_region_eu",
            "policyType": 2,
            "rowFilterPolicyItems": [{"roles": ["SALES_EU"]}],
        },
        {
            "name": "orders_email_mask",
            "policyType": 1,
            "dataMaskPolicyItems": [{"roles": ["SALES_EU"]}],
        },
    ]
    service = AccessControlService(ranger)
    with pytest.raises(AccessControlError) as exc:
        await service.copy_role(
            SecurityContext("jon", "SECURITYADMIN"),
            source="SALES_EU",
            target="SALES_APAC",
            description="Regional analysts",
        )
    assert all(
        name in str(exc.value) for name in ("orders_read", "orders_region_eu", "orders_email_mask")
    )
    ranger.put_policy.assert_not_awaited()
    ranger.put_role.assert_not_awaited()


def test_role_copy_separates_unrestricted_grants_by_subject():
    from app.modules.access_control.role_copy import plan_role_copy

    policy = compile_access_policy(role="SALES_EU", catalog="default_catalog", database="sales",
                                   table="orders", accesses=["select"]).to_api()
    policy["policyItems"].append({"roles": ["BILLING"], "accesses": [{"type": "update"}]})
    grants, blockers = plan_role_copy([policy], "SALES_EU", "SALES_APAC")
    assert blockers == []
    assert [g["policyItems"] for g in grants] == [
        [{"roles": ["SALES_APAC"], "accesses": [{"type": "select", "isAllowed": True}]}]
    ]


def test_role_copy_refuses_public_mask_on_overlapping_resource():
    from app.modules.access_control.role_copy import plan_role_copy

    policy = compile_access_policy(role="SALES_EU", catalog="default_catalog", database="sales",
                                   table="orders", accesses=["select"]).to_api()
    mask = {"name": "orders_email", "policyType": 1,
            "resources": {**policy["resources"], "column": {"values": ["email"]}},
            "dataMaskPolicyItems": [{"groups": ["public"]}]}
    assert plan_role_copy([policy, mask], "SALES_EU", "SALES_APAC") == (
        [], ["potentially applicable restriction orders_email"]
    )

async def test_mask_exception_is_local_to_one_active_role_rule():
    from unittest.mock import AsyncMock

    from app.integrations.ranger.compiler import compile_named_mask

    resource = dict(database="sales_db", table="orders", column="email", mask_type="MASK")
    first = compile_named_mask(name="emails", roles=["ANALYST", "SALES_READ"],
                               except_roles=["SALES_READ", "FINANCE_STEWARD"], **resource)
    other = compile_named_mask(name="sales_privacy", roles=["SALES_READ"],
                               except_roles=[], **resource)
    ranger = AsyncMock()
    ranger.get_user_attributes.return_value = {}
    service = AccessControlService(ranger)

    async def mask_for(role):
        result = await service.effective_access(
            principal="sara", active_role=role, resource="sales_db.orders",
        )
        return result["column_restrictions"]

    ranger.list_policies.return_value = [first.to_api()]
    assert await mask_for("ANALYST") == {"email": "MASK"}
    assert await mask_for("SALES_READ") == {}
    ranger.list_policies.return_value.append(other.to_api())
    assert await mask_for("SALES_READ") == {"email": "MASK"}
    empty = compile_named_mask(name="only_one", roles=["ANALYST"], except_roles=["ANALYST"],
                               **resource)
    assert not empty.is_enabled and not empty.data_mask_policy_items


def test_a_stored_mask_matches_its_definition_without_ranger_empty_fields():
    """Ranger stores a policy without empty lists, nulls and false default flags."""
    from app.integrations.ranger.compiler import compile_named_mask
    from app.modules.access_control.service import AccessControlService

    expected = compile_named_mask(
        name="emails", roles=["ANALYST"], except_roles=[], database="sales",
        table="orders", column="email", mask_type="MASK_NULL",
    ).to_api()

    def stored(value):
        if isinstance(value, dict):
            return {
                key: stored(item) for key, item in value.items()
                if item not in ([], {}, None)
                and not (key in {"isExcludes", "isRecursive", "delegateAdmin"} and item is False)
            }
        if isinstance(value, list):
            return [stored(item) for item in value]
        return value

    live = {**stored(expected), "id": 21, "guid": "g", "version": 1}
    assert "users" not in live["dataMaskPolicyItems"][0]
    assert AccessControlService._same_mask(live, expected)
    changed = json.loads(json.dumps(live))
    changed["dataMaskPolicyItems"][0]["roles"] = ["OTHER"]
    assert not AccessControlService._same_mask(changed, expected)
