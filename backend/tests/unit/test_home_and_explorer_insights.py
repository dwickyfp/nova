"""Home figures, pins and layout; explorer usage, access and routine loads.

Every figure is read as the caller: audit RLS decides which statements count,
Data Access rules are shown in full only to a security administrator, and a
relation the caller's session does not list answers nothing.
"""

from __future__ import annotations

import contextlib
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock
from zoneinfo import ZoneInfo

import pytest
from pydantic import ValidationError

import app.modules.explorer.access as access_module
import app.modules.explorer.repository as repo_module
import app.modules.explorer.service as explorer_module
import app.modules.explorer.usage as usage_module
import app.modules.home.service as home
from app.core.metadata_db import MetadataPermissionDenied
from app.modules.home.schemas import HomeLayout, Pin, Pins

USER = {
    "username": "dwicky",
    "encrypted_password": "encrypted",
    "active_role": "ANALYST",
    "assigned_roles": ["ANALYST"],
    "session_id": "login-1",
    "security_context_version": 1,
}
ADMIN = {**USER, "active_role": "SECURITYADMIN", "assigned_roles": ["SECURITYADMIN"]}
NOW = datetime(2026, 12, 1, 9, 30, tzinfo=UTC)


# ── Home windows and text ──────────────────────────────────────────────


def test_today_compares_with_the_same_stretch_of_yesterday():
    (start, end), (before_start, before_end) = home.windows("today", NOW, ZoneInfo("Asia/Jakarta"))
    assert start.isoformat() == "2026-12-01T00:00:00+07:00"
    assert end == NOW
    assert before_start == start - timedelta(days=1)
    assert before_end == end - timedelta(days=1)


def test_seven_days_compare_with_the_seven_before():
    (start, end), (before_start, before_end) = home.windows("7d", NOW, ZoneInfo("UTC"))
    assert end - start == timedelta(days=7)
    assert before_end == start and before_start == start - timedelta(days=7)


def test_unknown_time_zone_is_refused():
    with pytest.raises(Exception) as caught:
        home._zone("Mars/Olympus")
    assert getattr(caught.value, "status_code", None) == 422


@pytest.mark.parametrize(
    ("event", "text"),
    [
        (
            {"event_type": "security_admin", "action": "GRANT_ROLE", "object_name": "FINANCE:maya"},
            "granted FINANCE to maya",
        ),
        (
            {"event_type": "ml", "action": "train", "object_name": "churn_model"},
            "trained churn_model",
        ),
        (
            {
                "event_type": "task_graph_run",
                "action": "GRAPH_RUN_SUCCESS",
                "object_name": "run-1",
                "database_name": "sales_db.public.daily_revenue_rollup",
            },
            "daily_revenue_rollup finished",
        ),
        ({"event_type": "security_admin", "action": "UNKNOWN", "object_name": "x"}, None),
    ],
)
def test_activity_sentences(event, text):
    assert home._activity_text(event) == text


def test_pins_drop_duplicates_and_refuse_too_many():
    pins = Pins(
        items=[Pin(kind="file", id="a"), Pin(kind="file", id="a"), Pin(kind="agent", id="a")]
    )
    assert [(p.kind, p.id) for p in pins.items] == [("file", "a"), ("agent", "a")]
    with pytest.raises(ValidationError):
        Pins(items=[Pin(kind="file", id=str(i)) for i in range(13)])
    with pytest.raises(ValidationError):
        Pin(kind="table", id="x")


def test_layout_must_name_every_section_once():
    assert HomeLayout().hidden == ["suggestions"]
    with pytest.raises(ValidationError):
        HomeLayout(order=["metrics"])


@pytest.mark.asyncio
async def test_unreadable_pins_fall_back_to_none(monkeypatch):
    monkeypatch.setattr(home, "read_value", AsyncMock(return_value="not json"))
    assert (await home.get_pins(USER)).items == []
    monkeypatch.setattr(home, "read_value", AsyncMock(side_effect=RuntimeError("down")))
    assert (await home.get_layout(USER)) == HomeLayout()


