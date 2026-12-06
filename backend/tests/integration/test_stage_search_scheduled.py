"""L3 scheduled stage indexing with real owner delegation, Ranger and MinIO."""

import asyncio
from contextlib import AsyncExitStack
from datetime import datetime, timedelta
from uuid import uuid4

import pytest
from fastapi import HTTPException

from app.core.config import settings
from app.core.database import db
from app.integrations.ranger.client import ranger_client
from app.integrations.ranger.compiler import compile_access_policy
from app.integrations.ranger.schemas import RangerRole, RangerRoleMember
from app.modules.intelligence import search
from app.modules.intelligence.metadata_repository import user_actor
from app.modules.intelligence.stage_search import StageSearchCreate
from app.modules.stages.service import stage_service
from scripts.provision_task_worker_access import scoped_policy
from tests.integration.test_metadata_workspaces import session

pytestmark = pytest.mark.engine


async def test_scheduled_refresh_rechecks_the_viewers_stage_role(app, engine_workload, monkeypatch):
    suffix = uuid4().hex[:10]
    owner, viewer, worker = (f"{prefix}_{suffix}" for prefix in ("owner", "viewer", "worker"))
    read_role, viewer_role, worker_role = (
        f"{prefix}_{suffix}" for prefix in ("docs", "reader", "delegate")
    )
    name = f"stage_index_{suffix}"
    worker_password = uuid4().hex
    monkeypatch.setattr(settings, "WORKER_IMPERSONATION_USER", worker)
    monkeypatch.setattr(settings, "WORKER_IMPERSONATION_PASSWORD", worker_password)
    monkeypatch.setattr(settings, "WORKER_IMPERSONATION_ROLE", worker_role)
    service = search.SearchService()
    owner_session = session(owner, active=read_role)
    viewer_session = session(viewer, active=viewer_role)

    async with AsyncExitStack() as cleanup:
        for user, role in ((owner, read_role), (viewer, viewer_role), (worker, worker_role)):
            await db.execute_system(f"CREATE ROLE {role}")
            cleanup.push_async_callback(db.execute_system, f"DROP ROLE {role}")
            await db.execute_system(
                f"CREATE USER '{user}' IDENTIFIED BY %s",
                [worker_password if user == worker else uuid4().hex],
            )
            cleanup.push_async_callback(db.execute_system, f"DROP USER '{user}'")
            await db.execute_system(f"GRANT {role} TO USER '{user}'")
            await ranger_client.put_user_attributes(user, {})
            await ranger_client.put_role(RangerRole(name=role, users=[RangerRoleMember(name=user)]))
            cleanup.push_async_callback(ranger_client.delete_role, role)

        # The stock L3 FE enforces EXECUTE AS. Ranger separately authorizes the stage scope.
        await db.execute_system(f"GRANT IMPERSONATE ON USER '{owner}' TO ROLE {worker_role}")
        delegated = await ranger_client.put_policy(scoped_policy(owner))
        cleanup.push_async_callback(ranger_client.delete_policy, delegated["id"])
        access = compile_access_policy(
            role=read_role,
            catalog="default_catalog",
            database="NOVA_ANALYTICS",
            table="public",
            accesses=["select"],
        )
        access.policy_items[0].roles.append(viewer_role)
        saved = await ranger_client.put_policy(access)
        cleanup.push_async_callback(ranger_client.delete_policy, saved["id"])

        if not (await search.vector_backend.health())["full_text"]:
            await db.execute_system('ADMIN SET FRONTEND CONFIG ("enable_experimental_gin"="true")')
            cleanup.push_async_callback(
                db.execute_system, 'ADMIN SET FRONTEND CONFIG ("enable_experimental_gin"="false")'
            )
        stage = await stage_service.get_stage("stage-products", user_actor(owner_session))
        assert stage
        path = f"{suffix}/policy.md"
        await stage_service.upload_file(stage, path, b"Original shipping policy")
        cleanup.push_async_callback(stage_service.delete_file, stage, path)
        await service.create(
            StageSearchCreate.model_validate(
                {
                    "name": name,
                    "stage_source": {
                        "stage_id": stage["id"],
                        "prefix": suffix,
                        "execution_role": read_role,
                        "file_types": ["md"],
                        "schedule": {"every_minutes": 15},
                    },
                }
            ),
            owner_session,
        )
        cleanup.push_async_callback(service.drop, name, owner_session)
        async with engine_workload("maintenance"):
            await service.build(name, 1)
        assert (await service.describe(name, owner_session))["active_version"] == 1

        await stage_service.upload_file(stage, path, b"Replacement shipping policy")

        class NextInterval(datetime):
            @classmethod
            def now(cls, tz=None):
                return super().now(tz) + timedelta(minutes=16)

        monkeypatch.setattr(search, "datetime", NextInterval)
        async with engine_workload("maintenance"):
            await service._reconcile()
            await asyncio.gather(*service._tasks)
        assert (await service.describe(name, owner_session))["active_version"] == 2
        query = search.SearchQuery(query="Replacement", mode="LEXICAL")
        result = await service.query(name, query, viewer_session)
        assert [hit["columns"]["body"] for hit in result["hits"]] == ["Replacement shipping policy"]
        await stage_service.upload_file(stage, path, b"Withdrawn policy")
        assert not (await service.query(name, query, viewer_session))["hits"]

        access.policy_items[0].roles.remove(viewer_role)
        await ranger_client.put_policy(access)
        with pytest.raises(HTTPException) as denied:
            await service.query(name, query, viewer_session)
        assert denied.value.status_code == 404
