# Architecture 8: Ranger Authorization

> **Historical.** Ranger was removed on 2026-12-07 (W5). Access Control now runs on the
> [policy store](architecture/native-engine/POLICY_STORE.md) and the gateway enforces it.
> This page records the earlier design only.

> One active StarRocks marker role becomes the sole Ranger role context for every user-data path.

---

## Architecture

```text
HTTP / MySQL / Studio / ML / task
              |
              v
 SecurityContext(principal, active_role, version)
              |
              v
 Governed execution -> SET ROLE -> CURRENT_ROLE verification
              |
              v
 patched StarRocks Ranger bridge
              |
 user + groups + userRoles={active_role}
              |
              v
 Ranger: permission + row filter + masking
```

Trust boundaries:

1. StarRocks authenticates users and owns marker assignment/default state.
2. LakeSpace validates exactly one role and reasserts it on every delegated query.
3. Ranger owns policy decisions and role-scoped user attributes.
4. Root and system pools are limited to `LAKESPACE_SYSTEM`, health, and bootstrap.
5. StarRocks port 9030 stays on the compose network; clients enter through 4406.
6. FE reaches Ranger downloads only through an authenticated, allowlisted
   bridge on an internal Docker network; the bridge has no public listener.

## Implementation

`SecurityContext` rejects missing principals, root users, empty roles, reserved
role tokens, and multi-role strings. `RoleActivationService` validates
assignment, Ranger projection, `SET ROLE`, and `CURRENT_ROLE()` before session
state changes. Redis and proxy sessions store assigned, default, and active role
separately and advance the context version after a switch.

The current SQL frontend parses managed security DDL/DCL into typed operations
and routes them to `AccessControlService`; there is no separate regex security
router. UI and SQL governance converge on the same service.
Ranger writes are bounded, authenticated, paginated, idempotent, and
credential-safe. See [SQL frontend architecture](arch-13-sql-frontend.md).

The FE patch adds `RangerAccessRequest.setUserRoles()` for access, row-filter,
and mask requests. `active_role` mode rejects zero or multiple active role IDs.
The upstream-compatible default remains `assigned_roles`; LakeSpace's XML opts in.

Under Ranger, `information_schema` itself is governed. The managed policy
`lakespace-managed/bi/metadata/default_catalog` (provisioned by
`docker/ranger/bootstrap.py`, defined by `compile_reflection_policy`) lets
Ranger's `public` group read the reflection views `tables`, `tables_config`,
`columns`, `views` and `materialized_views`. It adds no object access: the rows
in those views still list only the objects each person's own policies allow.
Native Dataviz needs it because a shared dataset's source identity and schema
are re-verified as each viewer before their query runs. A Ranger row filter
can make the analyzer report a column as nullable for a filtered viewer; that
re-verification keeps the saved nullability when names, order and types match,
and refuses every other difference as a stale schema.

Listing follows Ranger's `_any` access: the FE shows a table in `SHOW TABLES`
and the `information_schema` views when Ranger allows the active role any
access to it. Ranger applies a deny item to `_any` only when the deny covers
every access type of the service definition, so a deny of `select` alone
hides a table's data but not its name from anyone with a wildcard grant
(verified on the pinned FE and Ranger 2.8, 2026-11-23). The Streams journal
guard `lakespace-managed/stream-journals` therefore denies every access type, read
from the service definition, on `__lakespace_stream_*`; see
[LakeSpace Streams](sql_docs/13-lakespace-streams.md#journal-tables). This works the same
for LakeSpace SQL and a direct engine login, with no FE patch.

## Integration Points

- Auth and proxy: explicit default role and optional `lakespace_role` connection attribute (a login that sends the old `lakespace_role` is refused).
- Query: role is reasserted for each delegated execution.
- Studio and Agent: active role comes only from the authenticated session.
- Semantic and ML: generated/source SQL keeps the caller context.
- Tasks: owner principal and execution role are persisted and revalidated.
- Caches: principal, role, and context version partition data-derived entries.
- Governance: row filters and masks compile to Ranger policies only.
- Audit: LakeSpace records queries, role switches, and security administration in
  `LAKESPACE_SYSTEM`; see the deployment limitation for FE Ranger audit destinations.

## Configuration

Ranger is always on; there is no switch to disable it. Configure the Ranger
Admin URL and service name, control-plane credentials, TLS verification, bounded
timeouts, and the managed policy prefix.
StarRocks FE must set `access_control = ranger` and load
`conf/ranger-starrocks-security.xml` plus `conf/ranger-starrocks-audit.xml`.
See `29-ranger-access-control.md` for deployment and migration.
