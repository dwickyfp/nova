"""L3: the SQL type and error contract against the pinned StarRocks (native engine C1 S5).

Every statement runs through ``QueryService.execute_statements`` as the seeded
non-root ``testanalyst`` with its single role ``test_analyst``, the same
pipeline the worksheet, the MySQL proxy, Studio and Dataviz use (guard, LakeSpace
parser, the gateway, audit). One test per area collects every deviation, so a
failing run lists all of them with value and type.
"""

from __future__ import annotations

import pytest

from app.core.database import configured_timezone
from app.core.security import encrypt_password
from app.modules.query.service import QueryService
from tests.integration.sql_contract.contracts import (
    AREAS,
    ERRORS,
    Contract,
    Predicate,
    describe,
    same,
)

pytestmark = pytest.mark.engine

USER = "testanalyst"
PASSWORD = "testpass"  # the fixed L3 test login from tests/conftest.py::sr_root
ROLE = "test_analyst"


async def _run(sql: str):
    results = await QueryService().execute_statements(
        sql, USER, encrypt_password(PASSWORD), role=ROLE, source="internal", max_rows=100,
    )
    assert results, "QueryService returned no result"
    return results[-1]


def _check(contract: Contract, result) -> str | None:
    if result.error:
        return f"{contract.contract_id}: failed with {result.error_code}: {result.error}"
    rows = [list(row) for row in result.rows]
    if isinstance(contract.expected, Predicate):
        try:
            holds = contract.expected.check(rows)
        except Exception as exc:  # a malformed row is a deviation, not a crash
            holds = False
            rows.append([f"check raised {type(exc).__name__}"])
        if not holds:
            return (f"{contract.contract_id}: expected {contract.expected.description}; "
                    f"got {describe(rows)} types {result.column_types}")
        return None
    if not same(contract.expected, rows):
        return (f"{contract.contract_id}: expected {describe(contract.expected)}; "
                f"got {describe(rows)} types {result.column_types}")
    return None


@pytest.mark.parametrize("area", sorted(AREAS))
async def test_value_contract(app, analyst_token, area: str) -> None:
    del app, analyst_token  # the app lifespan and the analyst's role membership
    deviations = []
    for contract in AREAS[area]:
        deviation = _check(contract, await _run(contract.sql))
        if deviation:
            deviations.append(deviation)
    assert not deviations, "\n" + "\n".join(deviations)


async def test_error_contract(app, analyst_token) -> None:
    del app, analyst_token
    deviations = []
    for contract in ERRORS:
        result = await _run(contract.sql)
        if not result.error:
            deviations.append(f"{contract.contract_id}: succeeded, expected an error")
            continue
        if result.error_code != contract.error_code or (
            contract.engine_error_code is not None
            and result.engine_error_code != contract.engine_error_code
        ):
            deviations.append(
                f"{contract.contract_id}: expected {contract.error_code}/"
                f"{contract.engine_error_code}; got {result.error_code}/"
                f"{result.engine_error_code}"
            )
    assert not deviations, "\n" + "\n".join(deviations)


async def test_session_time_zone_is_lakespaces_pinned_zone(app, analyst_token) -> None:
    """Every caller session runs in the zone LakeSpace pins, not the engine default.

    The temporal contracts above read naive DATETIME values in that zone.
    """
    del app, analyst_token
    result = await _run("SHOW VARIABLES LIKE 'time_zone'")
    assert not result.error, result.error
    assert [list(row) for row in result.rows] == [["time_zone", configured_timezone()]], (
        describe([list(row) for row in result.rows])
    )
