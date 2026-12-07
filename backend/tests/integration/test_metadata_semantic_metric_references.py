"""0096: where each Semantic View metric is used, on the real PG17 fixture.

A place uses a metric when its definition names it: an agent answering from the
view, a dashboard whose charts reach a semantic dataset selecting the metric, a
SQL file whose saved text names it. The count covers everyone; the list names
only what the caller can open.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from uuid import uuid4

import psycopg
import pytest
from psycopg.rows import dict_row

from app.core.metadata_db import MetadataDatabase, MetadataPermissionDenied
from app.core.metadata_schema import MIGRATION_DIRECTORY, load_migrations
from app.modules.access_control.security_context import SecurityContext
from app.modules.agents.metadata_repository import AgentMetadataRepository
from app.modules.intelligence.metadata_repository import IntelligenceMetadataRepository
from app.modules.intelligence.metric_reference_backfill import backfill
from app.modules.intelligence.metric_references import extract_metric_references
from app.modules.viz.canvas import dashboard_definition
from app.modules.viz.contracts.commands import DeleteRequest
from app.modules.workspaces.metadata_files import WorkspaceFileRepository
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_viz import viz  # noqa: F401
from tests.integration.test_metadata_workspaces import session
from tests.unit.test_native_viz_bindings import chart, dataset

pytestmark = pytest.mark.metadata_pg

METRICS = ["net_revenue", "orders", "refund_rate"]


@asynccontextmanager
async def connection(viz, name="owner", role="ANALYST", workload="web"):  # noqa: F811
    user = session(name, active=role)
    database = MetadataDatabase(viz.environment.role_config("lakespace_meta_" + workload))
    await database.open(schema_version=len(load_migrations()), metadata_epoch=viz.epoch)
    try:
        async with database.transaction(SecurityContext.from_session(user)) as conn:
            yield conn, user
    finally:
        await database.close()


async def semantic_view(viz, name="sales_analytics"):  # noqa: F811
    view_id = str(uuid4())
    async with connection(viz) as (conn, user):
        repo = IntelligenceMetadataRepository(conn, SecurityContext.from_session(user))
        await repo.create_view(
            catalog="default_catalog", database="sales_db", schema="sales_db", name=name,
            view_id=view_id, fingerprint="f" * 64,
            definition={"version": "0.1.1", "name": name, "datasets": [],
                        "metrics": [{"name": metric} for metric in METRICS]},
        )
    return view_id


async def agent(viz, agent_id, owner, views, *, shared_with=None):  # noqa: F811
    async with connection(viz, owner) as (conn, user):
        repo = AgentMetadataRepository(conn, SecurityContext.from_session(user))
        await repo.create_agent(
            {"name": f"Agent {agent_id}", "semantic_view_ids": views,
             "visibility": "shared" if shared_with else "private"},
            agent_id=agent_id, config_revision="r1")
        if shared_with:
            await repo.replace_agent_roles(agent_id, {shared_with: "USAGE"})


async def delete_agent(viz, agent_id, owner="owner"):  # noqa: F811
    async with connection(viz, owner) as (conn, user):
        assert await AgentMetadataRepository(
            conn, SecurityContext.from_session(user)).delete_agent(agent_id)


async def semantic_dashboard(viz, view_id, metrics):  # noqa: F811
    source = dataset(source={
        "kind": "semantic_model", "model_id": view_id, "model_revision": 1,
        "model_fingerprint": "b" * 64, "metrics": metrics, "dimensions": ["region"],
        "database": "sales_db", "dependencies": [{
            "kind": "table", "catalog": "default_catalog", "database": "sales_db",
            "object_name": "orders", "physical_id": "orders-id"}],
    })
    figure = chart(source, dataset_revision=1)
    board = dashboard_definition({
        "dashboard_id": str(uuid4()), "title": "Regional sales", "pages": [{
            "page_id": str(uuid4()), "title": "Sales", "widgets": [{
                "kind": "chart", "widget_id": str(uuid4()),
                "layout": {"x": 0, "y": 0, "w": 6, "h": 4},
                "chart_ref": {"chart_id": str(figure.chart_id), "revision": 1},
            }],
        }],
    })
    for document in (source, figure, board):
        async with viz.transaction() as (repo, _):
            await repo.create(viz.workspace_id, document, operation_id=uuid4())
    return board


async def sql_file(viz, text, name="margin_by_plan.sql"):  # noqa: F811
    async with (
        connection(viz) as (conn, user),
        WorkspaceFileRepository.bind(conn, user) as files,
    ):
        entry = await files.insert_entry(
            "owner", parent_path="", name=name, entry_type="file",
            object_key=f"workspaces/owner/{name}", size_bytes=1, etag="e",
            content_sha256="a" * 64,
        )
        refs = extract_metric_references(text)
        await files.replace_semantic_references(
            entry["id"], [(r.view, r.database, r.metric) for r in refs])
    return entry


async def resave(viz, entry_id, text):  # noqa: F811
    async with (
        connection(viz) as (conn, user),
        WorkspaceFileRepository.bind(conn, user) as files,
    ):
        refs = extract_metric_references(text)
        await files.replace_semantic_references(
            entry_id, [(r.view, r.database, r.metric) for r in refs])


async def counts(viz, view_id, name="owner", role="ANALYST"):  # noqa: F811
    async with connection(viz, name, role) as (conn, user):
        repo = IntelligenceMetadataRepository(conn, SecurityContext.from_session(user))
        return await repo.metric_reference_counts(view_id, METRICS)


async def places(viz, view_id, metric, name="owner", role="ANALYST"):  # noqa: F811
    async with connection(viz, name, role) as (conn, user):
        repo = IntelligenceMetadataRepository(conn, SecurityContext.from_session(user))
        return {(row["place_kind"], row["place_name"]) for row in
                await repo.metric_places(view_id, metric, user)}


async def test_count_covers_everyone_and_the_list_only_what_the_caller_opens(viz):  # noqa: F811
    view_id = await semantic_view(viz)
    await agent(viz, "own-agent", "owner", [view_id])
    await agent(viz, "shared-agent", "sara", [view_id], shared_with="ANALYST")
    await agent(viz, "private-agent", "sara", [view_id])
    await semantic_dashboard(viz, view_id, ["net_revenue"])
    await sql_file(viz, "SELECT * FROM SEMANTIC_VIEW(sales_analytics DIMENSIONS r.region "
                        "METRICS orders.net_revenue, refund_rate) -- METRICS orders")

    # Three agents use every metric; the dashboard and the file add net_revenue.
    assert await counts(viz, view_id) == {"net_revenue": 5, "orders": 3, "refund_rate": 4}
    assert await places(viz, view_id, "net_revenue") == {
        ("agent", "Agent own-agent"), ("agent", "Agent shared-agent"),
        ("dashboard", "Regional sales"), ("sql_file", "margin_by_plan.sql")}

    # Someone with less access sees the same count, and only what they can open.
    assert await counts(viz, view_id, "viewer", "FINANCE") == await counts(viz, view_id)
    assert await places(viz, view_id, "net_revenue", "viewer", "FINANCE") == set()
    # Sara opens her own agents, not the dashboard or the file.
    assert await places(viz, view_id, "orders", "sara", "FINANCE") == {
        ("agent", "Agent shared-agent"), ("agent", "Agent private-agent")}


async def impact(viz, view_id, changed, name="owner", role="ANALYST"):  # noqa: F811
    async with connection(viz, name, role) as (conn, user):
        repo = IntelligenceMetadataRepository(conn, SecurityContext.from_session(user))
        return await repo.metric_dashboard_impact(view_id, changed)


async def test_a_versions_impact_counts_distinct_dashboards_for_everyone(viz):  # noqa: F811
    view_id = await semantic_view(viz)
    await semantic_dashboard(viz, view_id, ["net_revenue", "orders"])
    await semantic_dashboard(viz, view_id, ["net_revenue"])
    await agent(viz, "own-agent", "owner", [view_id])
    await sql_file(viz, "SELECT refund_rate FROM SEMANTIC sales_analytics")

    # A dashboard using two changed metrics counts once; agents and files never count.
    changed = [["net_revenue", "orders"], ["orders"], ["refund_rate"], []]
    assert await impact(viz, view_id, changed) == [2, 1, 0, 0]
    # Someone who opens neither dashboard sees the same number.
    assert await impact(viz, view_id, [["net_revenue"]], "viewer", "FINANCE") == [2]
    with pytest.raises(MetadataPermissionDenied):
        async with connection(viz, workload="agent") as (conn, user):
            repo = IntelligenceMetadataRepository(conn, SecurityContext.from_session(user))
            await repo.metric_dashboard_impact(view_id, [["orders"]])


async def test_resaving_a_file_updates_and_deleting_objects_removes_rows(viz):  # noqa: F811
    view_id = await semantic_view(viz)
    entry = await sql_file(viz, "SELECT net_revenue, orders FROM SEMANTIC sales_analytics")
    assert await counts(viz, view_id) == {"net_revenue": 1, "orders": 1, "refund_rate": 0}
    # A name the view does not define is not a reference.
    await resave(viz, entry["id"], "SELECT refund_rate, made_up FROM SEMANTIC sales_analytics")
    assert await counts(viz, view_id) == {"net_revenue": 0, "orders": 0, "refund_rate": 1}

    board = await semantic_dashboard(viz, view_id, ["orders"])
    await agent(viz, "own-agent", "owner", [view_id])
    assert (await counts(viz, view_id))["orders"] == 2

    async with (
        connection(viz) as (conn, user),
        WorkspaceFileRepository.bind(conn, user) as files,
    ):
        await files.delete("owner", entry["id"],
                           expected_revision=entry["metadata_revision"])
    async with viz.transaction() as (repo, _):
        await repo.delete(board.dashboard_id, "dashboard",
                          DeleteRequest(operation_id=uuid4(), expected_revision=1))
    await delete_agent(viz, "own-agent")
    assert await counts(viz, view_id) == {"net_revenue": 0, "orders": 0, "refund_rate": 0}
    assert await viz.inspect(
        "SELECT count(*) AS n FROM lakespace_meta.semantic_metric_references") == [{"n": 0}]


async def test_only_an_editor_writes_a_files_rows_and_only_the_web_process_counts(viz):  # noqa: F811
    view_id = await semantic_view(viz)
    entry = await sql_file(viz, "SELECT orders FROM SEMANTIC sales_analytics")
    with pytest.raises(MetadataPermissionDenied):
        async with connection(viz, "viewer", "FINANCE") as (conn, _):
            await conn.execute(
                "INSERT INTO lakespace_meta.semantic_metric_references "
                "(view_id,metric_name,place_kind,place_id) VALUES (%s,'net_revenue','sql_file',%s)",
                (view_id, entry["id"]))
    with pytest.raises(MetadataPermissionDenied):
        async with connection(viz, workload="agent") as (conn, user):
            await IntelligenceMetadataRepository(
                conn, SecurityContext.from_session(user)).metric_reference_counts(view_id, METRICS)


async def test_files_saved_before_0083_are_indexed_once_in_maintenance(viz):  # noqa: F811
    view_id = await semantic_view(viz)
    saved = await sql_file(viz, "SELECT orders FROM SEMANTIC sales_analytics", name="old.sql")
    unreadable = await sql_file(viz, "SELECT orders FROM SEMANTIC sales_analytics",
                                name="gone.sql")
    # As if both were saved before the index existed.
    await viz.inspect("DELETE FROM lakespace_meta.semantic_metric_references RETURNING view_id")
    texts = {saved["object_key"]: b"SELECT net_revenue, orders FROM SEMANTIC sales_analytics"}

    async def read_object(key):
        return texts[key]

    conn = await psycopg.AsyncConnection.connect(
        viz.environment.role_config("lakespace_meta_migrator").dsn, autocommit=True,
        row_factory=dict_row)
    try:
        # Only while metadata is frozen for maintenance.
        with pytest.raises(MetadataPermissionDenied):
            await backfill(conn, read_object)
        await viz.inspect("UPDATE lakespace_meta.deployment_state SET maintenance=true "
                          "RETURNING maintenance")
        summary = await backfill(conn, read_object)
        assert summary == {"files": 2, "indexed": 1, "references": 2,
                           "skipped": [unreadable["id"]]}
        # Running it again changes nothing.
        assert await backfill(conn, read_object) == summary
    finally:
        await conn.close()
        await viz.inspect("UPDATE lakespace_meta.deployment_state SET maintenance=false "
                          "RETURNING maintenance")
    assert await counts(viz, view_id) == {"net_revenue": 1, "orders": 1, "refund_rate": 0}


def test_sql_text_references():
    refs = extract_metric_references(
        "/* SEMANTIC_VIEW(x METRICS hidden) */ SELECT * FROM SEMANTIC_VIEW(sales_db.sv "
        "DIMENSIONS a.b METRICS t.m1, m2 WHERE x = 'METRICS m3') ;\n"
        "select m4 as four, t.m5 from semantic sv")
    assert [(r.view, r.database, r.metric) for r in refs] == [
        ("sv", "sales_db", "m1"), ("sv", "sales_db", "m2"), ("sv", None, "m4"), ("sv", None, "m5")]


def test_rollback_reverses_the_migration():
    [migration] = [m for m in load_migrations() if m.name.startswith("0096_")]
    reversal = (MIGRATION_DIRECTORY / "rollback" / migration.name).read_text()
    for name in ("semantic_metric_references", "semantic_metric_reference_counts",
                 "semantic_metric_places", "semantic_agent_references",
                 "semantic_dashboard_references", "semantic_file_references_removed",
                 "config_workspace_entries_metric_places"):
        assert name in migration.statement and name in reversal


def test_impact_rollback_reverses_its_migration():
    [migration] = [m for m in load_migrations() if m.name.startswith("0098_")]
    reversal = (MIGRATION_DIRECTORY / "rollback" / migration.name).read_text()
    assert "semantic_metric_dashboard_impact" in migration.statement
    assert "semantic_metric_dashboard_impact" in reversal
