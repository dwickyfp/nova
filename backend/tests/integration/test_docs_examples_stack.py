"""The ``/docs`` SQL examples of the SQL guides, tasks, streams and stages, run
on the engine built from this commit.

Project rule: a docs example ships only after a live run proves it. Each
section's pages are run in reading order, every runnable ``sql`` fence as one
SQL worksheet script, as a reader would run them under one role in the
``lake`` database. A fence that queues work (``EXECUTE TASK``,
``ALTER PIPE ... REFRESH``) is followed by a wait for its runs, and at the end
every task and pipe run of the section has finished without failing.

The gateway runs on the disposable catalog stack with its stage vendor, so
stage files are real objects and tasks run on the gateway's own scheduler.
Its static policy gives the reader's role what the pages say it needs:
``CREATE DATABASE`` on the account, ``CREATE`` on ``lake`` and the create
privileges and ownership of the section schema and of each database, schema
and object the examples create. An internal catalog on the stack's Polaris
serves the databases ``CREATE DATABASE`` makes, as a deployment's does.
"""

from __future__ import annotations

import asyncio
import base64
import os
from pathlib import Path

import pytest
from cryptography.fernet import Fernet
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from app.core import security
from app.core.config import settings
from app.modules.access_control.security_context import SecurityContext
from app.sql_frontend.engine import selection
from app.sql_frontend.engine.lakespace import LakeSpaceEngine

from .docs_examples import (
    SECTIONS,
    created_objects,
    examples,
    queues_work,
    section_examples,
    section_scope,
)
from .test_lakespace_dataset_inspection import catalog_config
from .test_lakespace_gateway_e2e import KEY, _studio_user, running_gateway
from .test_metadata_bootstrap import environment  # noqa: F401
from .test_metadata_policy_roles import ADMIN, store  # noqa: F401

pytestmark = pytest.mark.gateway

#: Run states of a run that has not finished.
_OPEN = {"pending", "running"}
#: Run states of a finished run that did what the page says.
_FINE = {"succeeded", "skipped"}


def _stack_values(stack: Path, name: str = ".env") -> dict[str, str]:
    return dict(
        line.split("=", 1) for line in (stack / name).read_text().splitlines() if "=" in line
    )


#: What the reader role holds on each schema it creates or selects.
_SCHEMA_PRIVILEGES = (
    "create", "ownership", "create task", "create stage", "create pipe",
    "create dynamic table", "create function",
)


def _created(section: str) -> list[tuple[str, str]]:
    """``(kind, name)`` of everything the section's runnable examples create,
    in page order, without repeats."""
    database, schema = section_scope(section)
    found: dict[tuple[str, str], None] = {}
    for example in section_examples(section):
        if example.run:
            found.update(dict.fromkeys(created_objects(example.sql, database, schema)))
    return list(found)


def _schemas(section: str) -> list[str]:
    """The section's schema and every schema its examples create."""
    database, schema = section_scope(section)
    names = [f"{database}.{schema}"]
    names += [name for kind, name in _created(section) if kind == "schema"]
    return list(dict.fromkeys(names))


def _privileges(section: str) -> tuple[list[dict], list[dict]]:
    """The reader role's table grants and privileges for one section."""
    privileges = [
        {"privilege": "create database", "on": "account"},
        {"privilege": "create", "on": "lake"},
    ]
    privileges += [
        {"privilege": privilege, "on": name}
        for name in _schemas(section)
        for privilege in _SCHEMA_PRIVILEGES
    ]
    grants = []
    for kind, name in _created(section):
        if kind == "database":
            privileges += [{"privilege": p, "on": name} for p in ("create", "usage")]
        elif kind == "schema":
            continue
        elif kind in ("table", "view", "stream"):
            grants.append({"table": name})
            privileges.append({"privilege": "ownership", "on": name})
        elif kind == "dynamic_table":
            privileges += [{"kind": kind, "privilege": p, "on": name}
                           for p in ("ownership", "select")]
        elif kind == "function":
            privileges += [{"kind": kind, "privilege": p, "on": name}
                           for p in ("ownership", "usage")]
        else:
            privileges.append({"kind": kind, "privilege": "ownership", "on": name})
    return grants, privileges


