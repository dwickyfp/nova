"""Explorer lists and describes only what the caller's gateway session shows."""

from __future__ import annotations

import contextlib
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pyarrow as pa
import pytest
from fastapi import HTTPException

import app.modules.explorer.repository as repo_module
import app.modules.explorer.service as module

USER = {
    "username": "analyst",
    "encrypted_password": "encrypted",
    "active_role": "marketing",
    "assigned_roles": ["marketing"],
    "session_id": "login-1",
}

CREATED = datetime(2026, 12, 1, 8, 0, tzinfo=UTC)


def listed(database: str, schema: str, name: str, kind: str = "TABLE", columns=()):
    """One Flight SQL ``GetTables`` row as the gateway client returns it."""
    return SimpleNamespace(
        database=database,
        schema=schema,
        name=name,
        table_type=kind,
        columns=list(columns) or [pa.field("id", pa.int64(), nullable=False)],
    )


class FakeCursor:
    def __init__(self, session: FakeSession) -> None:
        self._session = session
        self._rows: list[dict] = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def execute(self, sql):
        self._session.executed.append(sql)
        for prefix, answer in self._session.answers.items():
            if sql.startswith(prefix):
                if isinstance(answer, Exception):
                    raise answer
                self._rows = answer
                return len(answer)
        self._rows = []
        return 0

    async def fetchall(self):
        return list(self._rows)


class FakeSession:
    """A caller's gateway session: a table listing and ``SHOW`` answers by prefix."""

    def __init__(self, tables=(), answers=None) -> None:
        self.tables = list(tables)
        self.answers = answers or {}
        self.executed: list[str] = []

    async def _tables(self, *_):
        return self.tables

    def cursor(self, *, dicts=False):
        assert dicts
        return FakeCursor(self)


def install_session(monkeypatch, session: FakeSession) -> list[dict]:
    opened: list[dict] = []

    @contextlib.asynccontextmanager
    async def fake(user):
        opened.append(user)
        yield repo_module.GatewayCallerMetadata(session)

    monkeypatch.setattr(module, "caller_metadata", fake)
    return opened


def install_store(monkeypatch, catalogs=None, objects=None):
    """Fake the LakeSpace Catalog store, which describes source catalogs."""
    store = {
        "list_catalogs": AsyncMock(return_value=catalogs or []),
        "list_objects": AsyncMock(return_value=objects or []),
    }
    for name, mock in store.items():
        monkeypatch.setattr(module.catalog_repo, name, mock)
    monkeypatch.setattr(module.entity_registry, "list", AsyncMock(return_value=[]))
    monkeypatch.setattr(module.semantic_view_service, "list", AsyncMock(return_value=[]))
    monkeypatch.setattr(module.feature_store, "list_views", AsyncMock(return_value=[]))
    monkeypatch.setattr(module, "_visible_streams", AsyncMock(return_value=[]))
    return store


SALES = [
    listed("lake", "analytics", "sales"),
    listed("lake", "analytics", "sales_view", "VIEW"),
]

SHOWN = {
    'SHOW TABLES IN SCHEMA "lake"."analytics"': [
        {"name": "sales", "owner_role": "SYSADMIN", "created_at": CREATED, "comment": "Orders"},
        # The listing decides what exists: a described table it did not list stays out.
        {"name": "salaries", "owner_role": "HR", "created_at": CREATED, "comment": None},
    ],
    'SHOW VIEWS IN SCHEMA "lake"."analytics"': [
        {"name": "sales_view", "owner_role": "ANALYST", "created_at": CREATED, "comment": "By day"},
    ],
    'SHOW USER FUNCTIONS IN SCHEMA "lake"."analytics"': [
        {
            "name": "net_revenue", "arguments": "(x DOUBLE)", "return_type": "DOUBLE",
            "language": "SQL", "body": "x * 0.9", "owner_role": "SYSADMIN",
            "created_at": CREATED, "comment": None,
        },
    ],
    'SHOW PIPES IN SCHEMA "lake"."analytics"': [
        {
            "name": "load_sales", "state": "RUNNING", "owner_role": "SYSADMIN",
            "definition": "COPY INTO lake.analytics.sales FROM @landing",
            "last_run_state": "SUCCEEDED", "created_at": CREATED,
        },
    ],
    'SHOW STAGES IN SCHEMA "lake"."analytics"': [
        {"name": "landing", "connection": None, "path": "", "created_at": CREATED},
    ],
    'SHOW TASKS IN SCHEMA "lake"."analytics"': [
        {
            "name": "nightly", "schedule": "USING CRON 0 6 * * * Asia/Jakarta",
            "overlap": "SKIP", "next_run_at": CREATED, "definition": "SELECT 1",
        },
    ],
}


