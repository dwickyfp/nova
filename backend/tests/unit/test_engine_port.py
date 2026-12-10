"""The Engine Port (ADR-001 S4): one StarRocks implementation, no behavior change."""

from __future__ import annotations

import ast
from pathlib import Path

import pytest

from app.sql_frontend.engine import current_engine

APP = Path(__file__).resolve().parents[2] / "app"

#: Modules whose caller sessions go through the port. A later group PR adds its
#: modules here when it migrates them.
MIGRATED = (
    "modules/query/repository.py",
    "modules/query/worksheet_session.py",
    "proxy/auth.py",
    "modules/viz/dataset_service.py",
    "core/deps.py",
    "modules/explorer/repository.py",
    "modules/objects/repository.py",
    "modules/task_orchestration/access.py",
    "modules/ml_engine/data/mysql_fallback.py",
    "modules/query_autopilot/runtime.py",
    "modules/task_orchestration/execution.py",
    "modules/auth/service.py",
)


def test_catalog_is_the_callers_catalog_provider() -> None:
    from app.sql_frontend.context import ExecutionContext
    from app.sql_frontend.engine.lakespace import LakeSpaceCatalogProvider

    context = ExecutionContext(username="analyst", role="analyst_role")
    provider = current_engine().catalog(context, lambda: "secret")
    assert isinstance(provider, LakeSpaceCatalogProvider)


def _calls_user_conn(source: str) -> list[int]:
    lines = []
    for node in ast.walk(ast.parse(source)):
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "user_conn"
        ):
            lines.append(node.lineno)
    return lines


@pytest.mark.parametrize("module", MIGRATED)
def test_migrated_modules_open_caller_sessions_through_the_port(module: str) -> None:
    source = (APP / module).read_text(encoding="utf-8")
    assert _calls_user_conn(source) == [], f"{module} opens a caller session past the port"
    assert "asyncmy.connect(" not in source
    assert "asyncmy.Connection(" not in source


#: Modules whose engine administration goes through ``current_engine().admin``.
#: Later administration groups add their modules here.
ADMIN_MIGRATED = (
    "main.py",
    "modules/llm_functions/service.py",
    "modules/monitoring/repository.py",
    "modules/explorer/repository.py",
    "modules/explorer/service.py",
    "modules/catalog/service.py",
    "modules/catalog/sync.py",
    "modules/functions/service.py",
    "modules/ontology/repository.py",
    "modules/intelligence/feature_store.py",
    "modules/intelligence/search.py",
    "modules/intelligence/vector_backend.py",
    "modules/access_control/service.py",
    "modules/auth/service.py",
    "modules/query/repository.py",
    "modules/task_orchestration/native.py",
    "modules/task_orchestration/execution.py",
    "modules/task_orchestration/repository.py",
    "proxy/__main__.py",
    "scheduler/__main__.py",
    "worker/__main__.py",
    "modules/agents/examples/seed_demo.py",
)

#: Documented exceptions (C1 exit report): the monitoring security probe opens
#: its own root login with an empty password to check that it is rejected.
ADMIN_ALLOWED_BYPASS = {
    "modules/monitoring/repository.py": {"asyncmy.connect("},
}


@pytest.mark.parametrize("module", ADMIN_MIGRATED)
def test_migrated_modules_administer_the_engine_through_the_port(module: str) -> None:
    source = (APP / module).read_text(encoding="utf-8")
    for bypass in (
        "db.system_conn(", "db.execute_system(", "execute_as_system(", "asyncmy.connect(",
        "init_system_pool(", "close_system_pool(",
    ):
        if bypass in ADMIN_ALLOWED_BYPASS.get(module, ()):
            continue
        assert bypass not in source, f"{module} administers the engine past the port: {bypass}"


@pytest.mark.parametrize(
    "purpose", ["caller_data", "system_metadata", "access_administration", "ai_functions"]
)
def test_administration_is_only_the_engine_lifecycle(purpose: str) -> None:
    engine = current_engine()
    with pytest.raises(ValueError, match="Unknown engine administration purpose"):
        engine.admin(purpose)
    assert current_engine().admin("engine_lifecycle").purpose == "engine_lifecycle"


#: Owners that no longer drive the engine driver through ``EngineSession.handle``.
HANDLE_FREE = (
    "modules/objects/repository.py",
    "modules/explorer/repository.py",
    "modules/ml_engine/data/mysql_fallback.py",
    "modules/auth/service.py",
    "modules/task_orchestration/access.py",
    "core/deps.py",
    "modules/tasks/service.py",
    "modules/indexes/repository.py",
    "modules/query/worksheet_session.py",
    "modules/viz/dataset_service.py",
    "modules/task_orchestration/execution.py",
    "modules/task_orchestration/delegation.py",
    "proxy/auth.py",
    "proxy/connection.py",
    "modules/query_autopilot/runtime.py",
    "modules/query/repository.py",
)


@pytest.mark.parametrize("module", HANDLE_FREE)
def test_migrated_owners_use_port_methods_instead_of_the_handle(module: str) -> None:
    source = (APP / module).read_text(encoding="utf-8")
    assert ".handle" not in source, f"{module} drives the engine driver past the port"