def _internal_catalog(values: dict[str, str]) -> dict:
    """An internal catalog on the stack's Polaris, as the gateway's
    ``internal_databases`` binary test configures it: new databases get
    their own Polaris catalog under ``databases/`` and the principals of
    ``lake``."""
    listing = ["NAMESPACE_LIST", "TABLE_LIST", "NAMESPACE_READ_PROPERTIES",
               "TABLE_READ_PROPERTIES"]
    management = values["LAKESPACE_CATALOG_POLARIS_URI"].removesuffix("/api/catalog")
    return {
        "template": "lake",
        "management_uri": management + "/api/management/v1",
        "admin_credential": "root:" + values["POLARIS_ROOT_SECRET"],
        "realm": values["LAKESPACE_POLARIS_REALM"],
        "lake_root": f"s3://{values['LAKE_BUCKET']}/databases",
        "storage_config": {
            "storageType": "S3",
            "endpoint": values["LAKESPACE_CATALOG_S3_ENDPOINT"],
            "endpointInternal": "http://object-store:9000",
            "stsEndpoint": "http://object-store:9000",
            "stsUnavailable": False,
            "pathStyleAccess": True,
            "roleArn": "arn:aws:iam::000000000000:role/lakespace-lake",
            "kmsUnavailable": True,
            "region": "us-east-1",
        },
        "catalog_roles": [
            {"catalog_role": "engine_plan", "principal_role": "lakespace_planner",
             "privileges": ["TABLE_READ_DATA", *listing]},
            {"catalog_role": "engine_write", "principal_role": "lakespace_writer",
             "privileges": [
                 "TABLE_WRITE_DATA", "TABLE_CREATE", "TABLE_DROP", "TABLE_MANAGE_STRUCTURE",
                 "TABLE_WRITE_PROPERTIES", "NAMESPACE_CREATE", "NAMESPACE_DROP",
                 "NAMESPACE_WRITE_PROPERTIES", *listing,
             ]},
            {"catalog_role": "engine_maintain", "principal_role": "lakespace_maintenance",
             "privileges": ["TABLE_WRITE_DATA", "TABLE_REMOVE_SNAPSHOTS", *listing]},
        ],
    }


@pytest.fixture
def gateway(request, tmp_path, monkeypatch):
    directory = os.environ.get("LAKESPACE_INSPECT_TEST_CATALOG")
    if not directory:
        pytest.skip("requires the disposable catalog stack")
    stack = Path(directory)
    values = _stack_values(stack)
    # The signed-in session carries an encrypted session password.
    monkeypatch.setattr(settings, "FERNET_KEY", Fernet.generate_key().decode())
    monkeypatch.setattr(security, "_fernet", None)
    secret = tmp_path / "stage-vendor-secret"
    secret.touch(mode=0o600)
    secret.write_text(values["LAKESPACE_STAGE_VENDOR_SECRET_KEY"])
    iceberg = catalog_config(stack)
    # Table maintenance statements and SHOW TABLE HEALTH need a maintenance
    # principal; no worker runs here, so a maintenance job stays queued.
    principals = _stack_values(stack, "principals.env")
    iceberg["maintenance_credential"] = (
        principals["LAKESPACE_MAINTENANCE_CLIENT_ID"] + ":"
        + principals["LAKESPACE_MAINTENANCE_CLIENT_SECRET"]
    )
    iceberg["maintenance_workers"] = 0
    iceberg["stage_vendor"] = {
        "sts_endpoint": values["LAKESPACE_CATALOG_S3_ENDPOINT"],
        "s3_endpoint": values["LAKESPACE_CATALOG_S3_ENDPOINT"],
        "access_key_id": values["LAKESPACE_STAGE_VENDOR_ACCESS_KEY"],
        "secret_key": {"file": str(secret)},
    }
    section = request.param
    grants, privileges = _privileges(section)
    config = {
        "coordinator": {"db": iceberg["engine_db"], "name": f"docs-{section}"},
        "listen": "127.0.0.1:0",
        "assertion_keys": {KEY.kid: base64.b64encode(
            KEY.private_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        ).decode()},
        "databases": [{"name": "lake", "iceberg": iceberg}],
        "internal_catalog": _internal_catalog(values),
        "users": [{"name": "reader", "roles": ["author"]}],
        "roles": [{"name": "author", "grants": grants, "privileges": privileges}],
    }
    with running_gateway(config, tmp_path, tmp_path / "audit.log") as address:
        from app.sql_frontend.engine.gateway import GatewayClient

        engine = LakeSpaceEngine(GatewayClient("grpc://" + address, timeout_seconds=60), KEY)
        monkeypatch.setattr(selection, "_ENGINE", engine)  # what current_engine() returns
        try:
            yield section
        finally:
            engine._client.close()


