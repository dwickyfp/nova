"""User functions on the LakeSpace engine: the gateway's SQL functions.

Every request runs ``SHOW USER FUNCTIONS`` or the function DDL in the caller's
own gateway session under the active role; nothing reaches StarRocks.
"""

from __future__ import annotations

from contextlib import asynccontextmanager

import pytest

from app.common.identifiers import InvalidIdentifierError
from app.core.exceptions import StarRocksError
from app.modules.access_control.security_context import SecurityContext
from app.modules.functions import gateway, router
from app.modules.functions.gateway import GatewayFunctionError
from app.modules.functions.schemas import UDFCreate
from app.modules.query.repository import QueryResult
from tests.unit.single_engine import starrocks_path

USER = {
    "username": "alice",
    "encrypted_password": "never-used-on-the-gateway",
    "session_id": "sid-1",
    "active_role": "ANALYST",
    "assigned_roles": ["ANALYST"],
    "roles": ["ANALYST"],
    "default_role": "ANALYST",
    "security_context_version": 4,
}
ACTOR = SecurityContext.from_session(USER)
# The columns of SHOW USER FUNCTIONS (grammar/ddl.md §10).
COLUMNS = [
    "name", "database_name", "schema_name", "arguments", "return_type", "language",
    "body", "owner_role", "created_at", "comment",
]


def show_row(name: str, database: str = "sales", schema: str = "public") -> list:
    return [
        name, database, schema, "(price DECIMAL(12,2), tax DECIMAL(4,2))", "DECIMAL(12,2)",
        "SQL", "price * (1 + tax)", "ANALYST", None, None,
    ]


class Session:
    def __init__(self, engine: Engine) -> None:
        self.engine = engine

    async def execute(self, sql: str, *, role: str, **_: object) -> QueryResult:
        self.engine.statements.append((sql, role))
        if self.engine.refuse:
            raise StarRocksError("CREATE FUNCTION refused (LAKESPACE_PERMISSION_DENIED)")
        result = QueryResult(executed_sql=sql)
        if sql.startswith("SHOW USER FUNCTIONS"):
            result.columns = COLUMNS
            result.rows = self.engine.functions
        return result


class Engine:
    name = "nova"
    signs_in_by_identity = True

    def __init__(self) -> None:
        self.statements: list[tuple[str, str]] = []
        self.opened: list[tuple[str, str, SecurityContext | None]] = []
        self.functions: list[list] = []
        self.refuse = False

    def connect_as_caller(self, username, password, *, database=None, identity=None):
        self.opened.append((username, password, identity))

        @asynccontextmanager
        async def session():
            yield Session(self)

        return session()

    def admin(self, purpose):  # pragma: no cover - must never be reached
        raise AssertionError(f"admin({purpose}) on LakeSpace")


@pytest.fixture
def engine(monkeypatch) -> Engine:
    from app.sql_frontend import engine as engine_package

    fake = Engine()
    monkeypatch.setattr(engine_package, "current_engine", lambda: fake, raising=False)
    return fake


def create_body(**extra) -> UDFCreate:
    return UDFCreate(**{
        "name": "net_price",
        "database": "sales",
        "args": [
            {"name": "price", "type": "DECIMAL(12,2)"},
            {"name": "tax", "type": "DECIMAL(4,2)"},
        ],
        "return_type": "DECIMAL(12,2)",
        "body": "price * (1 + tax)",
        **extra,
    })


async def test_listing_reads_the_callers_functions_from_the_gateway(engine) -> None:
    engine.functions = [show_row("net_price"), show_row("quarter", "finance", "fiscal")]
    listed = await router.list_udfs(USER, database=None)
    assert engine.opened == [("alice", "", ACTOR)]
    assert engine.statements == [("SHOW USER FUNCTIONS IN ACCOUNT", "ANALYST")]
    assert listed.databases == ["finance", "sales"]
    first = listed.functions[0]
    assert (first.name, first.database, first.schema_name) == ("net_price", "sales", "public")
    assert first.args == "price DECIMAL(12,2), tax DECIMAL(4,2)"
    assert (first.return_type, first.function_type) == ("DECIMAL(12,2)", "SQL")
    assert first.scope == "database"
    assert first.body == "price * (1 + tax)"

    narrowed = await router.list_udfs(USER, database="finance")
    assert [f.name for f in narrowed.functions] == ["quarter"]
    assert narrowed.databases == ["finance", "sales"]