@pytest.mark.asyncio
async def test_catalog_tree_comes_from_the_callers_session(monkeypatch):
    opened = install_session(
        monkeypatch,
        FakeSession([*SALES, listed("pg_sales", "public", "orders")]),
    )
    install_store(
        monkeypatch,
        catalogs=[
            {"name": "pg_sales", "catalog_type": "postgres", "managed": False,
             "source": "engine", "status": "ok", "last_sync_at": None},
            {"name": "hidden_lake", "managed": True, "source": "lakespace", "status": "ok"},
        ],
    )

    result = await module.ExplorerService().get_catalogs(USER)

    assert [(c.name, c.databases) for c in result.catalogs] == [
        ("lake", ["analytics"]),
        ("pg_sales", ["public"]),
    ]
    # The store describes catalogs; it never adds one the caller cannot list.
    assert result.catalogs[1].source == "engine"
    assert result.catalogs[1].sync_status == "ok"
    assert opened and all(session == USER for session in opened)


@pytest.mark.asyncio
async def test_hidden_database_returns_nothing_and_runs_no_show(monkeypatch):
    session = FakeSession(SALES, SHOWN)
    install_session(monkeypatch, session)
    install_store(monkeypatch)

    result = await module.ExplorerService().get_database_objects(
        "finance", catalog="lake", user=USER
    )

    assert result is None
    # Only the catalog's database listing is asked, as the caller's role; no
    # SHOW describes a database the role cannot list.
    assert session.executed == ['SHOW SCHEMAS IN DATABASE "lake"']


@pytest.mark.asyncio
async def test_a_new_empty_database_opens_with_no_objects(monkeypatch):
    session = FakeSession(
        SALES, {'SHOW SCHEMAS IN DATABASE "lake"': [{"name": "analytics"}, {"name": "q1"}]}
    )
    install_session(monkeypatch, session)
    install_store(monkeypatch)

    result = await module.ExplorerService().get_database_objects(
        "q1", catalog="lake", user=USER
    )

    assert result is not None
    assert (result.tables, result.views, result.functions, result.tasks) == ([], [], [], [])
    # The listing names no relation in it, so the catalog's database listing
    # admits it; every description is scoped to it.
    assert session.executed[0] == 'SHOW SCHEMAS IN DATABASE "lake"'
    assert all(
        sql == 'SHOW SCHEMAS IN DATABASE "lake"' or sql.endswith('IN SCHEMA "lake"."q1"')
        for sql in session.executed
    )
    assert any(sql.endswith('IN SCHEMA "lake"."q1"') for sql in session.executed)


@pytest.mark.asyncio
async def test_a_lakespace_schema_is_described_by_the_callers_show_statements(monkeypatch):
    session = FakeSession(SALES, SHOWN)
    install_session(monkeypatch, session)
    install_store(monkeypatch)

    result = await module.ExplorerService().get_database_objects(
        "analytics", catalog="lake", user=USER
    )

    assert [(t.name, t.comment, t.create_time) for t in result.tables] == [
        ("sales", "Orders", CREATED)
    ]
    assert [(v.name, v.definer) for v in result.views] == [("sales_view", "ANALYST")]
    assert result.materialized_views == []
    [fn] = result.functions
    assert (fn.name, fn.signature, fn.return_type, fn.language, fn.definer) == (
        "net_revenue", "(x DOUBLE)", "DOUBLE", "SQL", "SYSADMIN",
    )
    [pipe] = result.pipes
    assert (pipe.name, pipe.state, pipe.target_table, pipe.load_status) == (
        "load_sales", "RUNNING", "lake.analytics.sales", "SUCCEEDED",
    )
    [stage] = result.stages
    assert (stage.name, stage.storage_connection, stage.created_at) == ("landing", None, CREATED)
    [task] = result.tasks
    assert (task.name, task.schedule_expr, task.overlap_policy, task.next_run_at) == (
        "nightly", "USING CRON 0 6 * * * Asia/Jakarta", "SKIP", CREATED,
    )
    assert result.summary["tables"] == 1
    assert "routine_loads" not in result.summary
    # Every description is a SHOW scoped to the one schema, on the caller's session.
    assert all(sql.endswith('IN SCHEMA "lake"."analytics"') for sql in session.executed)


@pytest.mark.asyncio
async def test_a_show_the_gateway_refuses_hides_only_its_objects(monkeypatch):
    answers = {
        **SHOWN,
        'SHOW USER FUNCTIONS IN SCHEMA "lake"."analytics"': RuntimeError("not served yet"),
    }
    install_session(monkeypatch, FakeSession(SALES, answers))
    install_store(monkeypatch)

    result = await module.ExplorerService().get_database_objects(
        "analytics", catalog="lake", user=USER
    )

    assert result.functions == []
    assert [t.name for t in result.tables] == ["sales"]