@pytest.mark.asyncio
async def test_pins_are_saved_as_the_callers_own_preference(monkeypatch):
    write = AsyncMock(return_value={})
    monkeypatch.setattr(home, "write_values", write)
    pins = Pins(items=[Pin(kind="dashboard", id="d1")])
    assert await home.put_pins(USER, pins) == pins
    actor, owner, values = write.await_args.args
    assert actor.principal == "dwicky" and owner == "dwicky"
    assert set(values) == {"home.pins"}


@pytest.mark.asyncio
async def test_refused_preference_key_reports_the_pending_update(monkeypatch):
    monkeypatch.setattr(home, "write_values", AsyncMock(side_effect=MetadataPermissionDenied()))
    with pytest.raises(home.HomePreferencesUnavailable) as caught:
        await home.put_layout(USER, HomeLayout())
    assert caught.value.status_code == 503


# ── Explorer usage ─────────────────────────────────────────────────────


def test_statement_names_a_relation_alone_or_qualified():
    names = usage_module.names_relation
    assert names("SELECT * FROM orders", "sales_db", "orders", "sales_db")
    assert names("select * from `sales_db`.`orders`", "sales_db", "orders", None)
    assert names("SELECT * FROM sales_db.orders", "sales_db", "orders", "ml_db")
    assert not names("SELECT * FROM orders", "sales_db", "orders", "ml_db")
    assert not names("SELECT * FROM orders_archive", "sales_db", "orders", "sales_db")
    assert not names("SELECT * FROM other.orders", "sales_db", "orders", "sales_db")


def test_repeated_statements_group_without_their_literals():
    shape = usage_module.shape
    assert shape("SELECT * FROM orders WHERE id = 7") == shape(
        "SELECT *  FROM orders WHERE id = 12"
    )
    assert "'" not in shape("SELECT * FROM orders WHERE channel = 'web'")


@pytest.mark.parametrize(
    ("sql", "text"),
    [
        ("ALTER TABLE orders ADD COLUMN discount DECIMAL(18,2)", "Column discount added"),
        ("alter table orders drop column note", "Column note dropped"),
        ("ALTER TABLE orders COMMENT 'x'", "Comment edited"),
        ("TRUNCATE TABLE orders", "Table truncated"),
        ("SELECT 1", None),
    ],
)
def test_schema_changes_read_as_plain_text(sql, text):
    assert usage_module.describe_change(sql) == text


@pytest.mark.parametrize(
    ("sql", "event_database", "text"),
    [
        (
            "CREATE STREAM sales_db.orders_changes ON TABLE orders",
            None,
            "Created stream orders_changes",
        ),
        ("drop table if exists orders_tmp", "sales_db", "Dropped table orders_tmp"),
        ("CREATE OR REPLACE VIEW `sales_db`.`v_open` AS SELECT 1", None, "Created view v_open"),
        ("CREATE MATERIALIZED VIEW mv_x AS SELECT 1", "sales_db", "Created materialized view mv_x"),
        ("ALTER TABLE finance_db.ledger ADD COLUMN x INT", "sales_db", None),
        ("DROP TABLE orders_tmp", "finance_db", None),
        ("DROP TABLE orders_tmp", None, None),
        ("SELECT 1", "sales_db", None),
    ],
)
def test_schema_ddl_names_the_object_only_in_its_database(sql, event_database, text):
    assert usage_module.schema_change(sql, "sales_db", event_database) == text


@pytest.mark.asyncio
async def test_database_usage_lists_recent_schema_changes_newest_first(monkeypatch):
    older, newer = NOW - timedelta(days=3), NOW - timedelta(hours=2)

    async def events(user, database, words, since):
        if words == ("CREATE", "DROP", "ALTER"):
            stream = "CREATE STREAM orders_changes ON TABLE orders"
            return [
                {"event_time": older, "user_name": "jon", "sql_text": stream,
                 "database_name": "sales_db", "status": "SUCCESS"},
                {"event_time": newer, "user_name": "sara",
                 "sql_text": "DROP TABLE sales_db.orders_tmp",
                 "database_name": None, "status": "SUCCESS"},
                {"event_time": newer, "user_name": "sara", "sql_text": "DROP TABLE sales_db.nope",
                 "database_name": None, "status": "ERROR"},
            ]
        return []

    monkeypatch.setattr(usage_module, "_events", events)
    result = await usage_module.database_usage(
        USER, "default_catalog", "sales_db", ["orders"], 30, {}, {}, NOW
    )
    assert [(c.text, c.user_name) for c in result.changes] == [
        ("Dropped table orders_tmp", "sara"),
        ("Created stream orders_changes", "jon"),
    ]


