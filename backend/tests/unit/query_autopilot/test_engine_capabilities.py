"""Autopilot reads capabilities from the selected engine, not from StarRocks.

On the LakeSpace engine the worker must not reach for StarRocks to learn which
optional features exist; the gateway-backed engine answers, with every optional
feature off until LakeSpace serves it.
"""

from app.modules.query_autopilot.runtime import AuthorizedSQL
from app.sql_frontend.capabilities import starrocks as starrocks_capabilities
from app.sql_frontend.engine import selection
from app.sql_frontend.engine.lakespace import LakeSpaceEngine


class Selected:
    """The engine ``current_engine()`` returns, answering as LakeSpace does."""

    capabilities = LakeSpaceEngine.capabilities


async def test_autopilot_asks_the_selected_engine_and_never_starrocks(monkeypatch):
    async def starrocks_probe():
        raise AssertionError("Autopilot asked StarRocks for its capabilities")

    monkeypatch.setattr(starrocks_capabilities, "resolve_engine_capabilities", starrocks_probe)
    monkeypatch.setattr(selection, "_ENGINE", Selected())

    capabilities = await AuthorizedSQL().capabilities()

    assert (capabilities.engine, capabilities.source) == ("nova", "nova-gateway")
    assert not any(getattr(capabilities, feature) for feature in starrocks_capabilities.FEATURES)
