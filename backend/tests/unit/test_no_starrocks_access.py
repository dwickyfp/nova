"""LakeSpace sends no query to StarRocks, except the external StarRocks catalog connector.

Owner rule (7 December 2026): the only StarRocks a LakeSpace process talks to
is a cluster a user adds as a catalog in **Add catalog**, read through its FE
query port by ``app/modules/catalog/sources/starrocks.py``. Everything else
reaches data through the LakeSpace gateway and control metadata through
PostgreSQL.

The check walks the syntax tree of every Python file under ``backend/app``,
``backend/scripts`` and ``backend/tests`` (docstrings and comments are not
code) and refuses:

* an import of a MySQL driver (``asyncmy``, ``pymysql``, ``aiomysql``,
  ``MySQLdb``, ``mysql.connector``);
* ``StarRocksAdmin`` or ``StarRocksConnectionFactory``;
* a ``STARROCKS_*`` setting: a settings field, an attribute read, or an
  environment variable name;
* ``current_engine().admin(purpose)`` for any purpose but
  ``engine_lifecycle``, which the LakeSpace engine serves from the gateway;
  every other purpose still opens the StarRocks system pool;
* the StarRocks system pool (``system_conn``, ``open_root_connection``).

The engine's ``Cargo.lock`` may hold no MySQL client crate.

``CONNECTOR`` is permanent: the connector, the driver guard it imports
before it connects, and their tests. ``TRANSITIONAL`` lists what still
breaks the rule while W5 R19 (B2) moves each area to a gateway
service-principal session or PostgreSQL, with the lane that removes it. It
only shrinks: a file that no longer breaks the rule must leave the list, and
after B2 it is empty.
"""

from __future__ import annotations

import ast
import re
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[2]
ENGINE_LOCK = BACKEND.parent / "engine" / "Cargo.lock"
THIS_FILE = Path(__file__).resolve().relative_to(BACKEND).as_posix()

DRIVERS = frozenset({"asyncmy", "pymysql", "aiomysql", "MySQLdb"})
ADMIN_CLASSES = frozenset({"StarRocksAdmin", "StarRocksConnectionFactory"})
SYSTEM_POOL = frozenset({"system_conn", "open_root_connection"})
SETTING = re.compile(r"^(?:app\.core\.config\.settings\.)?STARROCKS_[A-Z0-9_]+$")
MYSQL_CRATES = frozenset({"mysql", "mysql_async", "mysql_common", "sqlx-mysql"})

#: The external StarRocks catalog connector, which LakeSpace keeps.
CONNECTOR = frozenset({
    "app/modules/catalog/sources/starrocks.py",
    "app/mysql_driver_guard.py",
    "tests/unit/test_catalog_sources.py",
    "tests/unit/test_mysql_driver_guard.py",
})

