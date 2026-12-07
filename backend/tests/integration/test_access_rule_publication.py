"""Round-trip the Access rule projections against L3's real Ranger service."""

from contextlib import AsyncExitStack
from uuid import uuid4

import pytest

from app.integrations.ranger.client import RangerClient
from app.integrations.ranger.compiler import compile_named_mask, compile_row_filter_policy
from app.integrations.ranger.schemas import RangerRole
from app.modules.access_control.row_conditions import intersect_filters, named_predicate
from app.modules.access_control.service import AccessControlService

pytestmark = pytest.mark.engine


def scoped_condition(role, database, table, dimension):
    policy = compile_row_filter_policy(
        role=role, catalog="default_catalog", database=database, table=table,
        bindings=[(dimension, "city", ["Jakarta"])],
    )
    info = policy.row_filter_policy_items[0].row_filter_info
    _, condition = named_predicate("id IN (1, 2)")
    info.filter_expr = intersect_filters(info.filter_expr, {"eligible": condition})
    return policy


async def test_ranger_publishes_intersected_scope_and_role_local_mask(app):
    suffix = uuid4().hex[:12]
    included, excepted = f"masked_{suffix}", f"excepted_{suffix}"
    ranger = RangerClient()
    async with AsyncExitStack() as cleanup:
        for role in (included, excepted):
            await ranger.put_role(RangerRole(name=role))
            cleanup.push_async_callback(ranger.delete_role, role)
        resource = dict(database=f"rules_{suffix}", table="orders", column="email",
                        mask_type="MASK_NULL")
        mask = compile_named_mask(name=f"emails_{suffix}", roles=[included, excepted],
                                  except_roles=[excepted], **resource)
        scope = scoped_condition(included, resource["database"], "orders", "city")
        for policy in (mask, scope):
            result = await ranger.put_policy(policy)
            cleanup.push_async_callback(ranger.delete_policy, result["id"])
        saved_mask = await ranger.get_policy(mask.name)
        assert saved_mask["dataMaskPolicyItems"][0]["roles"] == [included]
        assert not saved_mask.get("denyExceptions")
        assert AccessControlService._same_mask(saved_mask, mask.to_api())
        saved_scope = await ranger.get_policy(scope.name)
        item, = saved_scope["rowFilterPolicyItems"]
        assert item["roles"] == [included]
        expected = scope.row_filter_policy_items[0].row_filter_info.filter_expr
        assert item["rowFilterInfo"]["filterExpr"] == expected
