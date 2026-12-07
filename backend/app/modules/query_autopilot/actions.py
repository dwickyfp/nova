"""Closed action templates; every returned statement still passes LakeSpace's SQL frontend.

On StarRocks they are StarRocks statements. On the LakeSpace gateway only the
kinds the LakeSpace dialect has are written, as gateway SQL: ``TABLE_OPTIMIZE``
(``ALTER TABLE t OPTIMIZE``) and ``SORT_KEY`` (``ALTER TABLE t CLUSTER BY``),
both recommendations the table's owner runs, and ``MATERIALIZED_VIEW`` as a
``CREATE DYNAMIC TABLE`` the owner runs after a sandbox trial
(``dynamic_tables.py``). Every other kind names the StarRocks statement it
would need and is refused before any SQL is written.
"""

from __future__ import annotations

from app.modules.query_autopilot.models import ActionKind, Candidate

#: Recommendations written as LakeSpace gateway statements; the owner runs them.
GATEWAY_RECOMMENDATIONS = frozenset({ActionKind.TABLE_OPTIMIZE, ActionKind.SORT_KEY})

#: Kinds that only have a StarRocks statement, and why the gateway has none.
_STARROCKS_ONLY = {
    ActionKind.STATISTICS: "LakeSpace has no ANALYZE TABLE; table maintenance refreshes "
                           "statistics when the table's health recommends it",
    ActionKind.HISTOGRAM: "LakeSpace has no ANALYZE TABLE ... UPDATE HISTOGRAM",
    ActionKind.ADD_INDEX: "LakeSpace has no CREATE INDEX",
    ActionKind.RESOURCE_GROUP: "LakeSpace has no ALTER RESOURCE GROUP",
    ActionKind.PLAN_BASELINE: "LakeSpace has no CREATE GLOBAL BASELINE",
    ActionKind.NATIVE_FEEDBACK: "LakeSpace has no ALTER PLAN ADVISOR",
}


def require_native_action(kind: ActionKind) -> None:
    if kind in _STARROCKS_ONLY:
        raise ValueError(_STARROCKS_ONLY[kind])
    if kind == ActionKind.REFRESH_POLICY:
        raise ValueError("LakeSpace does not support ALTER MATERIALIZED VIEW REFRESH ASYNC "
                         "or cloning a materialized view with SHOW CREATE")


def require_native_apply(kind: ActionKind) -> None:
    """``require_native_action`` for running the action in production.

    On LakeSpace a materialized-view candidate is a dynamic table that the
    table owner creates from the reviewed statement; Autopilot does not apply it.
    """
    require_native_action(kind)
    if kind == ActionKind.MATERIALIZED_VIEW:
        from app.modules.query_autopilot.dynamic_tables import NO_TRANSPARENT_REWRITE

        raise ValueError(NO_TRANSPARENT_REWRITE)


def action_sql(
    candidate: Candidate, *, targets: tuple[str, ...] | None = None, sample_sql: str | None = None
) -> tuple[str, ...]:
    require_native_action(candidate.kind)
    return gateway_action_sql(candidate, targets=targets, sample_sql=sample_sql)


def gateway_action_sql(
    candidate: Candidate, *, targets: tuple[str, ...] | None = None,
    sample_sql: str | None = None,
) -> tuple[str, ...]:
    """A recommendation as LakeSpace gateway statements, one per target table.

    A materialized-view candidate is one ``CREATE DYNAMIC TABLE`` over the
    family's query (``sample_sql``), named in the first target's schema.
    """
    from app.modules.intelligence.gateway_store import identifier
    from app.modules.query_autopilot import gateway_evidence as gateway

    database = candidate.scope.database
    tables = tuple(gateway.relation(t, database) for t in (targets or candidate.targets))
    params = candidate.parameters
    if candidate.kind == ActionKind.TABLE_OPTIMIZE:
        if set(params) - {"strategy"}:
            raise ValueError("unexpected_candidate_parameters")
        strategy = str(params.get("strategy", "BINPACK")).upper()
        if strategy not in {"BINPACK", "SORT"}:
            raise ValueError("optimize_strategy_is_binpack_or_sort")
        option = " STRATEGY = SORT" if strategy == "SORT" else ""
        return tuple(f"ALTER TABLE {table} OPTIMIZE{option}" for table in tables)
    if candidate.kind == ActionKind.SORT_KEY:
        columns = params.get("columns", [])
        if (set(params) != {"columns"} or not isinstance(columns, list)
                or not 1 <= len(columns) <= 8 or len(tables) != 1):
            raise ValueError("bounded_cluster_columns_required")
        names = ", ".join(identifier(str(column)) for column in columns)
        return (f"ALTER TABLE {tables[0]} CLUSTER BY ({names})",)
    if candidate.kind == ActionKind.MATERIALIZED_VIEW:
        from app.modules.query_autopilot import dynamic_tables

        if sample_sql is None:
            raise ValueError("replay_sample_required")
        return (dynamic_tables.recommendation(candidate, sample_sql),)
    raise ValueError("action_requires_supported_owner_adapter")