async def _run(sql: str, scope: tuple[str, str] | None) -> list:
    """Run one worksheet script in ``scope`` (database, schema), or in
    ``lake`` with no schema selected."""
    from app.modules.query.worksheet import run_worksheet

    database, schema = scope or ("lake", None)
    reader = SecurityContext.from_session(_studio_user("reader", "author"))
    entries = await run_worksheet(
        sql, reader, database=database, schema=schema,
        max_rows=200, confirm=True, allow_stage_export=True,
    )
    assert isinstance(entries, list), "an example changed the role"
    return [entry.result for entry in entries]


async def _runs(scope: tuple[str, str]) -> list[dict]:
    database, schema = scope
    [result] = await _run(
        f"SHOW TASK RUNS IN SCHEMA {database}.{schema} LIMIT 200", scope
    )
    assert result.success, result.error
    return [dict(zip(result.columns, row, strict=True)) for row in result.rows]


async def _wait_for_runs(scope: tuple[str, str]) -> None:
    for _ in range(90):
        if not any(run["state"] in _OPEN for run in await _runs(scope)):
            return
        await asyncio.sleep(1)
    raise AssertionError(f"runs in {'.'.join(scope)} did not finish: {await _runs(scope)}")


@pytest.mark.parametrize("gateway", sorted(SECTIONS), indirect=True)
async def test_every_docs_example_runs_on_the_engine(gateway) -> None:
    section = gateway
    scope = section_scope(section)
    failures = []
    # The section's first example creates its schema; the later ones start in it.
    current = None
    try:
        for example in section_examples(section):
            if not example.run:
                continue
            results = await _run(example.sql, current)
            current = scope
            for _ in range(60 if example.waits else 0):
                if results[-1].success:
                    break
                await asyncio.sleep(1)
                results = await _run(example.sql, current)
            last = results[-1]
            if example.fails:
                if last.success or last.error_code != example.fails:
                    failures.append(f"{example.label}: expected {example.fails}, got "
                                    f"{last.error_code} {last.error}")
            else:
                failures += [f"{example.label}: {r.error_code} {r.error}"
                             for r in results if not r.success]
            if queues_work(example.sql):
                await _wait_for_runs(scope)
        await _wait_for_runs(scope)
        failed = [run for run in await _runs(scope) if run["state"] not in _FINE]
        assert not failures, "\n".join(failures)
        assert not failed, failed
    finally:
        # A database cannot be dropped (DDL grammar §2); its schemas can.
        for name in reversed(_schemas(section)):
            await _run(f"DROP SCHEMA IF EXISTS {name} CASCADE", None)


#: The Ossie YAML page; its examples need the metadata store that holds
#: semantic views, so they run below on a policy-store gateway rather than in
#: a section above.
OSSIE_PAGE = "sql/15-semantic-views-from-ossie-yaml.md"
#: The schema the page's examples name, replaced by the test's own.
OSSIE_SCHEMA = "retail.public"