async def test_create_runs_create_function_in_the_callers_session(engine) -> None:
    answer = await router.create_udf(create_body(body="price * (1 + tax) -- it's net"), USER, None)
    expected = (
        'CREATE FUNCTION "sales"."public"."net_price"("price" DECIMAL(12,2), "tax" DECIMAL(4,2)) '
        "RETURNS DECIMAL(12,2) AS 'price * (1 + tax) -- it''s net'"
    )
    assert engine.statements == [(expected, "ANALYST")]
    assert engine.opened == [("alice", "", ACTOR)]
    assert answer == {"message": "Function created", "sql": expected}


async def test_create_in_a_named_schema(engine) -> None:
    await router.create_udf(create_body(schema_name="fiscal", args=[]), USER, None)
    assert engine.statements[0][0].startswith('CREATE FUNCTION "sales"."fiscal"."net_price"() ')


@pytest.mark.parametrize(
    ("extra", "message"),
    [
        ({"function_type": "java"}, "SQL functions only"),
        ({"function_type": "python"}, "SQL functions only"),
        ({"scope": "global"}, "belongs to a schema"),
        ({"database": ""}, "named with its database"),
        ({"body": "  "}, "needs an expression"),
    ],
)
async def test_create_refuses_what_has_no_lakespace_form(engine, extra, message) -> None:
    with pytest.raises(GatewayFunctionError, match=message) as raised:
        await router.create_udf(create_body(**extra), USER, None)
    assert raised.value.status_code == 400
    assert engine.statements == []


async def test_create_refuses_an_unlisted_type_or_name_before_any_session(engine) -> None:
    with pytest.raises(InvalidIdentifierError):
        await router.create_udf(create_body(return_type="INT); DROP TABLE t; --"), USER, None)
    with pytest.raises(InvalidIdentifierError):
        await router.create_udf(create_body(args=[{"name": 'x"y', "type": "INT"}]), USER, None)
    assert engine.opened == []


async def test_a_gateway_refusal_is_reported(engine) -> None:
    engine.refuse = True
    with pytest.raises(GatewayFunctionError, match="LAKESPACE_PERMISSION_DENIED"):
        await router.create_udf(create_body(), USER, None)


async def test_drop_checks_the_function_then_drops_it_by_name(engine) -> None:
    engine.functions = [show_row("net_price")]
    answer = await router.drop_udf("sales", "net_price", USER, None, schema=None)
    assert engine.statements == [
        ("""SHOW USER FUNCTIONS LIKE 'net_price' IN SCHEMA "sales"."public\"""", "ANALYST"),
        ('DROP FUNCTION "sales"."public"."net_price"', "ANALYST"),
    ]
    assert answer["sql"] == 'DROP FUNCTION "sales"."public"."net_price"'


async def test_drop_of_a_function_the_role_cannot_see_is_not_found(engine) -> None:
    # LIKE matches `_` as any character: a near name is not the function.
    engine.functions = [show_row("netXprice")]
    with pytest.raises(Exception) as raised:
        await router.drop_udf("sales", "net_price", USER, None, schema="public")
    assert getattr(raised.value, "status_code", None) == 404
    assert [sql for sql, _ in engine.statements if sql.startswith("DROP")] == []


async def test_a_user_function_may_share_an_ai_functions_name(engine) -> None:
    # AI functions are the gateway's own (lakespace.ai_*), not schema functions.
    engine.functions = [show_row("ai_complete")]
    await router.drop_udf("sales", "ai_complete", USER, None, schema=None)
    assert engine.statements[-1][0] == 'DROP FUNCTION "sales"."public"."ai_complete"'


@starrocks_path
async def test_the_starrocks_session_is_not_opened_on_the_gateway(engine) -> None:
    sessions = [s async for s in router._starrocks_connection(USER)]
    assert sessions == [None]
    assert gateway.on_gateway()