@pytest.mark.asyncio
async def test_table_usage_counts_statements_roles_people_and_writes(monkeypatch):
    day = NOW - timedelta(hours=1)
    events = [
        {
            "event_time": day,
            "user_name": "dwicky",
            "active_role": "ANALYST",
            "sql_text": "SELECT * FROM orders WHERE id = 1",
            "rows_affected": 1,
            "database_name": "sales_db",
            "status": "SUCCESS",
        },
        {
            "event_time": day,
            "user_name": "dwicky",
            "active_role": "ANALYST",
            "sql_text": "SELECT * FROM orders WHERE id = 2",
            "rows_affected": 1,
            "database_name": "sales_db",
            "status": "SUCCESS",
        },
        {
            "event_time": day,
            "user_name": "sara",
            "active_role": "SALES_ETL",
            "sql_text": "INSERT INTO sales_db.orders VALUES (1)",
            "rows_affected": 40,
            "database_name": None,
            "status": "SUCCESS",
        },
        {
            "event_time": day,
            "user_name": "sara",
            "active_role": "SALES_ETL",
            "sql_text": "SELECT * FROM orders_archive",
            "rows_affected": 5,
            "database_name": "sales_db",
            "status": "SUCCESS",
        },
    ]
    monkeypatch.setattr(usage_module, "_events", AsyncMock(return_value=events))
    monkeypatch.setattr(usage_module, "_catalog_changes", AsyncMock(return_value=[]))
    result = await usage_module.table_usage(USER, "default_catalog", "sales_db", "orders", 7, NOW)
    assert result.total_queries == 3 and result.readers == 2
    assert result.scope == "own"
    assert result.top_queries[0].count == 2
    assert [(r.label, r.count) for r in result.top_roles] == [("ANALYST", 2), ("SALES_ETL", 1)]
    assert len(result.writes_per_day) == 7 and result.writes_per_day[-1].value == 40
    assert result.median_ms is None and result.slowest_ms is None


@pytest.mark.asyncio
async def test_table_usage_reports_median_and_slowest_time(monkeypatch):
    events = [
        {"event_time": NOW, "user_name": "dwicky", "active_role": "ANALYST",
         "sql_text": "SELECT * FROM orders", "rows_affected": 1, "database_name": "sales_db",
         "status": "SUCCESS", "duration_ms": ms}
        for ms in (400, 120, 6100)
    ] + [{"event_time": NOW, "user_name": "dwicky", "active_role": "ANALYST",
          "sql_text": "SELECT 1 FROM orders", "rows_affected": 1, "database_name": "sales_db",
          "status": "SUCCESS", "duration_ms": None}]
    monkeypatch.setattr(usage_module, "_events", AsyncMock(return_value=events))
    monkeypatch.setattr(usage_module, "_catalog_changes", AsyncMock(return_value=[]))
    result = await usage_module.table_usage(USER, "default_catalog", "sales_db", "orders", 7, NOW)
    assert (result.median_ms, result.slowest_ms) == (400, 6100)


@pytest.mark.asyncio
async def test_usage_of_a_relation_the_caller_cannot_list_is_not_read(monkeypatch):
    monkeypatch.setattr(
        explorer_module.explorer_service, "_visible_relations", AsyncMock(return_value={})
    )
    read = AsyncMock()
    monkeypatch.setattr(usage_module, "_events", read)
    assert (
        await explorer_module.explorer_service.table_usage("sales_db", "orders", user=USER) is None
    )
    assert (
        await explorer_module.explorer_service.table_access("sales_db", "orders", user=USER) is None
    )
    read.assert_not_awaited()


# ── Explorer access ────────────────────────────────────────────────────

