"""Autopilot reads capabilities from the selected engine, not from StarRocks.

On the LakeSpace engine the worker must not reach for StarRocks to learn which
optional features exist; the gateway-backed engine answers, with every optional
feature off until LakeSpace serves it.
"""

from app.sql_frontend.engine.lakespace import LakeSpaceEngine


class Selected:
    """The engine ``current_engine()`` returns, answering as LakeSpace does."""

    capabilities = LakeSpaceEngine.capabilities