@pytest.mark.metadata_pg
async def test_the_ossie_docs_examples_create_query_and_read_a_semantic_view(
    store, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> None:
    """The Ossie YAML page run as a role holding CREATE SEMANTIC VIEW: the
    validate-only call creates nothing, the create call makes a published view
    whose query returns the page's numbers, the read call returns YAML that
    creates the same view again, and a role without the privilege is refused
    through the gateway."""
    from contextlib import AsyncExitStack
    from uuid import uuid4

    from app.common import audit
    from app.core import metadata_scope
    from app.modules.intelligence.semantic_views import (
        DEFAULT_CATALOG,
        SemanticViewQuery,
        _reader,
        intelligence_metadata,
        semantic_view_service,
    )
    from app.modules.pipes import migration as m
    from app.sql_frontend.engine.gateway import GatewayClient

    from . import policy_store_seed as seed
    from .test_access_control_policy_store_stack import _until
    from .test_users_lakespace_privileges_stack import _config

    suffix = uuid4().hex[:10]
    database, space = f"ossie_{suffix}", f"s_{suffix}"
    schema, copy = f"{database}.{space}", f"{database}.{space}_copy"
    modeler_role, viewer_role = f"modeler_{suffix[:8]}", f"viewer_{suffix[:8]}"
    modeler_name, viewer_name = f"mod_{suffix[:8]}", f"vie_{suffix[:8]}"
    monkeypatch.setattr(settings, "FERNET_KEY", Fernet.generate_key().decode())
    monkeypatch.setattr(security, "_fernet", None)

    async def persist(actor, identity, event, *, success: bool) -> None:
        return None

    monkeypatch.setattr(audit, "_persist", persist)
    web = await store.database("web")
    # Signed in as on the web: publishing checks that the caller's session is
    # still the live one in the session store.
    import fakeredis

    from app.core.redis import session_store
    from app.core.security import encrypt_password

    redis = fakeredis.aioredis.FakeRedis()
    monkeypatch.setattr(session_store, "_redis", redis)

    async def signed_in(name: str, role: str) -> dict:
        sid = await session_store.create(
            name, encrypt_password("never-sent"), [role], default_role=role, active_role=role)
        session = await session_store.get(sid)
        assert session is not None
        return {**session, "session_id": sid}

    modeler = await signed_in(modeler_name, modeler_role)
    viewer = await signed_in(viewer_name, viewer_role)
    monkeypatch.setattr(metadata_scope, "metadata_db", lambda: web)
    await seed.roles(store, modeler_role, viewer_role)
    await seed.user(store, modeler_name, [modeler_role])
    await seed.user(store, viewer_name, [viewer_role])
    config = await _config(store, database)
    # A semantic view's metric expressions are read by the syntax analysis
    # service, as on a deployment (docker/lakespace-engine/bootstrap.py): its
    # identity is in the gateway configuration and its role holds nothing.
    config["users"] = [{
        "name": settings.LAKESPACE_SYNTAX_ANALYSIS_PRINCIPAL, "kind": "service",
        "purposes": ["syntax_analysis"], "roles": [settings.LAKESPACE_SYNTAX_ANALYSIS_ROLE],
    }]
    config["roles"] = [{"name": settings.LAKESPACE_SYNTAX_ANALYSIS_ROLE, "grants": []}]
    for role in (modeler_role, viewer_role):
        await seed.on_database(store, database, role, "USAGE")

    async def run(user: dict, sql: str, scope: tuple[str, str] = (database, space)) -> list:
        from app.modules.query.worksheet import run_worksheet

        entries = await run_worksheet(
            sql, SecurityContext.from_session(user), database=scope[0], schema=scope[1],
            max_rows=200, confirm=True, allow_stage_export=False,
        )
        assert isinstance(entries, list), "an example changed the role"
        return [entry.result for entry in entries]

    async def named(full_name: str) -> dict | None:
        try:
            return await semantic_view_service.export_ossie_by_name(full_name, modeler)
        except Exception:  # noqa: BLE001 - not found, as the caller sees it
            return None

    async with AsyncExitStack() as cleanup:
        address = cleanup.enter_context(
            running_gateway(config, tmp_path, tmp_path / "audit.log"))
        engine = LakeSpaceEngine(GatewayClient("grpc://" + address, timeout_seconds=60), KEY)
        monkeypatch.setattr(selection, "_ENGINE", engine)  # what current_engine() returns
        cleanup.callback(engine._client.close)
        admin = m._gateway(m._actor(ADMIN.principal))
        for name in (schema, copy):
            await seed.own_schema(admin, name)
            cleanup.push_async_callback(admin, f"DROP SCHEMA IF EXISTS {name} CASCADE")
            for privilege in ("USAGE", "CREATE TABLE", "CREATE SEMANTIC VIEW"):
                await seed.until_accepted(
                    admin, f"GRANT {privilege} ON SCHEMA {name} TO ROLE {modeler_role}")
        await seed.until_accepted(admin, f"GRANT USAGE ON SCHEMA {schema} TO ROLE {viewer_role}")

        # The grants reach the gateway's snapshot of the store at its next reconcile.
        async def may_create() -> bool:
            return await semantic_view_service._authorize_create(
                database, space, modeler) is None
        await _until(may_create, "the modeler may create a semantic view")

        failures = []
        for example in examples(OSSIE_PAGE):
            if not example.run:
                continue
            sql = example.sql.replace(OSSIE_SCHEMA, schema)
            results = await run(modeler, sql)
            last = results[-1]
            if example.fails:
                if last.success or last.error_code != example.fails:
                    failures.append(f"{example.label}: expected {example.fails}, got "
                                    f"{last.error_code} {last.error}")
                continue
            failures += [f"{example.label}: {r.error_code} {r.error}"
                         for r in results if not r.success]
            if "$$, TRUE);" in sql and last.success:
                # Validate only: every check ran and nothing was created.
                assert "No object has been created yet" in last.rows[0][0]
                assert await named(f"{schema}.store_revenue") is None, example.label
            elif "CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML" in sql and last.success:
                # Created, checked and published, not left a draft.
                assert last.rows[0][0].startswith(
                    f"Semantic view {schema}.store_revenue was successfully created"
                ), (example.label, last.rows[0][0])
        if failures:
            # A refusal's reason is only in the gateway's audit.
            audit_log = (tmp_path / "audit.log").read_text(errors="replace").splitlines()
            refusals = [line for line in audit_log if 'refused' in line]
            raise AssertionError("\n".join([*failures, *refusals[-10:]]))

        # The created view is published and its query returns the page's numbers.
        exported = await named(f"{schema}.store_revenue")
        assert exported is not None
        async with intelligence_metadata(_reader(modeler), read_only=True) as repo:
            view = await repo.find_view(DEFAULT_CATALOG, database, space, "store_revenue")
        assert view is not None
        answer = await semantic_view_service.query(view["id"], SemanticViewQuery(
            metrics=["total_amount"], dimensions=["stores.region"],
            order_by=[{"field": "stores.region", "direction": "asc"}],
        ), modeler)
        assert [[str(value) for value in row] for row in answer["rows"]] == [
            ["north", "40.00"], ["south", "40.50"]]

        # Read the view back and import it into another schema: the same view.
        [read] = await run(
            modeler, f"CALL SYSTEM$READ_OSSIE_YAML_FROM_SEMANTIC_VIEW('{schema}.store_revenue')")
        assert read.success, read.error
        assert read.columns == ["ossie_yaml"] and read.rows[0][0] == exported["yaml"]
        [again] = await run(modeler, "CALL SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML("
                            f"'{copy}', $$" + exported["yaml"] + "$$)")
        assert again.success, again.error
        copied = await named(f"{copy}.store_revenue")
        assert copied is not None and copied["yaml"] == exported["yaml"]

        # A role without CREATE SEMANTIC VIEW is refused through the gateway,
        # before any table is checked, and nothing is created.
        [refused] = await run(viewer, "CALL SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML("
                              f"'{schema}', $$" + exported["yaml"].replace(
                                  "name: store_revenue", "name: viewer_revenue") + "$$)")
        assert not refused.success and refused.error_code == "procedure_refused"
        assert "it needs CREATE SEMANTIC VIEW on the schema" in refused.error
        assert await named(f"{schema}.viewer_revenue") is None
