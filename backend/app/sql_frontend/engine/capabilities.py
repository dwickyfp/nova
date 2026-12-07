"""The optional features the LakeSpace engine serves.

Planners and Query Autopilot read these flags before using an optional
feature. Every flag stays off until the engine serves that feature.
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class EngineCapabilities:
    engine: str = "lakespace"
    version: str = "0.0.0"
    native_merge: bool = False
    merge_all_by_name: bool = False
    merge_schema_evolution: bool = False
    sql_transactions: bool = False
    transaction_update_delete: bool = False
    transaction_repeated_insert: bool = False
    describe_files: bool = False
    source: str = "conservative"
    query_profiles: bool = False
    plan_advisor: bool = False
    sql_plan_manager: bool = False
    be_logs: bool = False
