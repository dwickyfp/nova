"""Stream SQL through both consumers (API and MySQL proxy).

Stream statements are LakeSpace's: they reach the Streams service, never the engine
as written, and the audit records the caller's statement. A stream function
reaches the engine only as the TRUE/FALSE it evaluated to.
"""

from unittest.mock import AsyncMock

from app.modules.query.service import QueryService, query_service
from app.proxy.executor import ProxyQueryExecutor
from app.proxy.session import SessionState
from app.sql_frontend.engine.capabilities import EngineCapabilities


async def _run(monkeypatch, proxy: bool, sql: str, **kwargs):
    audit = AsyncMock()
    monkeypatch.setattr("app.modules.query.service.write_audit_log", audit)
    monkeypatch.setattr("app.modules.query.service.session_password", lambda value: "pw")
    repository = AsyncMock()
    if proxy:
        monkeypatch.setattr(query_service, "_repo", repository)
        monkeypatch.setattr(
            query_service, "_capability_resolver", AsyncMock(return_value=EngineCapabilities())
        )
        result = await ProxyQueryExecutor(
            SessionState(database="analytics", active_role="reader"),
        ).execute(sql, username="alice", connection=object())
    else:
        service = QueryService(capability_resolver=AsyncMock(return_value=EngineCapabilities()))
        service._repo = repository
        result = await service.execute(
            sql, "alice", "enc", database="analytics", role="reader", **kwargs
        )
    return result, repository, audit