@pytest.mark.asyncio
async def test_without_a_catalog_the_one_holding_the_database_is_used(monkeypatch):
    install_session(
        monkeypatch,
        FakeSession(
            [*SALES, listed("other", "public", "x"), listed("again", "public", "y")], SHOWN
        ),
    )
    install_store(monkeypatch)
    service = module.ExplorerService()

    assert [t.name for t in (await service.get_database_objects("analytics", user=USER)).tables] \
        == ["sales"]
    # Two catalogs hold "public": the request must say which.
    assert await service.get_database_objects("public", user=USER) is None


@pytest.mark.asyncio
async def test_external_catalog_lists_its_own_tables_without_lakespace_objects(monkeypatch):
    session = FakeSession([listed("pg_sales", "public", "orders")], SHOWN)
    install_session(monkeypatch, session)
    install_store(monkeypatch, catalogs=[{"name": "pg_sales", "catalog_type": "postgres"}])

    result = await module.ExplorerService().get_database_objects(
        "public", catalog="pg_sales", user=USER
    )

    assert [t.name for t in result.tables] == ["orders"]
    assert (result.views, result.stages, result.pipes, result.tasks, result.functions) == (
        [], [], [], [], [],
    )
    assert session.executed == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("method", "name"),
    [
        ("get_table_detail", "salaries"),
        ("get_view_detail", "salary_view"),
        ("get_function_detail", "secret_fn"),
        ("get_pipe_detail", "load_salaries"),
    ],
)
async def test_detail_of_an_object_the_caller_cannot_list_is_none(monkeypatch, method, name):
    install_session(monkeypatch, FakeSession(SALES, SHOWN))
    install_store(monkeypatch)

    result = await getattr(module.ExplorerService(), method)(
        "analytics", name, user=USER, catalog="lake"
    )

    assert result is None


@pytest.mark.asyncio
async def test_details_come_from_the_callers_listing(monkeypatch):
    columns = [pa.field("id", pa.int64(), nullable=False), pa.field("day", pa.date32())]
    install_session(
        monkeypatch,
        FakeSession(
            [listed("lake", "analytics", "sales"),
             listed("lake", "analytics", "sales_view", "VIEW", columns)],
            SHOWN,
        ),
    )
    install_store(monkeypatch)
    service = module.ExplorerService()

    table = await service.get_table_detail("analytics", "sales", user=USER, catalog="lake")
    view = await service.get_view_detail("analytics", "sales_view", user=USER, catalog="lake")
    function = await service.get_function_detail(
        "analytics", "net_revenue", user=USER, catalog="lake"
    )
    pipe = await service.get_pipe_detail("analytics", "load_sales", user=USER, catalog="lake")

    assert (table.catalog, [c.name for c in table.columns]) == ("lake", ["id"])
    assert not hasattr(table, "partitions")
    assert (view.catalog, view.definer, view.comment) == ("lake", "ANALYST", "By day")
    assert [(c.name, c.is_nullable) for c in view.columns] == [("id", "NO"), ("day", "YES")]
    assert (function.definition, function.function_type) == ("x * 0.9", "SQL")
    assert (pipe.create_ddl, pipe.properties["OWNER_ROLE"]) == (
        "COPY INTO lake.analytics.sales FROM @landing", "SYSADMIN",
    )


@pytest.mark.asyncio
async def test_table_history_says_unavailable_on_the_gateway(monkeypatch):
    install_session(monkeypatch, FakeSession(SALES, SHOWN))
    install_store(monkeypatch)

    history = await module.ExplorerService().table_history(
        "analytics", "sales", user=USER, catalog="lake"
    )

    assert history.available is False


@pytest.mark.asyncio
async def test_router_answers_404_for_a_database_the_caller_cannot_see(monkeypatch):
    from app.modules.explorer import router

    monkeypatch.setattr(
        router.explorer_service, "get_database_objects", AsyncMock(return_value=None)
    )
    with pytest.raises(HTTPException) as missing:
        await router.list_database_objects("finance", USER)
    assert missing.value.status_code == 404