#: Still on StarRocks until its lane moves it (W5 R19, B2). A: monitoring,
#: functions, streams, routine load and intelligence; B: Explorer, catalog,
#: task orchestration and the system pool itself; C: users, sign-in and the
#: MySQL proxy. Remove an entry in the change that ends its use.
TRANSITIONAL = {
    "app/core/config.py": "B",
    "app/core/database.py": "B",
    "app/modules/access_control/role_activation.py": "C",
    "app/modules/assistant/measurements.py": "B",
    "app/modules/auth/service.py": "C",
    "app/modules/catalog/service.py": "B",
    "app/modules/catalog/sync.py": "B",
    "app/modules/explorer/repository.py": "B",
    "app/modules/explorer/service.py": "B",
    "app/modules/functions/service.py": "A",
    "app/modules/intelligence/examples/seed_intelligence.py": "A",
    "app/modules/intelligence/feature_store.py": "A",
    "app/modules/intelligence/vector_backend.py": "A",
    "app/modules/monitoring/repository.py": "A",
    "app/modules/pipes/runner.py": "B",
    "app/modules/query/service.py": "B",
    "app/modules/routine_load/reconciler.py": "A",
    "app/modules/routine_load/service.py": "A",
    "app/modules/stages/access.py": "B",
    "app/modules/streams/privileges.py": "A",
    "app/modules/streams/service.py": "A",
    "app/modules/streams/sources.py": "A",
    "app/modules/streams/verification.py": "A",
    "app/modules/task_orchestration/execution.py": "B",
    "app/modules/task_orchestration/native.py": "B",
    "app/modules/task_orchestration/repository.py": "B",
    "app/modules/users/service.py": "C",
    "app/modules/viz/dataset_service.py": "B",
    "app/proxy/auth.py": "C",
    "app/sql_frontend/engine/admin.py": "B",
    "app/sql_frontend/engine/lakespace.py": "B",
    "app/sql_frontend/engine/port.py": "B",
    "app/worker/__main__.py": "B",
    "scripts/benchmark_ml_data_path.py": "B",
    "scripts/check_user_data_system_access.py": "B",
    "scripts/inventory_control_plane.py": "B",
    "scripts/probe_system_pool_cancellation.py": "B",
    "scripts/profile_metadata_constraints.py": "B",
    "scripts/seed_task_demo.py": "B",
    "scripts/starrocks_compat/probe.py": "B",
    "tests/benchmark/fk_schemas/load.py": "B",
    "tests/benchmark/ontology_isolation/ask.py": "B",
    "tests/benchmark/query_autopilot/protocol.py": "B",
    "tests/benchmark/test_assistant_engine.py": "B",
    "tests/conftest.py": "B",
    "tests/integration/_nova_system_ddl.py": "B",
    "tests/integration/functional_sql/runtime.py": "B",
    "tests/integration/test_ai_search_live.py": "A",
    "tests/integration/test_astro_semantic_view_live.py": "A",
    "tests/integration/test_astro_sql_copilot_l3.py": "B",
    "tests/integration/test_business_events_metadata.py": "A",
    "tests/integration/test_business_ontology_metadata.py": "A",
    "tests/integration/test_dynamic_system_partitions_l3.py": "B",
    "tests/integration/test_engine_4_1_4_regressions.py": "B",
    "tests/integration/test_entity_registry_live.py": "A",
    "tests/integration/test_feature_ml_live.py": "A",
    "tests/integration/test_feature_store_live.py": "A",
    "tests/integration/test_intelligence_metadata.py": "A",
    "tests/integration/test_intelligence_rbac_live.py": "A",
    "tests/integration/test_inverted_index_l3.py": "B",
    "tests/integration/test_metadata_connection_cancellation.py": "B",
    "tests/integration/test_mysql_gateway_transactions.py": "B",
    "tests/integration/test_mysql_proxy_cli.py": "C",
    "tests/integration/test_native_ml_arrow_l3.py": "B",
    "tests/integration/test_newsroom_metadata.py": "A",
    "tests/integration/test_nova_app_without_starrocks.py": "B",
    "tests/integration/test_object_ddl_routes_l3.py": "B",
    "tests/integration/test_pipes_live.py": "B",
    "tests/integration/test_semantic_engine_hardening.py": "B",
    "tests/integration/test_semantic_view_live.py": "A",
    "tests/integration/test_stream_durability_gate.py": "A",
    "tests/integration/test_task_reconciler.py": "B",
    "tests/integration/test_task_worker.py": "B",
    "tests/integration/test_tasks_rbac_connection.py": "B",
    "tests/unit/query_autopilot/test_policy_revision.py": "B",
    "tests/unit/test_auth_engine_unavailable.py": "C",
    "tests/unit/test_database_cancellation.py": "B",
    "tests/unit/test_database_measurements.py": "B",
    "tests/unit/test_database_system_pool.py": "B",
    "tests/unit/test_database_timezone.py": "B",
    "tests/unit/test_engine_port.py": "B",
    "tests/unit/test_functions_udf_databases.py": "A",
    "tests/unit/test_mysql_proxy_unavailable.py": "C",
    "tests/unit/test_native_viz_held_session.py": "B",
    "tests/unit/test_nova_pipes.py": "B",
    "tests/unit/test_objects_browse_tree.py": "B",
    "tests/unit/test_proxy_data_token_login.py": "C",
    "tests/unit/test_task_outcome_uncertainty.py": "B",
    "tests/unit/test_task_worker_impersonation.py": "B",
    "tests/unit/test_tasks_rbac_connection.py": "B",
    "tests/unit/test_worker_roles.py": "B",
}


def _is_driver(module: str) -> bool:
    root = module.split(".")[0]
    return root in DRIVERS or module == "mysql.connector" or module.startswith("mysql.connector.")