POLICIES = [
    {
        "name": "nova-managed/orders_read",
        "policyType": 0,
        "isEnabled": True,
        "createdBy": "jon",
        "resources": {
            "catalog": {"values": ["default_catalog"]},
            "database": {"values": ["sales_db"]},
            "table": {"values": ["orders"]},
        },
        "policyItems": [
            {"roles": ["ANALYST"], "accesses": [{"type": "select", "isAllowed": True}]},
            {"roles": ["SALES_ETL"], "accesses": [{"type": "select"}, {"type": "insert"}]},
        ],
    },
    {
        "name": "nova-managed/other",
        "policyType": 0,
        "isEnabled": True,
        "resources": {
            "catalog": {"values": ["default_catalog"]},
            "database": {"values": ["sales_db"]},
            "table": {"values": ["returns"]},
        },
        "policyItems": [{"roles": ["FINANCE"], "accesses": [{"type": "select"}]}],
    },
    {
        "name": "nova-managed/orders_email_mask",
        "policyType": 1,
        "isEnabled": True,
        "updateTime": 1764547200000,
        "resources": {
            "catalog": {"values": ["default_catalog"]},
            "database": {"values": ["sales_db"]},
            "table": {"values": ["orders"]},
            "column": {"values": ["email"]},
        },
        "dataMaskPolicyItems": [
            {"roles": ["ANALYST", "SALES_READ"], "dataMaskInfo": {"dataMaskType": "MASK"}},
            {"roles": ["FINANCE_STEWARD"], "dataMaskInfo": {"dataMaskType": "MASK_NONE"}},
        ],
    },
    {
        "name": "nova-managed/orders_region_filter",
        "policyType": 2,
        "isEnabled": True,
        "description": "Rows in each person's regions",
        "resources": {
            "catalog": {"values": ["default_catalog"]},
            "database": {"values": ["sales_db"]},
            "table": {"values": ["orders"]},
        },
        "rowFilterPolicyItems": [
            {"roles": ["SALES_READ"], "rowFilterInfo": {"filterExpr": "region=1"}}
        ],
    },
]
ROLES = [
    {"name": "ANALYST", "users": [{"name": "a"}, {"name": "b"}], "roles": [{"name": "FINANCE"}]},
    {"name": "SALES_ETL", "users": [{"name": "s"}]},
]


def test_access_lists_grants_inheritance_masks_and_filters():
    grants, rules = access_module.describe(POLICIES, ROLES, "default_catalog", "sales_db", "orders")
    by_role = {grant.role: grant for grant in grants}
    assert by_role["ANALYST"].privileges == ["SELECT"] and by_role["ANALYST"].members == 2
    assert by_role["ANALYST"].how == "Direct grant" and by_role["ANALYST"].granted_by == "jon"
    assert by_role["FINANCE"].how == "Via ANALYST"
    assert by_role["SALES_ETL"].privileges == ["INSERT", "SELECT"]
    mask = next(rule for rule in rules if rule.kind == "mask")
    assert mask.name == "orders_email_mask" and mask.target == "email"
    assert mask.roles == ["ANALYST", "SALES_READ"] and mask.except_roles == ["FINANCE_STEWARD"]
    row_filter = next(rule for rule in rules if rule.kind == "row_filter")
    assert row_filter.target == "Rows in each person's regions"


@pytest.mark.asyncio
async def test_non_admin_sees_only_what_applies_to_their_role(monkeypatch):
    monkeypatch.setattr(
        access_module.access_control_service,
        "list_managed_policies",
        AsyncMock(return_value=POLICIES),
    )
    monkeypatch.setattr(
        access_module.access_control_service, "list_roles", AsyncMock(return_value=ROLES)
    )
    own = await access_module.table_access(USER, "default_catalog", "sales_db", "orders")
    assert own.scope == "own"
    assert [grant.role for grant in own.grants] == ["ANALYST"]
    assert [(rule.kind, rule.roles, rule.except_roles) for rule in own.rules] == [
        ("mask", ["ANALYST"], [])
    ]
    every = await access_module.table_access(ADMIN, "default_catalog", "sales_db", "orders")
    assert every.scope == "all" and len(every.grants) == 3 and len(every.rules) == 2
    badges = await access_module.policy_badges(
        USER, "default_catalog", "sales_db", ["orders", "returns"]
    )
    assert badges == {"orders": ["Masked"]}


# ── Routine load status from the engine ───────────────────────────────


