"""Materialized-view candidates as LakeSpace dynamic tables (W5 R11).

LakeSpace has no materialized views and no transparent rewrite of a query
onto a dynamic table, so on the LakeSpace gateway a ``MATERIALIZED_VIEW``
candidate is handled in two parts:

- **Trial.** The experiment creates a ``lakespace_ap_*`` dynamic table in the
  enrolled sandbox, in the session of the enrollment's sandbox principal and
  role, refreshes it and waits for its first publication. It replays the
  family against the base tables and reads the dynamic table, both in that
  session, and records the measurement and the result comparison. The
  dynamic table is dropped afterwards through the same verified cleanup as
  any sandbox object.
- **Recommendation.** The reviewed statement is ``CREATE DYNAMIC TABLE`` over
  the family's own query, next to its first source table, for the table owner
  to run. The gateway analyzes it in the owner's session before the
  experiment; Autopilot never runs it in production, because queries keep
  reading the base tables until someone points them at the dynamic table.

These helpers only write statements and read inventory rows; the service
runs them in the sessions named above.
"""

from __future__ import annotations

from app.modules.query_autopilot import gateway_evidence as gateway
from app.modules.query_autopilot.engine_state import ObjectState, object_name
from app.modules.query_autopilot.models import Candidate, digest

#: Why Autopilot does not apply a dynamic table in production.
NO_TRANSPARENT_REWRITE = (
    "LakeSpace has no transparent rewrite onto a dynamic table; the table owner "
    "creates the recommended dynamic table and points the queries at it"
)

#: The refresh lag of a recommended dynamic table; the owner may change it.
RECOMMENDED_LAG = "1 HOUR"

#: The ``SHOW DYNAMIC TABLES`` columns that identify a created table; the
#: refresh columns change with every publication and are left out.
_IDENTITY = ("database_name", "schema_name", "name", "requested_mode", "target_lag_seconds")


def path(candidate: Candidate, database: str) -> str:
    """The dynamic table's quoted name, in the schema of the first target."""
    db, schema, _ = gateway.table_parts(candidate.targets[0], database)
    return gateway.relation(f"{db}.{schema}.{object_name(candidate)}", database)


def _query(sample: str) -> str:
    query = sample.strip().rstrip(";").strip()
    if not query:
        raise ValueError("replay_sample_required")
    return query


def recommendation(candidate: Candidate, sample: str) -> str:
    """The reviewed statement the table owner runs in production."""
    if set(candidate.parameters) - {"name"}:
        raise ValueError("unsupported_materialized_view_parameters")
    return (
        f"CREATE DYNAMIC TABLE {path(candidate, candidate.scope.database)} "
        f"TARGET_LAG = {RECOMMENDED_LAG} AS {_query(sample)}"
    )


def trial(name: str, replay: str) -> tuple[str, str]:
    """Create the sandbox dynamic table, refreshed only on request, and refresh it."""
    return (
        f"CREATE DYNAMIC TABLE {name} TARGET_LAG = DOWNSTREAM AS {_query(replay)}",
        f"ALTER DYNAMIC TABLE {name} REFRESH",
    )


def read(name: str) -> str:
    return f"SELECT * FROM {name}"


def inventory(candidate: Candidate, database: str) -> str:
    db, schema, _ = gateway.table_parts(candidate.targets[0], database)
    return (
        f"SHOW DYNAMIC TABLES LIKE '{object_name(candidate)}' IN SCHEMA "
        f"{gateway.identifier(db)}.{gateway.identifier(schema)}"
    )


def drop(candidate: Candidate, database: str) -> str:
    return f"DROP DYNAMIC TABLE {path(candidate, database)}"


def state(result, candidate: Candidate) -> ObjectState:
    """The trial dynamic table's row; ready once a snapshot is published."""
    if result.truncated:
        raise ValueError("object_inventory_truncated")
    name = object_name(candidate)
    rows = [dict(zip(result.columns, row, strict=True)) for row in result.rows]
    matches = [row for row in rows if str(row.get("name", "")).lower() == name]
    if not matches:
        return ObjectState(False)
    if len(matches) != 1 or not set(_IDENTITY) <= set(matches[0]):
        raise ValueError("dynamic_table_identity_ambiguous")
    row = matches[0]
    identity = ".".join(str(row[c]) for c in ("database_name", "schema_name", "name"))
    return ObjectState(
        True,
        identity,
        digest({key: row[key] for key in _IDENTITY}),
        row.get("visible_snapshot") is not None and not row.get("suspended"),
    )


async def snapshot(sql, enrollment, scope, connection) -> str | None:
    """The sandbox tables' state from ``SHOW TABLE HEALTH``.

    A commit adds a snapshot or files, so the digest changes when a sandbox
    table changes between the base and dynamic-table measurements.
    """
    states = []
    for table in sorted(set(enrollment.table_mapping.values())):
        result = await sql.execute(
            gateway.table_health(table, scope.database), scope,
            connection=connection, category="diagnostic",
        )
        if result.truncated:
            return None
        try:
            row = gateway.health_summary(result.columns, result.rows, table, scope.database)
        except (ValueError, KeyError):
            return None
        states.append([row["table"], row["snapshot_count"], row["data_file_count"],
                       row["delete_vector_ratio"]])
    return digest([enrollment.snapshot_id, states]) if states else None
