# Architecture 8: Authorization (Ranger removed)

> **Apache Ranger is gone.** It was removed with StarRocks at the W5 cutover
> (owner decision, 7 December 2026). Authorization now comes from the LakeSpace
> [policy store](architecture/native-engine/POLICY_STORE.md) in PostgreSQL
> (`lakespace_control.lakespace_meta`), enforced by the LakeSpace gateway. This
> page keeps its old file name because other pages link to it; the operator
> view is in [Module 29](29-ranger-access-control.md).

> One named active role, carried in a signed identity assertion, is the only role context for every user-data path.

---

## Architecture

```text
HTTP / MySQL proxy / Studio / ML / task
              |
              v
 SecurityContext(principal, active_role, version)
              |
              v
 identity assertion (Ed25519 JWS: sub, role, scv, sid)
              |
              v
 LakeSpace gateway session (Flight SQL, TLS, one fixed role)
              |
              v
 gateway policy engine  <-- snapshot of the policy store (lakespace_meta)
              |
 role + inherited roles + ownership + privileges
              |
              v
 privilege check + row access policy + masking policy
```

Trust boundaries:

1. The PG user store authenticates users and owns role assignments and the
   default role ([user store](architecture/native-engine/USER_STORE.md)).
2. LakeSpace validates exactly one active role and signs it into each
   gateway session's [identity assertion](architecture/native-engine/IDENTITY_ASSERTION.md).
   The gateway checks the signature and that the role is granted to the
   principal now; a valid assertion grants no privilege by itself.
3. The policy store owns roles, the role hierarchy, privileges, ownership,
   `IMPERSONATE` grants, and row access and masking policies.
4. The gateway is the only decision point. The app adds no policy engine of
   its own and never injects filters.
5. Root and system pools never read user data.
6. The gateway listens only inside the Docker network (TLS, port 32010, no
   host port); clients enter through the web app or the MySQL proxy on 4406.

## Implementation

`SecurityContext` rejects missing principals, root users, empty roles, reserved
role tokens and multi-role strings. A web role switch validates the role
against the user's stored roles, has the gateway confirm it, and only then
commits it to the Redis session, advancing the security context version. A
MySQL proxy connection gets its role at connect time and keeps it.

Privilege, ownership and data policy statements (`GRANT`, `REVOKE`,
`GRANT OWNERSHIP`, row access and masking policies) run in the caller's own
gateway session; the gateway applies them to the policy store, whose
functions check the caller again (an administrator role, the object's owner,
or a holder with grant option). Roles, the role hierarchy and role members are
changed by the app through the store's functions
(`LakeSpacePolicyRepository`, `LakeSpaceRoleAdmin`), and `CREATE`, `ALTER` and
`DROP USER` statements are applied to the user store by the app
(`app/modules/auth/user_ddl.py`). The Access Control service uses the same
paths, so UI and SQL governance converge on one store. See
[SQL frontend architecture](arch-13-sql-frontend.md).

The gateway reads the store as the SERVICE actor `lakespace-policy` on the
engine's own login (`lakespace_meta_engine`). It keeps a snapshot of roles,
privileges, impersonation grants and data policies that it rereads every 5
seconds and trusts for at most 30 seconds after the last successful read.
Past that, statements that need it fail closed
(`LAKESPACE_STORAGE_UNAVAILABLE`); the gateway never grants on a stale or
missing answer.

Privileges are matched by engine object ID, so an object created under a
dropped object's name never inherits its grants or owner. The owner of an
object (the creating role, or the role a `GRANT OWNERSHIP` names) holds every
privilege on it but still needs `USAGE` on its database and schema, and row
access and masking policies apply to the owner as to anyone. Row access and
masking policies are keyed by table name, so a table re-created under its name
keeps its policies.

Listings (`SHOW SCHEMAS`, `SHOW TABLES`, `information_schema` views, Flight
SQL `GetTables`) keep only the tables the active role may read or owns.

The old Ranger-era details on this page (the patched FE's
`RangerAccessRequest.setUserRoles()`, the `information_schema` reflection
policy, Ranger's `_any` listing rule and the `lakespace-managed/...` policies)
no longer apply; they went with StarRocks.

## Integration Points

- Auth and proxy: explicit default role and optional `lakespace_role`
  connection attribute; a proxy connection's role is fixed for its life.
- Query: every statement runs on a gateway session opened for the caller's
  identity; an expired session is renewed with the same identity, and a
  statement with an unknown outcome is never replayed.
- Studio and Agent: active role comes only from the authenticated session.
- Semantic and ML: generated and source SQL keep the caller context.
- Tasks, Feature View builds and agent automations: run as their owner
  through the task worker's impersonation assertion, which needs an
  `IMPERSONATE` grant on the owner in the policy store.
- Caches: principal, role and context version partition data-derived entries.
- Governance: row conditions and masks compile to row access and masking
  policies only.
- Audit: the policy store writes an `audit_log` event for every change in the
  same transaction; LakeSpace also records queries, role switches and security
  administration in `lakespace_meta.audit_log`. The audit record's
  `ranger_policy_ids` column is a legacy field that new events leave empty.

## Configuration

There is no Ranger configuration. The Ranger Admin URL, service name,
control-plane credentials and managed policy prefix
(`RANGER_MANAGED_POLICY_PREFIX`) are no longer settings in
`backend/app/core/config.py`.

The gateway reads the policy store when its configuration names it
(`LAKESPACE_POLICY_STORE_DSN`, written into the gateway configuration by
`lakespace-engine-bootstrap`; the production template sets it). With the store
configured, it is the only source of grants: the bootstrap refuses a
governance script, roles with privileges and users with roles in the operator
policy file. Without it (local development and test fixtures), the gateway
takes users and roles from that policy file
([docker/lakespace-engine/README.md](../docker/lakespace-engine/README.md#users-and-roles)).
The app refuses to start without the gateway location
(`LAKESPACE_GATEWAY_LOCATION`, `grpc+tls://` unless on loopback, with
`LAKESPACE_GATEWAY_TLS_ROOT_CERTS` for the CA) or the identity assertion key
(`LAKESPACE_ASSERTION_SIGNING_KEY`, `LAKESPACE_ASSERTION_KEY_ID`).
