"""Plan a snapshot of the unconditional Ranger privileges of one active role."""

from app.common.identifiers import is_identifier
from app.core.config import settings

_RESTRICTIONS = (
    "rowFilterPolicyItems",
    "dataMaskPolicyItems",
    "denyPolicyItems",
    "allowExceptions",
    "denyExceptions",
)
_RESOURCES = (
    {"catalog"},
    {"catalog", "database"},
    {"catalog", "database", "table"},
    {"catalog", "database", "materialized_view"},
    {"catalog", "database", "table", "column"},
)


def _exact_resources(resources: dict) -> bool:
    if set(resources) not in _RESOURCES:
        return False
    for key, spec in resources.items():
        values = spec.get("values", [])
        if spec.get("isExcludes") or spec.get("isRecursive") or len(values) != 1:
            return False
        if not (key == "column" and values == ["*"]) and not is_identifier(values[0]):
            return False
    return True


def _may_overlap(left: dict, right: dict) -> bool:
    for key in left.keys() & right.keys():
        a, b = left[key], right[key]
        if (
            a.get("isExcludes")
            or b.get("isExcludes")
            or a.get("isRecursive")
            or b.get("isRecursive")
        ):
            continue
        a_values, b_values = a.get("values", []), b.get("values", [])
        if (
            not a_values
            or not b_values
            or not all(is_identifier(v) for v in [*a_values, *b_values])
        ):
            continue
        if {v.casefold() for v in a_values}.isdisjoint(v.casefold() for v in b_values):
            return False
    return True


def _names_role(item: dict, role: str) -> bool:
    return any(value.casefold() == role.casefold() for value in item.get("roles", []))


def plan_role_copy(policies: list[dict], source: str, target: str) -> tuple[list[dict], list[str]]:
    grants = []
    blockers = set()
    broad_restrictions = []
    for policy in policies:
        name = policy.get("name") or "(unnamed)"
        items = [item for key in ("policyItems", *_RESTRICTIONS) for item in policy.get(key, [])]
        # A disabled policy can be enabled after the destination is created.
        if any(_names_role(item, target) for item in items):
            blockers.add(f"{name} already names the destination")
        if not policy.get("isEnabled", True):
            continue
        restrictions = [item for key in _RESTRICTIONS for item in policy.get(key, [])]
        resources = policy.get("resources", {})
        if policy.get("isDenyAllElse") or any(
            item.get("users") or item.get("groups") or "*" in item.get("roles", [])
            for item in restrictions
        ):
            broad_restrictions.append((name, resources))
        if not any(_names_role(item, source) for item in items):
            continue
        kind = policy.get("policyType", 0)
        if kind in (1, 2):
            blockers.add(f"{'column mask' if kind == 1 else 'row filter'} {name}")
            continue
        relevant = [item for item in policy.get("policyItems", []) if _names_role(item, source)]
        if (
            kind != 0
            or restrictions
            or any(
                policy.get(key)
                for key in (
                    "conditions",
                    "policyConditions",
                    "validitySchedules",
                    "zoneName",
                    "isDenyAllElse",
                    "additionalResources",
                    "policyPriority",
                )
            )
            or not name.startswith(f"{settings.RANGER_MANAGED_POLICY_PREFIX}/access/")
            or not _exact_resources(resources)
            or any(
                item.get("conditions")
                or item.get("delegateAdmin")
                or any(not a.get("isAllowed", True) for a in item.get("accesses", []))
                for item in relevant
            )
        ):
            blockers.add(f"conditional or non-exact access policy {name}")
            continue
        accesses = sorted({a["type"] for item in relevant for a in item.get("accesses", [])})
        if not accesses or "*" in accesses:
            blockers.add(f"unbounded access list in {name}")
            continue
        grants.append(
            {
                "name": name,
                "service": settings.RANGER_SERVICE_NAME,
                "resources": resources,
                "policyType": 0,
                "policyItems": [
                    {
                        "roles": [target],
                        "accesses": [{"type": access, "isAllowed": True} for access in accesses],
                    }
                ],
            }
        )
    for name, resources in broad_restrictions:
        if any(_may_overlap(resources, grant["resources"]) for grant in grants):
            blockers.add(f"potentially applicable restriction {name}")
    return ([] if blockers else grants), sorted(blockers)
