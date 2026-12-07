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

from app.common.identifiers import check_identifier
from app.modules.query_autopilot.models import ActionKind, Candidate
from app.sql_frontend.autopilot import (
    materialized_view_definition,
    materialized_view_shape,
    quote_path,
)
from app.sql_frontend.parser import parse_statement


def native_structure() -> bool:
    from app.sql_frontend.engine import current_engine

    return current_engine().analyzes_autopilot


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
    if not native_structure():
        if kind == ActionKind.TABLE_OPTIMIZE:
            raise ValueError("ALTER TABLE ... OPTIMIZE is a LakeSpace statement")
        return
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
    if native_structure() and kind == ActionKind.MATERIALIZED_VIEW:
        from app.modules.query_autopilot.dynamic_tables import NO_TRANSPARENT_REWRITE

        raise ValueError(NO_TRANSPARENT_REWRITE)


def action_sql(
    candidate: Candidate, *, targets: tuple[str, ...] | None = None, sample_sql: str | None = None
) -> tuple[str, ...]:
    require_native_action(candidate.kind)
    if native_structure():
        return gateway_action_sql(candidate, targets=targets, sample_sql=sample_sql)
    tables = tuple(quote_path(t) for t in (targets or candidate.targets))
    params = candidate.parameters
    if candidate.kind == ActionKind.STATISTICS:
        if params:
            raise ValueError("basic_statistics_accepts_no_overrides")
        statements = tuple(f"ANALYZE TABLE {table} WITH SYNC MODE" for table in tables)
    elif candidate.kind == ActionKind.HISTOGRAM:
        columns = params.get("columns", [])
        if not columns or len(columns) > 8 or set(params) - {"columns", "buckets"}:
            raise ValueError("bounded_histogram_columns_required")
        buckets = int(params.get("buckets", 64))
        if not 1 <= buckets <= 256:
            raise ValueError("histogram_bucket_budget")
        names = ",".join(f"`{check_identifier(c, field='histogram column')}`" for c in columns)
        statements = tuple(
            f"ANALYZE TABLE {table} UPDATE HISTOGRAM ON {names} WITH {buckets} BUCKETS"
            for table in tables
        )
    elif candidate.kind == ActionKind.MATERIALIZED_VIEW:
        if sample_sql is None or not materialized_view_shape(sample_sql).eligible:
            raise ValueError("unsupported_materialized_view_shape")
        if set(params) - {"name"}:
            raise ValueError("unsupported_materialized_view_parameters")
        name = check_identifier(
            params.get("name") or f"nova_ap_{candidate.id.replace('-', '')[:24]}",
            field="materialized view",
        )
        if not name.startswith("nova_ap_"):
            raise ValueError("autopilot_owned_object_required")
        statements = (
            (
                f"CREATE MATERIALIZED VIEW `{name}` DISTRIBUTED BY RANDOM "
                f"REFRESH MANUAL AS {materialized_view_definition(sample_sql)}"
            ),
            f"REFRESH MATERIALIZED VIEW `{name}` WITH SYNC MODE",
        )
    elif candidate.kind == ActionKind.ADD_INDEX:
        from app.modules.indexes.router import CreateIndexRequest, build_create_index_sql

        if len(tables) != 1 or set(params) - {"column", "name", "index_kind", "parser"}:
            raise ValueError("single_enrolled_index_target_required")
        parts = tables[0].split(".")
        if len(parts) == 1:
            parts.insert(0, f"`{candidate.scope.database}`")
        if len(parts) != 2:
            raise ValueError("native_catalog_index_required")
        name = params.get("name") or f"nova_ap_{candidate.id.replace('-', '')[:24]}"
        if not str(name).startswith("nova_ap_"):
            raise ValueError("autopilot_owned_object_required")
        request = CreateIndexRequest(
            database=parts[0].strip("`"),
            table=parts[1].strip("`"),
            index_name=name,
            column=params["column"],
            kind=params.get("index_kind", "BITMAP"),
            parser=params.get("parser"),
            imp_lib=None,
            dict_gram_num=None,
        )
        statements = (build_create_index_sql(request),)
    elif candidate.kind == ActionKind.RESOURCE_GROUP:
        from app.modules.resource_groups.service import build_alter_resource_group_sql

        if set(params) != {"resource_group", "properties"}:
            raise ValueError("resource_group_and_properties_required")
        statements = (
            build_alter_resource_group_sql(params["resource_group"], params["properties"]),
        )
    elif candidate.kind == ActionKind.PLAN_BASELINE:
        if sample_sql is None or params:
            raise ValueError("baseline_requires_validated_replay_sample")
        statements = (f"CREATE GLOBAL BASELINE USING {sample_sql}",)
    elif candidate.kind == ActionKind.REFRESH_POLICY:
        if set(params) != {"name", "interval_minutes"}:
            raise ValueError("refresh_name_and_interval_required")
        name = check_identifier(params["name"], field="materialized view")
        minutes = int(params["interval_minutes"])
        if not name.startswith("nova_ap_") or not 5 <= minutes <= 1440:
            raise ValueError("bounded_autopilot_owned_refresh_required")
        statements = (
            f"ALTER MATERIALIZED VIEW `{name}` REFRESH ASYNC EVERY(INTERVAL {minutes} MINUTE)",
        )
    elif candidate.kind == ActionKind.NATIVE_FEEDBACK:
        if sample_sql is None:
            raise ValueError("replay_sample_required")
        statements = (f"ALTER PLAN ADVISOR ADD {sample_sql}",)
    else:
        raise ValueError("action_requires_supported_owner_adapter")
    if not native_structure():
        for statement in statements:
            parse_statement(statement)
    return statements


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
