from unittest.mock import AsyncMock

import pytest

from app.modules.stages.access import StageAccessDenied
from tests.unit.single_engine import starrocks_path
from tests.unit.stage_metadata_fakes import install_stages

pytestmark = pytest.mark.usefixtures("fake_metadata_db")


@starrocks_path
@pytest.mark.asyncio
async def test_object_browser_hides_denied_stage_schemas(monkeypatch):
    import app.modules.objects.service as module

    service = module.ObjectService()
    service._repo.get_database = AsyncMock(return_value={"name": "db"})
    install_stages(
        monkeypatch,
        [
            {"id": schema, "name": schema, "database_name": "db", "schema_name": schema}
            for schema in ("bronze", "silver")
        ],
    )
    monkeypatch.setattr(module, "session_password", lambda value: "pw", raising=False)

    async def authorize(stage, **kwargs):
        if stage["schema_name"] == "silver":
            raise StageAccessDenied("Stage access denied")

    monkeypatch.setattr(module, "check_stage_access", authorize, raising=False)
    rows = await service.list_schemas(
        "db", username="analyst", encrypted_password="encrypted", role="analyst"
    )
    assert rows == [{"name": "bronze"}]


@pytest.mark.requires_gateway
@pytest.mark.asyncio
async def test_stage_list_checks_each_schema_once(monkeypatch):
    import app.modules.stages.router as module

    rows = [
        {
            "id": str(index),
            "name": f"stage_{index}",
            "database_name": "db",
            "schema_name": schema,
            "storage_connection": "storage",
            "base_prefix": "",
        }
        for index, schema in enumerate(("bronze", "bronze", "silver"))
    ]
    install_stages(monkeypatch, rows)
    checked = []

    async def authorize(stage, **kwargs):
        checked.append(stage["schema_name"])
        if stage["schema_name"] == "silver":
            raise StageAccessDenied("Stage access denied")

    monkeypatch.setattr("app.modules.stages.metadata_service.check_stage_access", authorize,
        raising=False,
    )
    result = await module.list_stages(
        user={"username": "analyst", "active_role": "analyst", "assigned_roles": ["analyst"]}
    )

    assert [stage.name for stage in result.stages] == ["stage_0", "stage_1"]
    assert checked == ["bronze", "silver"]
