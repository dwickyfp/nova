from datetime import datetime
from decimal import Decimal
from unittest.mock import AsyncMock, Mock

import pytest

from app.modules.query.repository import QueryResult
from app.modules.query.service import QueryService
from app.sql_frontend.errors import SemanticError
from app.sql_frontend.parameters import BoundParameters, ParameterSpec


def bound(value, kind="string", **kwargs):
    if kind == "decimal":
        kwargs = {"precision": 38, "scale": 12, **kwargs}
    return BoundParameters((ParameterSpec("value", kind, **kwargs),), (("value", value),))


@pytest.mark.parametrize(
    "kind,value",
    [
        ("string", 123),
        ("string", "x" * 65537),
        ("string", "\ud800"),
        ("integer", True),
        ("integer", 1.0),
        ("integer", "1"),
        ("integer", 2**63),
        ("integer", -(2**63) - 1),
        ("boolean", 1),
        ("boolean", "false"),
        ("decimal", 1.1),
        ("decimal", Decimal("NaN")),
        ("decimal", Decimal("Infinity")),
        ("decimal", Decimal("1E38")),
        ("decimal", Decimal("1E-39")),
        ("date", datetime(2024, 1, 1)),
        ("date", "2024-01-01"),
        ("timestamp", datetime(2024, 1, 1)),
        ("integer", None),
    ],
)
def test_invalid_values_are_rejected_without_echo(kind, value):
    with pytest.raises(SemanticError) as error:
        bound(value, kind)
    assert "Parameter" in str(error.value) or "parameter" in str(error.value)
    assert "123456789" not in str(error.value)


@pytest.mark.parametrize("value", [(), tuple(range(501)), [1, 2], ((1,),)])
def test_list_bounds_and_scalar_items(value):
    with pytest.raises(SemanticError):
        bound(value, "integer", multiple=True)


@pytest.mark.parametrize("name", ["", "_x", "x-y", "x" * 65, "é", "a.b"])
def test_invalid_names(name):
    with pytest.raises(SemanticError):
        ParameterSpec(name, "string")


@pytest.mark.parametrize("precision,scale", [
    (None, None), (38, None), (None, 2), (0, 0), (39, 2), (5, 6),
    (10, -1), (True, 0), (10, False), (10.0, 2), (10, 2.0),
])
def test_decimal_declarations_require_exact_bounded_precision_and_scale(precision, scale):
    with pytest.raises(SemanticError, match="precision and scale"):
        ParameterSpec("amount", "decimal", precision=precision, scale=scale)


def test_decimal_bounds_refuse_rounding_and_overflow_but_accept_insignificant_zeros():
    for value in (Decimal("1000"), Decimal("-1000"), Decimal("0.001")):
        with pytest.raises(SemanticError, match="bounds"):
            bound(value, "decimal", precision=5, scale=2)
    for value in (Decimal("999.99"), Decimal("-999.99"), Decimal("1.2300"), Decimal("0")):
        bound(value, "decimal", precision=5, scale=2)
    bound(Decimal("0"), "decimal", precision=38, scale=38)
    with pytest.raises(SemanticError, match="Only decimal"):
        ParameterSpec("n", "integer", precision=5, scale=2)


def test_string_byte_bound_matches_the_driver_cast_without_multibyte_truncation():
    bound("界" * 21845)
    with pytest.raises(SemanticError, match="UTF-8 byte limit"):
        bound("界" * 21846)


def test_names_values_and_declarations_are_exact_and_immutable():
    spec = ParameterSpec("value", "integer")
    for specs, values in [
        ((), ()),
        ((spec, spec), (("value", 1), ("value", 2))),
        ((spec,), (("other", 1),)),
        ([spec], (("value", 1),)),
        ((spec,), [["value", 1]]),
        ((spec,), (("value", (1,)),)),
    ]:
        with pytest.raises(SemanticError):
            BoundParameters(specs, values)
    with pytest.raises(SemanticError, match="byte limit"):
        bound(tuple("x" * 65536 for _ in range(17)), multiple=True)


@pytest.fixture
def service(monkeypatch):
    audit = AsyncMock()
    monkeypatch.setattr("app.modules.query.service.write_audit_log", audit)
    monkeypatch.setattr("app.modules.query.service.session_password", lambda _: "caller-password",
        raising=False,
    )
    service = QueryService()
    service._repo = AsyncMock()
    service._repo.execute_as_user.return_value = QueryResult(columns=["n"], rows=[[1]])
    return service, audit


@pytest.mark.requires_gateway
async def test_query_service_preserves_actor_and_separates_parameters_from_telemetry(
    service, monkeypatch
):
    from app.modules.query_autopilot.telemetry import collector

    query, audit = service
    observe, profile = Mock(), Mock(return_value=True)
    monkeypatch.setattr(collector, "observe", observe)
    monkeypatch.setattr(collector, "request_profile", profile, raising=False)
    values = bound("private-canary")
    result = await query.execute(
        "SELECT :value AS n",
        "alice",
        "enc",
        role="analyst",
        max_rows=10,
        session_id="session",
        security_context_version=8,
        parameters=values,
    )
    assert result.error is None and result.rows == [[1]]
    call = query._repo.execute_as_user.await_args.kwargs
    assert call["username"] == "alice" and call["role"] == "analyst"
    assert call["parameters"] is values and call["sql"] == "SELECT :value AS n"
    assert "private-canary" not in str(audit.await_args_list)
    assert "parameters" not in observe.call_args.kwargs["kwargs"]
    assert "private-canary" not in str(observe.call_args)
    profile.assert_not_called()


async def test_repository_cannot_bind_inputs_on_a_borrowed_session():
    from app.core.exceptions import StarRocksError
    from app.modules.query.repository import QueryRepository

    with pytest.raises(StarRocksError, match="managed session"):
        await QueryRepository().execute_as_user(
            "SELECT :value AS n", "alice", "", role="analyst", connected=object(),
            parameters=bound("private"),
        )
