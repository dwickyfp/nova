"""Apply a reviewed Ranger plan and read its committed policy-store projection."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any
from uuid import UUID

from app.integrations.ranger.migration import GrantTarget, MigrationPlan, PlannedDataPolicy
from app.modules.auth.user_store import Connection


class ApplyRefused(ValueError):
    """The migration cannot establish the identity or contents of its target."""


def quoted(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


@dataclass(frozen=True)
class CatalogObject:
    object_id: str
    kind: str
    database: str
    schema: str
    name: str

    def target(self) -> GrantTarget:
        return GrantTarget(
            self.kind, self.database, self.schema, None if self.kind == "schema" else self.name
        )


async def live_catalog(connection: Connection) -> dict[GrantTarget, CatalogObject]:
    rows = await connection.execute(
        "SELECT object_id::text, kind, database_name, schema_name, object_name "
        "FROM nova_engine.engine_objects WHERE dropped_at IS NULL"
    )
    result = {}
    for row in await rows.fetchall():
        obj = CatalogObject(
            row["object_id"],
            row["kind"],
            row["database_name"],
            row["schema_name"],
            row["object_name"],
        )
        target = obj.target()
        if target in result:
            raise ApplyRefused(f"Ambiguous live catalog target {target.sql()}")
        result[target] = obj
    return result


async def apply_grants(
    connection: Connection,
    plan: MigrationPlan,
    roles: list[str],
    catalog: dict[GrantTarget, CatalogObject],
) -> None:
    for role in roles:
        await connection.execute("SELECT nova_meta.create_role(%s,NULL)", (role,))
    for grant in [*plan.usage, *plan.grants]:
        target = grant.target
        for privilege in grant.privileges:
            if target.all_in_schema or target.kind == "database":
                await connection.execute(
                    "SELECT nova_meta.grant_scope_privilege(%s,%s,%s,%s,%s,%s,false)",
                    (
                        "all" if target.all_in_schema else "database",
                        target.database,
                        target.schema,
                        target.kind if target.all_in_schema else None,
                        privilege,
                        grant.role,
                    ),
                )
            else:
                obj = catalog.get(target)
                if obj is None:
                    raise ApplyRefused(f"No live {target.sql()}")
                await connection.execute(
                    "SELECT nova_meta.grant_object_privilege(%s,%s,%s,%s,false)",
                    (UUID(obj.object_id), obj.kind, privilege, grant.role),
                )


async def _stored_data_policies(connection: Connection) -> list[dict[str, Any]]:
    cursor = await connection.execute(
        "SELECT policy_name, policy_kind, definition, database_name, schema_name, table_name, "
        "column_name, bound_columns FROM nova_meta.policy_store_data_policies()"
    )
    return [dict(row) for row in await cursor.fetchall()]


def _attachment_key(row: dict[str, Any]) -> tuple[str, str, str, str]:
    return (row["database_name"], row["schema_name"], row["table_name"], row["column_name"] or "")


async def apply_data_policies(connection: Connection, plan: MigrationPlan) -> None:
    """Records the plan's row access and masking policies and attaches them.

    A policy or attachment already recorded exactly as planned is kept, so a
    second apply of the same plan changes nothing; one recorded differently
    refuses the apply (the whole transaction), since the store holds a policy
    the plan does not."""
    stored = await _stored_data_policies(connection)
    policies = {
        (r["policy_name"], r["policy_kind"]): r["definition"]
        for r in stored
        if r["database_name"] is None
    }
    names = {name for name, _ in policies}
    attached = {_attachment_key(r): r for r in stored if r["database_name"] is not None}
    planned: PlannedDataPolicy
    for planned in plan.data_policies:
        key = (planned.full_name, planned.kind)
        if key in policies:
            if policies[key] != planned.definition:
                raise ApplyRefused(f"The policy {planned.full_name} differs from the plan")
        elif planned.full_name in names:
            raise ApplyRefused(f"The policy {planned.full_name} is of another kind")
        else:
            await connection.execute(
                "SELECT nova_meta.create_data_policy(%s,%s,%s,false)",
                (planned.full_name, planned.kind, planned.definition),
            )
            policies[key] = planned.definition
            names.add(planned.full_name)
        at = (*planned.table, planned.column or "")
        current = attached.get(at)
        if current is not None:
            if (current["policy_name"], current["policy_kind"], list(current["bound_columns"])) != (
                planned.full_name,
                planned.kind,
                list(planned.bound),
            ):
                where = ".".join(planned.table) + (f".{planned.column}" if planned.column else "")
                raise ApplyRefused(f"{where} has another policy than the plan")
            continue
        await connection.execute(
            "SELECT nova_meta.attach_data_policy(%s,%s,%s,%s,%s,%s,%s)",
            (
                *planned.table,
                planned.column or "",
                planned.kind,
                planned.full_name,
                list(planned.bound),
            ),
        )


@dataclass
class Readback:
    roles: list[dict[str, Any]]
    memberships: list[dict[str, Any]]
    privileges: list[dict[str, Any]]
    #: Policy rows (``database_name`` None) then attachment rows, as
    #: ``policy_store_data_policies()`` lists them.
    data_policies: list[dict[str, Any]] = field(default_factory=list)


async def readback(connection: Connection) -> Readback:
    # One statement gives all three projections the same MVCC snapshot.
    cursor = await connection.execute(
        "SELECT (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.role_name) "
        "FROM nova_meta.policy_store_roles() r) roles, "
        "(SELECT jsonb_agg(jsonb_build_object('user',user_name,'role',role_name) "
        "ORDER BY user_name,role_name) "
        "FROM nova_meta.nova_user_roles) memberships, "
        "(SELECT jsonb_agg(to_jsonb(p) ORDER BY to_jsonb(p)) "
        "FROM nova_meta.policy_store_privileges() p) privileges, "
        "(SELECT jsonb_agg(to_jsonb(d) - 'store_revision' ORDER BY d.database_name NULLS FIRST, "
        "d.schema_name, d.table_name, d.column_name, d.policy_name) "
        "FROM nova_meta.policy_store_data_policies() d) data_policies"
    )
    row = await cursor.fetchone()
    if not row or not row["roles"]:
        raise ApplyRefused("No committed policy store roles")
    return Readback(
        row["roles"], row["memberships"] or [], row["privileges"] or [], row["data_policies"] or []
    )


def policy_statements(store: Readback) -> list[str]:
    """The committed row access and masking policies as the gateway loads them
    (``StoredPrivileges::policy_statements``)."""
    statements = []
    for row in store.data_policies:
        if row["database_name"] is None:
            statements.append(row["definition"] + ";")
    for row in store.data_policies:
        if row["database_name"] is None:
            continue
        table = ".".join(quoted(row[k]) for k in ("database_name", "schema_name", "table_name"))
        policy = ".".join(quoted(part) for part in row["policy_name"].split("."))
        if row["column_name"]:
            statements.append(
                f"ALTER TABLE {table} ALTER COLUMN {quoted(row['column_name'])} "
                f"SET MASKING POLICY {policy};"
            )
        else:
            columns = ", ".join(quoted(c) for c in row["bound_columns"])
            statements.append(f"ALTER TABLE {table} ADD ROW ACCESS POLICY {policy} ON ({columns});")
    return statements


def governance(store: Readback, catalog: dict[GrantTarget, CatalogObject]) -> str:
    """The committed roles, memberships, privileges and policies as one
    governance script, which the offline policy engine evaluates."""
    by_id = {obj.object_id: obj for obj in catalog.values()}
    statements = []
    for role in store.roles:
        name = role["role_name"]
        if name != "accountadmin":
            statements.append(f"CREATE ROLE IF NOT EXISTS {quoted(name)};")
    for role in store.roles:
        for parent in role["inherits"]:
            statements.append(f"GRANT ROLE {quoted(parent)} TO ROLE {quoted(role['role_name'])};")
    for member in store.memberships:
        statements.append(f"GRANT ROLE {quoted(member['role'])} TO USER {quoted(member['user'])};")
    for grant in store.privileges:
        scope, kind = grant["scope"], grant["object_kind"]
        if scope == "object":
            obj = by_id.get(grant["object_id"])
            if obj is None or obj.kind != kind:
                # A retired ID grants no live access. compare_grants reports the stale row.
                continue
            parts = [obj.database, obj.schema]
            if kind != "schema":
                parts.append(obj.name)
            target = kind.replace("_", " ").upper() + " " + ".".join(map(quoted, parts))
        elif scope == "account":
            target = "ACCOUNT"
        elif scope == "database":
            target = f"DATABASE {quoted(grant['database_name'])}"
        elif scope in ("all", "future"):
            container = f"DATABASE {quoted(grant['database_name'])}"
            if grant["schema_name"] is not None:
                container = (
                    f"SCHEMA {quoted(grant['database_name'])}.{quoted(grant['schema_name'])}"
                )
            target = f"{scope.upper()} {kind.replace('_', ' ').upper()}S IN {container}"
        else:
            raise ApplyRefused(f"Unknown committed privilege scope {scope}")
        statements.append(
            f"GRANT {grant['privilege']} ON {target} TO ROLE {quoted(grant['grantee_role'])};"
        )
    return "\n".join([*statements, *policy_statements(store)])