@pytest.mark.asyncio
async def test_routine_load_status_reads_counters_and_partition_lag(monkeypatch):
    class Admin:
        async def execute(self, sql, params=None):
            assert sql == "SHOW ALL ROUTINE LOAD FOR `sales_db`.`orders_from_kafka`"
            return {
                "columns": [
                    "Id",
                    "State",
                    "Statistic",
                    "Progress",
                    "LatestSourcePosition",
                    "ErrorLogUrls",
                    "ReasonOfStateChanged",
                ],
                "rows": [
                    [
                        "7",
                        "RUNNING",
                        '{"loadedRows": 61200000, "errorRows": 14}',
                        '{"0": "100", "1": "50"}',
                        '{"0": "220", "1": "1290"}',
                        "",
                        "",
                    ]
                ],
            }

    monkeypatch.setattr(repo_module, "_admin", lambda: Admin())
    status = await repo_module.explorer_repo.routine_load_status("sales_db", "orders_from_kafka")
    assert status["engine_state"] == "RUNNING"
    assert status["loaded_rows"] == 61_200_000 and status["error_rows"] == 14
    assert status["partitions"] == [{"partition": "0", "lag": 120}, {"partition": "1", "lag": 1240}]
    assert status["error_urls"] == []


@pytest.mark.asyncio
async def test_routine_load_into_a_hidden_table_is_not_shown(monkeypatch):
    job = {
        "job_name": "j",
        "table_name": "secret",
        "connection_name": "k",
        "topic": "t",
        "data_format": "json",
        "owner_role": "DATA_ENG",
        "state": "ACTIVE",
    }

    class Repo:
        async def live_job(self, database, name):
            return job

        async def latest_job(self, database, name):
            return job

    @contextlib.asynccontextmanager
    async def transaction(actor, read_only=False):
        yield Repo()

    import app.modules.routine_load.repository as rl_repo

    monkeypatch.setattr(rl_repo, "routine_load_transaction", transaction)
    monkeypatch.setattr(
        explorer_module.explorer_service,
        "_visible_relations",
        AsyncMock(return_value={"orders": "BASE TABLE"}),
    )
    status = AsyncMock(return_value={})
    monkeypatch.setattr(explorer_module.explorer_repo, "routine_load_status", status)
    assert (
        await explorer_module.explorer_service.get_routine_load_detail("sales_db", "j", user=USER)
        is None
    )
    status.assert_not_awaited()
    # The load progress of a hidden table is not read either (frame 04n).
    import app.modules.pipes.insights as pipe_insights

    progress = AsyncMock(return_value={})
    monkeypatch.setattr(pipe_insights, "table_load_progress", progress)
    assert (
        await explorer_module.explorer_service.routine_load_progress("sales_db", "j", user=USER)
        is None
    )
    progress.assert_not_awaited()
    job["table_name"] = "orders"
    assert (
        await explorer_module.explorer_service.routine_load_progress("sales_db", "j", user=USER)
        == {}
    )
    progress.assert_awaited_once_with(USER, "sales_db", "orders", tz=None)


@pytest.mark.asyncio
async def test_failed_task_figure_counts_only_visible_graphs_in_the_window(monkeypatch):
    import app.modules.task_orchestration.router as tasks

    class Access:
        def __init__(self, repository, user):
            pass

        async def visible_graph_ids(self):
            return ["sales_db.daily_revenue_rollup"]

    runs = [
        {"state": "failed", "started_at": NOW - timedelta(hours=1)},
        {"state": "success", "started_at": NOW - timedelta(hours=2)},
        {"state": "failed", "started_at": (NOW - timedelta(hours=3)).isoformat()},
        {"state": "failed", "started_at": NOW - timedelta(days=2)},
    ]
    page = AsyncMock(return_value=runs)
    monkeypatch.setattr(tasks, "_GraphAccess", Access)
    monkeypatch.setattr(tasks._repository, "list_graph_runs_page", page)
    assert await tasks.failed_graph_runs(USER, NOW - timedelta(days=1), NOW) == 2
    assert page.await_args.args == ("sales_db.daily_revenue_rollup",)


def test_today_can_compare_with_the_same_day_last_week():
    (start, end), (before_start, before_end) = home.windows(
        "today", NOW, ZoneInfo("UTC"), "last_week"
    )
    assert before_start == start - timedelta(days=7) and before_end == end - timedelta(days=7)