def violations(tree: ast.AST) -> set[str]:
    found: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            if any(_is_driver(alias.name) for alias in node.names):
                found.add("MySQL driver import")
        elif isinstance(node, ast.ImportFrom):
            if node.level == 0 and _is_driver(node.module or ""):
                found.add("MySQL driver import")
            names = {alias.name for alias in node.names}
            if names & ADMIN_CLASSES:
                found.add("StarRocks administration")
            if names & SYSTEM_POOL:
                found.add("StarRocks system pool")
        elif isinstance(node, ast.Name) and node.id in ADMIN_CLASSES:
            found.add("StarRocks administration")
        elif isinstance(node, ast.Attribute):
            if node.attr in ADMIN_CLASSES:
                found.add("StarRocks administration")
            if node.attr.startswith("STARROCKS_"):
                found.add("STARROCKS_* setting")
            if node.attr in SYSTEM_POOL:
                found.add("StarRocks system pool")
        elif isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef) and node.name in SYSTEM_POOL:
            found.add("StarRocks system pool")
        elif isinstance(node, ast.ClassDef):
            for statement in node.body:
                if (
                    isinstance(statement, ast.AnnAssign)
                    and isinstance(statement.target, ast.Name)
                    and statement.target.id.startswith("STARROCKS_")
                ):
                    found.add("STARROCKS_* setting")
        elif isinstance(node, ast.Constant) and isinstance(node.value, str):
            if SETTING.match(node.value):
                found.add("STARROCKS_* setting")
        elif _is_engine_admin(node):
            found.add("engine administration on StarRocks")
    return found


def _is_engine_admin(node: ast.AST) -> bool:
    if not (
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr == "admin"
        and isinstance(node.func.value, ast.Call)
        and isinstance(node.func.value.func, ast.Name)
        and node.func.value.func.id == "current_engine"
    ):
        return False
    args = node.args
    lifecycle = (
        len(args) == 1 and isinstance(args[0], ast.Constant) and args[0].value == "engine_lifecycle"
    )
    return not lifecycle


def _scan() -> dict[str, set[str]]:
    found: dict[str, set[str]] = {}
    for base in ("app", "scripts", "tests"):
        for path in sorted((BACKEND / base).rglob("*.py")):
            relative = path.relative_to(BACKEND).as_posix()
            if relative == THIS_FILE:
                continue
            hits = violations(ast.parse(path.read_text(), filename=relative))
            if hits:
                found[relative] = hits
    return found


def test_no_backend_code_reaches_starrocks_outside_the_catalog_connector():
    found = _scan()
    new = {
        path: sorted(hits)
        for path, hits in found.items()
        if path not in CONNECTOR and path not in TRANSITIONAL
    }
    assert not new, f"StarRocks access outside the external catalog connector: {new}"


def test_the_transitional_list_only_shrinks():
    found = _scan()
    done = sorted(path for path in TRANSITIONAL if path not in found)
    assert not done, f"These no longer reach StarRocks; remove them from TRANSITIONAL: {done}"


def test_the_engine_links_no_mysql_client():
    names = re.findall(r'^name = "([^"]+)"', ENGINE_LOCK.read_text(), re.MULTILINE)
    assert not MYSQL_CRATES & set(names)


def test_the_checker_sees_each_form():
    samples = {
        "import asyncmy": "MySQL driver import",
        "from pymysql import connect": "MySQL driver import",
        "import mysql.connector": "MySQL driver import",
        "from app.sql_frontend.engine.admin import StarRocksAdmin": "StarRocks administration",
        "host = settings.STARROCKS_HOST": "STARROCKS_* setting",
        "os.getenv('STARROCKS_ROOT_PASSWORD')": "STARROCKS_* setting",
        "class Settings:\n    STARROCKS_HOST: str = ''": "STARROCKS_* setting",
        "current_engine().admin('catalog_metadata')": "engine administration on StarRocks",
        "current_engine().admin(purpose)": "engine administration on StarRocks",
        "async with db.system_conn() as conn: pass": "StarRocks system pool",
    }
    for source, rule in samples.items():
        assert rule in violations(ast.parse(source)), source
    for allowed in (
        "current_engine().admin('engine_lifecycle').start()",
        '"""Reads settings.STARROCKS_HOST in prose only."""',
        "STARROCKS_PROPERTIES = ('poll_interval',)",
        "meta.admin('SELECT 1')",
    ):
        assert not violations(ast.parse(allowed)), allowed