@pytest.mark.asyncio
async def test_external_tables_are_described_by_the_store(monkeypatch):
    install_session(
        monkeypatch,
        FakeSession([listed("lake_ext", "sales", "orders"), listed("lake_ext", "sales", "stale")]),
    )
    install_store(
        monkeypatch,
        catalogs=[{"name": "lake_ext", "catalog_type": "iceberg"}],
        objects=[
            {"object_name": "orders", "object_type": "table", "comment": "Orders", "row_count": 12},
            {"object_name": "secret", "object_type": "table", "comment": "Not listed"},
        ],
    )

    result = await module.ExplorerService().get_database_objects(
        "sales", catalog="lake_ext", user=USER
    )

    assert [(t.name, t.comment, t.row_count) for t in result.tables] == [
        ("orders", "Orders", 12),
        ("stale", None, None),
    ]


@pytest.mark.asyncio
async def test_source_catalog_relations_are_grouped_by_their_source_kind(monkeypatch):
    install_session(
        monkeypatch,
        FakeSession([
            listed("pg_shop", "public", name)
            for name in ("orders", "jakarta_orders", "customers", "city_totals", "unsynced")
        ]),
    )
    install_store(
        monkeypatch,
        catalogs=[{"name": "pg_shop", "catalog_type": "postgres"}],
        objects=[
            {"object_name": "orders", "object_type": "table", "engine": "Partitioned table"},
            {"object_name": "customers", "object_type": "table", "engine": "JDBC"},
            {"object_name": "jakarta_orders", "object_type": "view", "engine": "View"},
            {
                "object_name": "city_totals",
                "object_type": "materialized_view",
                "engine": "Materialized view",
            },
        ],
    )
    entities = AsyncMock(return_value=[])
    monkeypatch.setattr(module.entity_registry, "list", entities)

    result = await module.ExplorerService().get_database_objects(
        "public", catalog="pg_shop", user=USER
    )

    # The engine's generic "JDBC" is not a kind: an unclassified relation has none.
    assert [(t.name, t.engine) for t in result.tables] == [
        ("customers", None),
        ("orders", "Partitioned table"),
        ("unsynced", None),
    ]
    assert [v.name for v in result.views] == ["jakarta_orders"]
    assert [m.name for m in result.materialized_views] == ["city_totals"]
    # A source catalog only provides data; LakeSpace's core objects live in LakeSpace.
    assert (result.stages, result.pipes, result.tasks, result.functions) == ([], [], [], [])
    assert (result.entities, result.semantic_views, result.feature_views) == ([], [], [])
    entities.assert_not_awaited()


@pytest.mark.asyncio
async def test_catalogs_carry_their_source_and_groups(monkeypatch):
    install_session(
        monkeypatch,
        FakeSession([
            listed("lake", "analytics", "sales"),
            listed("pg_shop", "public", "orders"),
            listed("pg_shop", "pg_catalog", "pg_class"),
            listed("raw_jdbc", "x", "y"),
        ]),
    )
    install_store(
        monkeypatch,
        catalogs=[
            {"name": "pg_shop", "catalog_type": "postgres", "managed": True, "source": "lakespace"},
            {"name": "raw_jdbc", "catalog_type": "jdbc"},
        ],
    )

    catalogs = {c.name: c for c in (await module.ExplorerService().get_catalogs(USER)).catalogs}

    assert (catalogs["lake"].source_type, catalogs["lake"].source_label) == (
        "internal",
        "LakeSpace",
    )
    assert "stages" in catalogs["lake"].object_groups
    assert (catalogs["pg_shop"].source_type, catalogs["pg_shop"].source_label) == (
        "postgres",
        "PostgreSQL",
    )
    assert catalogs["pg_shop"].object_groups == ["tables", "views", "materialized_views"]
    # Postgres's own catalog schema is not a database people query.
    assert catalogs["pg_shop"].databases == ["public"]
    assert catalogs["raw_jdbc"].source_label == "JDBC"


@pytest.mark.asyncio
async def test_a_connection_backed_catalog_names_its_sign_in_method_only(monkeypatch):
    install_session(
        monkeypatch,
        FakeSession([
            listed("snowflake_prod", "ANALYTICS", "T"),
            listed("pg_shop", "public", "orders"),
        ]),
    )
    install_store(
        monkeypatch,
        catalogs=[
            {"name": "snowflake_prod", "catalog_type": "snowflake", "managed": True,
             "source": "lakespace", "properties": {"lakespace.connection": "sf_conn"}},
            {"name": "pg_shop", "catalog_type": "postgres", "managed": True, "source": "lakespace",
             "properties": {}},
        ],
    )

    catalogs = {c.name: c for c in (await module.ExplorerService().get_catalogs(USER)).catalogs}

    assert catalogs["snowflake_prod"].sign_in_method == "access token"
    # Recorded without a connection: nothing to name.
    assert catalogs["pg_shop"].sign_in_method is None
    assert "sf_conn" not in catalogs["snowflake_prod"].model_dump_json()