@pytest.mark.asyncio
async def test_summary_counts_the_callers_own_statements_and_tokens(monkeypatch):
    class Reader:
        def __init__(self, connection):
            pass

        async def summary(self, selection):
            assert selection.user_name == "dwicky" and selection.event_type == "query"
            return {"total": 5}

        async def buckets(self, selection, unit):
            raise AssertionError("rows returned are not rows scanned")

    class Connection:
        async def execute(self, sql, params):
            assert params[0] == "dwicky"

            class Cursor:
                async def fetchone(self):
                    return {"tokens": 1200}

            return Cursor()

    class Scope:
        connection = Connection()

    @contextlib.asynccontextmanager
    async def transaction(actor, read_only=False):
        yield Scope()

    import app.modules.task_orchestration.router as tasks

    monkeypatch.setattr(home, "AuditReader", Reader)
    monkeypatch.setattr(home, "metadata_transaction", transaction)
    monkeypatch.setattr(tasks, "failed_graph_runs", AsyncMock(side_effect=[3, 5]))
    result = await home.summary(USER, "today", "UTC", NOW)
    assert result.queries.value == 5
    # Rows scanned come only from engine statistics; none here, so the figure is unknown.
    assert (result.rows.value, result.rows.previous) == (None, None)
    assert result.ai_tokens.value == 1200
    assert (result.failed_tasks.value, result.failed_tasks.previous) == (3, 5)


# ── Load history from the snapshot log (frame 04) ───────────────────────────


def test_snapshot_summary_reads_as_map_or_json_text():
    when = datetime(2026, 12, 4, 6, tzinfo=UTC)
    as_map = explorer_module._snapshot(
        (when, "append", {"added-records": "1200", "total-records": "48210904"}))
    assert (as_map.added_records, as_map.total_records, as_map.deleted_records) \
        == (1200, 48210904, None)
    as_text = explorer_module._snapshot((when, "delete", '{"deleted-records": "12"}'))
    assert as_text.operation == "delete" and as_text.deleted_records == 12
    assert explorer_module._snapshot((when, "append", "not json")).added_records is None
    assert explorer_module._snapshot(("yesterday", "append", {})) is None


class _SnapshotMeta:
    def __init__(self, rows):
        self.rows = rows
        self.asked = []

    async def snapshots(self, catalog, database, table):
        self.asked.append((catalog, database, table))
        return self.rows


@pytest.mark.parametrize("rows, available", [
    ([(datetime(2026, 12, 4, tzinfo=UTC), "append", {"added-records": "5"})], True),
    (None, False),
])
async def test_table_history_reads_the_log_as_the_caller(monkeypatch, rows, available):
    meta = _SnapshotMeta(rows)
    monkeypatch.setattr(explorer_module.explorer_service, "_visible_relations",
                        AsyncMock(return_value={"orders": "BASE TABLE"}))

    @contextlib.asynccontextmanager
    async def caller(user):
        assert user["username"] == "dwicky"
        yield meta

    monkeypatch.setattr(explorer_module, "caller_metadata", caller)
    result = await explorer_module.explorer_service.table_history(
        "sales_db", "orders", user={"username": "dwicky"}, catalog="lake")
    assert result.available is available
    assert meta.asked == [("lake", "sales_db", "orders")]
    assert [s.added_records for s in result.snapshots] == ([5] if available else [])


async def test_history_of_a_relation_the_caller_cannot_list_is_not_read(monkeypatch):
    monkeypatch.setattr(explorer_module.explorer_service, "_visible_relations",
                        AsyncMock(return_value={}))
    monkeypatch.setattr(explorer_module, "caller_metadata", None)
    assert await explorer_module.explorer_service.table_history(
        "sales_db", "orders", user={"username": "dwicky"}) is None


@pytest.mark.parametrize("name, service", [
    ("lakespace.svc", True), ("svc_loader", True), ("nova_stream_writer", True),
    ("sara", False), ("Revenue Analyst", False), ("svcadmin", False),
])
def test_service_users_follow_the_naming_convention(name, service):
    assert usage_module.is_service_user(name) is service
