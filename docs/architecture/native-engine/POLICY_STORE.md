# LakeSpace policy store: ownership, roles, the role hierarchy, privileges, impersonation and data policies

Status: **prepared, not active.** Ranger and the patched StarRocks FE keep
governing the product until the W5 cutover (ADR-003 D1.8). Nothing in the
product path reads this store yet.

ADR-003 D1.1 puts roles, the role hierarchy and object privileges in LakeSpace
PostgreSQL (`lakespace_control.lakespace_meta`). Migration **0066** adds which role owns
each engine object, migration **0068** adds the roles and the role
hierarchy, and migration **0069** adds privileges: on one object keyed by the
engine object ID as ownership is (decided 2026-12-05), and on the account, a
database and the `ALL` and `FUTURE` scopes keyed by name. Migration **0070**
adds who may act as which user (`IMPERSONATE`), which the gateway reads for
the task worker's assertions. Migration **0079** adds row access and masking
policies and where they are attached. A gateway with `policy_store` reads
roles, privileges and policies only from this store; without it,
`lakespace-policy` answers them from its configuration or a loaded governance
script.

## Tables and functions (0066)

The migrations that created the store named its objects `nova_*`. Migration <!-- rebrand-r8: keep -->
0130 renames every table, index, constraint, row policy, trigger and function
to `lakespace_*` (`audit_nova_*` to `audit_lakespace_*`), rewrites the <!-- rebrand-r8: keep -->
function bodies that name them, and refuses to apply while any stored body,
policy, view, constraint or default still names an old object. The audit
object types the triggers write change the same way (`lakespace_user`,
`lakespace_role`, `lakespace_privilege`, `lakespace_impersonation`,
`lakespace_data_policy`); rows written before keep the type they were written
with.

| Object | Purpose |
| --- | --- |
| `lakespace_object_ownership` | One owner per engine object, keyed by the engine object catalog's object ID (`lakespace_engine.engine_objects.object_id`). Columns: owner role, source (`create`, `reconcile`, `transfer`), row revision, who granted it and when |
| `lakespace_policy_revision` | One row. Every ownership change bumps it in the same transaction, so a cached decision is never older than the change |
| `grant_ownership_if_unowned(object, role, source)` | Grants an owner to an object without one and returns `granted`. If an earlier grant or a transfer won, it returns `already_owned` and changes nothing |
| `transfer_ownership(object, role, revision)` | `GRANT OWNERSHIP`: compare-and-swap on the row revision (`40001` when it changed). Only an administrator or the current owner may transfer |
| `retire_ownership(objects)` | Removes the owners of objects the catalog no longer has, and returns them |

Every grant, transfer and retirement writes an `audit_log` event in the same
transaction: `OWNERSHIP_GRANTED`, `OWNERSHIP_TRANSFERRED` (with the previous
owner) or `OWNERSHIP_RETIRED`. A reconciler repair is a grant with source
`reconcile`. Reverse with `rollback/0066_nova_policy_grants.sql` <!-- rebrand-r8: keep -->
(`--revert 66`, see [PG_MIGRATIONS.md](../production-refactor/PG_MIGRATIONS.md)).

## Roles and the role hierarchy (0068)

| Object | Purpose |
| --- | --- |
| `lakespace_roles` | One row per role: the name (folded to lowercase, with the user store's rules), an optional comment, `built_in`, a row revision, who created and changed it and when. `accountadmin` is created by the migration as built in |
| `lakespace_role_grants` | The hierarchy: `grantee_role` inherits the privileges of `granted_role` |
| `create_role(role, comment)` | `created`, or `exists` when a role of that name (in any case) exists; `IF NOT EXISTS` is the caller's choice of whether that is an error |
| `set_role_comment(role, comment, revision)` | Compare-and-swap on the row revision (`40001` when it changed); returns the new revision |
| `drop_role(role, revision)` | Compare-and-swap on the row revision. Refused while a user holds the role (`lakespace_user_roles`) or it owns an engine object (`lakespace_object_ownership`), with `23503`. Its hierarchy edges are removed with it, each audited |
| `grant_role_to_role(granted, grantee)` | `granted` or `already_granted`. A grant that makes a cycle is refused (`23514`) |
| `revoke_role_from_role(granted, grantee)` | `revoked` or `not_granted` |
| `policy_store_roles()` | Every role with what it inherits directly, its revision and the store revision the graph was read at |
| `policy_store_session_roles()` (0122) | The same shape, limited to the roles the signed-in person holds and their active role, with everything those inherit. Any bound person on the web login may call it |

- **ACCOUNTADMIN.** It cannot be dropped or commented, and no role can be
  revoked from it (`42501`, "protected role", as governance.md section 1
  requires). Roles may be granted to it. Only an `ACCOUNTADMIN` actor grants
  `accountadmin` to a role or revokes it from one.
- **Serialised changes.** Every change takes one advisory lock first, so a
  cycle check or a dependency check never races another change: two
  opposite grants at once leave one edge and refuse the other.
- **Revision and audit.** Every change bumps `lakespace_policy_revision` (0066) and
  writes an `audit_log` event in the same transaction: `CREATE_ROLE`,
  `ALTER_ROLE`, `DROP_ROLE`, `GRANT_ROLE` and `REVOKE_ROLE` (object type
  `lakespace_role`; a hierarchy edge is recorded under its grantee).
- **Callers.** Administrators (active role `accountadmin`, `securityadmin`,
  `user_admin` or `security_admin`) on the web login change roles, through
  the functions only: no login has a grant on the tables. The gateway's
  `GRANT ROLE` and `REVOKE ROLE` reach the hierarchy through
  `change_role_grant` on the engine's login ([Roles granted in
  SQL](#roles-granted-in-sql-0136)). The engine's policy
  reader, the SERVICE actor `lakespace-policy` on the engine's own login
  (`lakespace_meta_engine`, 0080), may call `policy_store_roles()` and read the
  store revision, and nothing else.
- **A person's own roles (0122).** Someone who is not an administrator reads
  only `policy_store_session_roles()`: the Explorer access panel, the role
  descriptions on their profile and `SHOW ROLES` use it to show the roles
  their session reaches, never the rest of the graph. A service principal is
  refused (`42501`). `policy_store_revision()` (0122) gives any bound actor
  of the product workloads the store revision: Query Autopilot replays a
  captured query only while it is unchanged. Reverse with
  `rollback/0122_policy_store_session_reads.sql` (`--revert 122`); tests in
  `backend/tests/integration/test_metadata_policy_session_reads.py`.
- Reverse with `rollback/0068_nova_policy_roles.sql` (`--revert 68`). The <!-- rebrand-r8: keep -->
  audit history and the store revision stay.
- Tests: `backend/tests/integration/test_metadata_policy_roles.py` on PG17 in
  CI's metadata job.

## Privileges (0069)

| Object | Purpose |
| --- | --- |
| `lakespace_object_privileges` | A privilege on one engine object: its object ID (`lakespace_engine.engine_objects`), its kind, the privilege, the grantee role, `grant_option`, who granted it and when |
| `lakespace_scope_privileges` | A privilege by name: on the account, on a database, or on `ALL` or `FUTURE` objects of one kind in a database or schema |
| `grant_object_privilege(object, kind, privilege, role, grant_option)` | `granted`, or `already_granted` when nothing changes; granting with grant option a privilege held without it adds the option |
| `revoke_object_privilege(object, privilege, role, grant_option_only)` | `revoked` or `not_granted`; `REVOKE GRANT OPTION FOR` keeps the privilege |
| `grant_scope_privilege(scope, database, schema, kind, privilege, role, grant_option)` and `revoke_scope_privilege(...)` | The same for grants by name; `scope` is `account`, `database`, `all` or `future` |
| `grant_database_creator(database, role)` | `granted`: `USAGE` and `CREATE SCHEMA` on a new internal database for the role that created it (0128, below) |
| `retire_object_privileges(objects)` | Removes the grants of objects the catalog no longer has; returns the objects that had grants |
| `policy_store_privileges()` | Every grant, with the store revision it was read at (`scope` `object` for a grant on one object) |

- **Kinds and privileges.** A privilege is stored only for a kind the parser
  allows it on (`privileges_for` and `create_privileges_for` in lakespace-sql,
  governance.md section 2), or as `ALL`. Anything else is `23514`. Privilege
  names are stored in upper case with single spaces. One object keeps one
  kind (`22023` otherwise). `OWNERSHIP` is never a privilege row: it is
  `lakespace_object_ownership` (0066).
- **Who grants.** Administrators on the web login grant anything. On one
  object, a USER actor on the web login also grants or revokes when its
  active role owns the object (0066) or holds that privilege with grant
  option. Grants by name are for administrators only. Everyone else gets
  `42501`.
- **Roles.** A grant names a role of `lakespace_roles` (`23503` otherwise).
  Dropping a role drops its grants, each audited. Nothing is revoked from
  `accountadmin` (`42501`, "protected role").
- **Revision and audit.** Every change bumps `lakespace_policy_revision` and
  writes an `audit_log` event in the same transaction: `GRANT_PRIVILEGE`,
  `ALTER_GRANT` (grant option added or removed) and `REVOKE_PRIVILEGE`
  (object type `lakespace_privilege`, object name the object ID, `database.schema`
  or `account`). Two identical grants at once store one row.
- **Callers.** No login has a grant on the tables. The policy reader
  (`lakespace-policy` on the `lakespace_meta_engine` login) and administrators call
  `policy_store_privileges()`. The ownership actor (`lakespace-object-ownership`)
  calls `retire_object_privileges`.
- **User role grants.** `lakespace_user_roles.role_name` references `lakespace_roles`,
  so a user is granted only a role the store has. The migration creates no
  role: once the epoch is published the migrator cannot write the audit log.
  While a user holds a role the store lacks, the migration fails (`23503`)
  and changes nothing; an administrator creates that role with
  `create_role` (audited) and runs the migration again. The user import
  (D3.6) holds a user whose role is not in the store (`role_not_in_store`)
  and never creates roles.
- Reverse with `rollback/0069_nova_policy_privileges.sql` (`--revert 69`). It <!-- rebrand-r8: keep -->
  drops the key and the privilege tables. Roles, the audit history and the
  store revision stay.
- Tests: `backend/tests/integration/test_metadata_policy_privileges.py` on
  PG17 in CI's metadata job.

## Impersonation (0070)

`GRANT IMPERSONATE ON USER <user> TO ROLE <role>` lets the role act as that
user. The task worker's role needs it on a task's owner before the gateway
opens a session as the owner (IDENTITY_ASSERTION.md, step 8). This store is
the only place the grant lives: a governance script that grants anything on
a user is refused, and the static configuration has no user privileges.

- `lakespace_impersonation_grants(grantee_role, user_name, granted_by,
  granted_at)`: one row per grant. The role references `lakespace_roles` and the
  user references `lakespace_users`; dropping either drops its grants, each one
  audited. Row security is forced; only the functions below touch the rows.
- `grant_impersonation(user, role)` returns `granted` or `already_granted`;
  `revoke_impersonation(user, role)` returns `revoked` or `not_granted`.
  Administrators call them on the web login, as for roles (0068). Acting as
  a user who holds `accountadmin` is granted and revoked by an
  `accountadmin` actor only. A change takes the role-change lock, bumps the
  store revision and writes a `GRANT_IMPERSONATION` or
  `REVOKE_IMPERSONATION` audit record in the same transaction.
- `policy_store_impersonations()` lists every grant with the store revision,
  for administrators and the policy reader (`lakespace-policy` on the
  `lakespace_meta_engine` login).
- The grant names one role exactly: it is not inherited through the role
  hierarchy, and `ALL` on a user does not exist.
- Reverse with `rollback/0070_nova_policy_impersonation.sql` (`--revert 70`). <!-- rebrand-r8: keep -->
  The audit history and the store revision stay.
- Tests: `backend/tests/integration/test_metadata_policy_impersonation.py`
  on PG17 in CI's metadata job.

## Row access and masking policies (0079)

Row access and masking policies are `CASE` expressions on `CURRENT_ROLE()`
(ADR-002 Q5, grammar/governance.md sections 3 and 4). The store keeps each
one as its `CREATE` statement and does not parse SQL: the gateway checks the
statement before it is stored, and compiles it when it loads it.

- `lakespace_data_policies(policy_name, policy_kind, definition, created_by,
  created_at)`: one row per policy, named in full (`database.schema.name`,
  folded as the engine folds names). `policy_kind` is `row_access` or
  `masking`. One name is one policy, of either kind.
- `lakespace_policy_attachments(database_name, schema_name, table_name,
  column_name, policy_kind, policy_name, bound_columns, attached_by,
  attached_at)`: where a policy applies. `column_name` is `''` for a table's
  row access policy and the masked column for a mask. `bound_columns` are the
  columns the policy's parameters read, in order. A table has at most one row
  access policy and a column at most one mask.
- Tables are keyed by name, as Ranger's row filters and masks are, not by
  object ID: a table dropped and created again under its name keeps its
  policies, so replacing a table never drops its mask.
- `create_data_policy(name, kind, definition, if_not_exists)` returns
  `created`, or `exists` with `if_not_exists`; otherwise a taken name is
  `42710`. `drop_data_policy(name, kind)` returns `dropped` or `not_found`;
  an attached policy is refused (`2BP01`). `attach_data_policy(database,
  schema, table, column, kind, name, bound)` returns `attached`; a missing
  policy (or one of the other kind) is `42704` and a taken table or column
  `42710`. `detach_data_policy(database, schema, table, column, kind, name)`
  returns `detached` or `not_attached`; a `NULL` name detaches whatever is
  attached there.
- Who changes them: an administrator role (`accountadmin`, `securityadmin`,
  `user_admin`, `security_admin`), on the web login or as the signed-in USER
  on the engine's login (`lakespace_meta_engine` since 0080, as 0078). Every change takes the
  policy lock, bumps the store revision and writes a `CREATE_POLICY`,
  `DROP_POLICY`, `ATTACH_POLICY` or `DETACH_POLICY` audit event without the
  policy's body.
- `policy_store_data_policies()` lists the policies (with their definition)
  and then the attachments, each with the store revision, for administrators
  and the policy reader.
- Reverse with `rollback/0079_policy_store_data_policies.sql` (`--revert
  79`). The audit history and the store revision stay.
- Tests: `backend/tests/integration/test_metadata_policy_data_policies.py`
  on PG17 in CI's metadata job.
- **Replacing a policy (0120).** `replace_data_policy(name, kind,
  definition, arity)` serves `CREATE OR REPLACE`: it creates the policy when
  the name is free (`created`) and otherwise changes the definition in the
  same transaction, with its attachments kept (`replaced`). A table is never
  unfiltered and a column never unmasked while a policy changes, as a detach,
  drop, create and attach would leave them. A name held by the other kind
  is `42710`. `arity` is the number of parameters the gateway read from the
  statement; a replacement that differs from the columns an attachment
  binds is `42P13`, so the policy must be detached first. 0120 extends the
  audit trigger to `UPDATE`, recorded as `REPLACE_POLICY` without the body.
  The web login and the engine's login may call it. Reverse with
  `rollback/0120_policy_store_replace_data_policy.sql` (`--revert 120`).
  Tests: `backend/tests/integration/test_metadata_policy_replace_data_policy.py`.

## App API

`app.modules.access_control.policy_store.LakeSpacePolicyRepository` is the
app's API over the functions above, inside the caller's actor-bound metadata
transaction (`metadata_db().transaction(actor)`). It reads the roles with
their revisions and what each inherits (`roles()`), every grant (`grants()`)
and every `IMPERSONATE` grant (`impersonations()`), each with the store
revision. It changes them through the same functions: `create_role`,
`set_role_comment`, `drop_role`, `grant_role` and `revoke_role` for the
hierarchy; `grant_on_object` and `revoke_on_object` by object ID;
`grant_by_name` and `revoke_by_name` for the account, a database, and `ALL` or
`FUTURE`; and `grant_impersonation` and `revoke_impersonation`. It adds no rule
of its own. The store's refusals reach the caller as the metadata database's
errors:

- `MetadataPermissionDenied` (`42501`)
- `MetadataConflict` (`40001`, a stale revision)
- `MetadataIntegrityViolation` (`23503` or `23514`)
- `MetadataOperationFailed` (an unknown role)

Users and their role assignments are `app.modules.auth.user_store.LakeSpaceUserRepository`
(0065). The user import (D3.6) and the users and roles administration on the
LakeSpace engine use these two. Tests: `backend/tests/integration/test_metadata_policy_store_api.py`
on PG17 in CI's metadata job.

On the LakeSpace engine, the users router's role endpoints go to
`app.modules.users.lakespace_roles.LakeSpaceRoleAdmin` over these two
repositories. Those endpoints are list, create, detail, drop, members,
the privileges read, and assigning and revoking a user's role. Responses
keep the shapes of the StarRocks path:

- members are `users`, `nested_roles` (what the role inherits) and
  `parent_roles` (roles that inherit it);
- privileges use the grant row keys, with `AUTHORIZATION_PROVIDER`
  `LakeSpace`.

The `ACCOUNTADMIN` guards stay in the app as well as in the store. A store
refusal keeps its status (403, 409, 503).

Privileges on these pages are listed and changed through the caller's own
engine session, because only the engine names an object by its object ID:
`SHOW GRANTS TO ROLE` lists them, and `GRANT` and `REVOKE` change them
(`LakeSpaceRoleAdmin.privileges` and `change_privilege`). The request and
response shapes stay the Ranger ones, read with the LakeSpace meaning:
`catalog`/`OBJECT_CATALOG` is the database, `database`/`OBJECT_DATABASE` the
schema, and `object_name`/`OBJECT_NAME` the object. `OBJECT_TYPE` and the
request `scope` are `SYSTEM` (the account), `CATALOG` (a database),
`DATABASE` (a schema), the object kind (`TABLE`, `DYNAMIC TABLE`, ...), or
`ALL <kind>` / `FUTURE <kind>`, so a listed row sent back revokes the same
grant. Every name is written as a quoted identifier.

The user endpoints go to `app.modules.users.lakespace_users.LakeSpaceUserAdmin`
on LakeSpace. These are list, detail, create, update, password reset, drop,
grants, authentication and default roles. A LakeSpace user has exactly one
default role, which is added to their roles, and no host, connection limit or
StarRocks session properties: a request that sets those is refused rather
than ignored. An update is one transaction. A new user and a reset password
must change the password at the next sign-in. The `root` and `lakespace_admin`
guards stay. The store keeps one unlocked `accountadmin` holder.

Tests: `backend/tests/integration/test_metadata_lakespace_roles_admin.py` and
`test_metadata_lakespace_users_admin.py` on PG17, and
`backend/tests/unit/test_users_lakespace_roles.py`.

## Model grants in the ML API (0135)

Decision B (docs/roadmap/DECISIONS_2026-12-11.md), built 2026-12-12. Models
are trained, stored and scored by the app; the gateway has no model object,
so it grants nothing with a model grant. The app's ML API checks them.

- **What the store holds.** `USAGE` (or `ALL`) on one model is a grant on
  object kind `model` keyed by the ML registry's model ID
  (`lakespace_object_privileges`); `ALL` or `FUTURE MODELS IN DATABASE` or
  `IN SCHEMA` is a grant by name (`lakespace_scope_privileges`). The latter
  is written by the gateway's `GRANT`; the former by the users router's role
  privileges (`LakeSpaceRoleAdmin`, scope `MODEL`), which names the model by
  ID, or by name in its database (and schema) when one owner has that name
  there, and calls `grant_object_privilege` / `revoke_object_privilege` in
  the administrator's own metadata transaction. Those functions check the
  administrator and audit the change. A model imported with an ID that is
  not a UUID cannot be granted. The role's privilege list adds these grants
  from `policy_store_privileges()`, named from the registry, because
  `SHOW GRANTS TO ROLE` leaves out objects the engine catalog does not have.
- **The read.** `policy_store_session_model_grants()` (0135) returns the
  model `USAGE`/`ALL` grants that reach the caller's active role, directly
  or through the hierarchy, with the store revision. Only the active role
  counts, not other roles the person holds. Bound USER or SERVICE actors of
  the web, query, proxy, agent and automation logins may call it, each bound
  as its own service identity; other logins are refused (`42501`).
  `LakeSpacePolicyRepository.session_model_grants()` reads it.
- **The rule.** `app.modules.access_control.model_access` applies it; there
  is no second policy engine. The owner is the person who trained the model
  (`created_by`, the ML naming contract), under any active role, with no
  store read. Use (detail, versions, predict, forecast, pointing one's own
  alias at it) needs ownership or a grant above; names compare exactly. An
  active `ACCOUNTADMIN` sees every model of its tenant so that it can grant
  them, but needs `USAGE` to score with one, as the gateway gives it no
  implicit table read. Changing the description and deleting need the
  owner; the ML tables' row security refuses anyone else as well.
- **Where it applies.** Every ML API path that lists, reads, scores,
  changes or deletes a model: the model list (only visible models, each
  with `access` `owner`, `usage` or `administrator`), detail, lineage,
  description, delete, prediction and forecast by version, alias
  resolution for prediction, batch prediction, materialization and
  forecast, alias creation, and the gateway's `PREDICT` and `FORECAST`
  callback (which binds the statement's user and role as the metadata
  actor). The naming contract stays: a name in `PREDICT`/`FORECAST`
  resolves the caller's own model, else the caller's alias, else the one
  model of that name in the database shared with the active role by
  `USAGE`; several shared models of one name are refused (404, "use an
  alias"), and an alias may point at a shared model.
- **Failure and audit.** An unreadable store, or an actor the store
  refuses, grants nothing (503 `Model access could not be checked`). A
  model the caller cannot see is answered as not found (404), one it can
  see but not use or change is 403. Each refusal is an audit event
  (`event_type` `ml`, action `MODEL_SEE`, `MODEL_USE` or `MODEL_MANAGE`,
  status `DENIED`, the model ID and a reason), never a row or a feature.
- **What the gateway still does not do.** It does not check model grants
  (it logs and skips `ALL`/`FUTURE` models), it refuses `GRANT ... ON MODEL
  <name>` for one model (`LAKESPACE_FEATURE_UNSUPPORTED`), and the ownership
  reconciler does not retire grants of a deleted model, because models have
  no owner row in this store. Model IDs are random, so a leftover grant never
  reaches another model; the role's privilege list leaves it out.
- **Tests.** `backend/tests/unit/test_ml_model_access.py` (the rule, the
  refusals, the list, the API and scoring paths),
  `backend/tests/unit/test_users_lakespace_privileges.py` (granting one
  model) and `backend/tests/integration/test_metadata_policy_model_grants.py`
  on PG17 (the hierarchy, the active role only, logins, a revoke, reversal).

## Why object IDs, and why no shared transaction

- **Object IDs, not names.** An object that takes a dropped object's name
  never inherits its owner. `UNDROP` and `RENAME` keep the owner.
- **No shared transaction.** The object catalog is in the engine's own
  database (`lakespace_engine`), and the policy store is in `lakespace_control`. They
  cannot share a PostgreSQL transaction.
  1. On `CREATE`, the engine first records the creating role as the
     catalog's `owner_role`. That record is the persisted intent.
  2. It then calls `grant_ownership_if_unowned` with source `create`.
  3. If that call fails, `CREATE` still succeeds with the warning "ownership
     pending; reconciler will apply it". Until then the object has no owner,
     so only administrators may change it (fail closed).
  4. The ownership reconciler grants the owner from the catalog record, with
     source `reconcile`. It runs on gateway start and on a short interval.
     It also retires the owners of objects the catalog no longer has.
- **The catalog's `owner_role` is a display copy.** It records the creator.
  Privilege checks read only this store, and `GRANT OWNERSHIP` updates both.

## Callers and logins

- **Ownership service and reconciler:** the engine's ownership service and
  reconciler act as the SERVICE actor `lakespace-object-ownership` through the
  `lakespace_meta_engine` login.
  - That actor alone may call `grant_ownership_if_unowned` and
    `retire_ownership`.
  - That actor alone reads the two tables (forced row security).
  - Any other actor on that login, and every other login, is refused.
- **Transfers:** 0071 granted `transfer_ownership` to the
  `lakespace_meta_maintenance` login; 0080 moves it to `lakespace_meta_engine`. The
  gateway calls it for `GRANT OWNERSHIP ON <object>` as the signed-in USER and its active role, which the function
  checks again (an administrator role or the current owner).
- **Privilege changes:** 0078 grants `grant_object_privilege`,
  `revoke_object_privilege`, `grant_scope_privilege` and
  `revoke_scope_privilege` to the `lakespace_meta_maintenance` login, and their
  guards accept that login besides `lakespace_meta_web` for a USER actor only;
  0080 moves the grants and the guards to `lakespace_meta_engine`.
  The gateway calls them for `GRANT` and `REVOKE` of privileges as the
  signed-in USER and its active role; the functions check as on the web
  (an administrator role, the object's owner or a holder with grant option
  on one object; an administrator role by name). Services on that login
  grant nothing. Tests:
  `backend/tests/integration/test_metadata_policy_grant_login.py`.

## Engine side

- `lakespace_policy::ownership` holds the store interface, `grant_on_create`
  (a failed grant leaves the `CREATE` with the pending warning) and the
  `Reconciler`. One pass grants every catalog object with a recorded
  owner that the store lacks (source `reconcile`; live and dropped objects,
  so `UNDROP` keeps its owner) and retires the owners of objects the
  catalog no longer has (the `DROP ... CASCADE` purge). A failed pass is
  reported and retried at the next one.
- `lakespace_gateway::policy_store::PgOwnership` is the PostgreSQL client. Each
  call is one transaction under the metadata transaction protocol: the
  server's logging must keep statements private, the actor is the SERVICE
  `lakespace-object-ownership`, the shared deployment lock is held, and the
  deployment state must carry the configured epoch and schema version 66
  or later; writes wait while the store is in maintenance. It connects with
  verified TLS (`sslmode=verify-full`). A commit with an unknown outcome is
  not replayed: the next reconciler pass reads the store again.
  Its PostgreSQL 17 tests (`lakespace-gateway` `tests/it/policy_store.rs`) run
  through `engine/scripts/policy-store-pg17.py` on a disposable deployment.
- **Privilege checks.** With `policy_store`, the owner recorded here holds
  `OWNERSHIP` on the object, and with it `ALTER`, `DROP` and `OPERATE`, in
  addition to what the governance script or the static privileges grant
  (until W5 both apply). The owner of a schema also holds `USAGE` and every
  `CREATE <kind>` on it (grammar/governance.md section 2), so the role that
  creates a schema creates tables and other objects in it with no further
  grant; it still needs `USAGE` on the database. No other `CREATE` privilege
  comes from ownership. Each DDL statement resolves the live object of the name in
  the object catalog to its object ID and reads that object's owner; no
  object ID or owner is cached across statements, so a transfer applies to
  the next statement and a dropped or replaced object's owner never passes
  to the object that now has its name. A database has no owner here. A
  store that cannot be answered fails the statement
  (`LAKESPACE_STORAGE_UNAVAILABLE`); it never grants. Owners are matched to the
  active role only: the role hierarchy arrives with the rest of D1.1.
- **Reading as the owner.** The owner holds every privilege on its object
  (grammar/governance.md section 2), so a role reads a table it owns here
  without a `SELECT` grant (W5 rehearsal finding 5). Before a statement's
  policies apply, the planner asks this store for the owner of each table
  the statement scans that the role is refused. The owner then reads under
  the table's row access and masking policies, with `USAGE` on its database
  and schema still required. A granted table is not looked up, and a store
  that cannot be answered fails the statement. In a governance script,
  `GRANT OWNERSHIP` gives the same. Every check that reads a table outside
  a scan asks the same way, for an owner or a `SELECT` grant held here:
  `UPDATE`, `DELETE`, `MERGE` and `INSERT OVERWRITE` on their target,
  `CREATE STREAM` on its source, reading, describing and consuming a stream,
  time travel, a view's own grant and a linked table
  (`policy::read_policy`). Tests:
  `backend/tests/integration/test_gateway_owner_writes_policy_store_stack.py`.
- **Ownership transfer.** The gateway resolves the live table, view, schema,
  stream, task, dynamic table, stage, pipe or function to its catalog ID.
  Migration 0071 checks the signed-in actor, active role and ownership row
  revision when transferring that ID. With `KEEP CURRENT GRANTS` (the
  default) existing grants remain in force. With `DROP CURRENT GRANTS` the
  gateway calls `transfer_ownership_dropping_grants` (0136), which makes the
  same checks, moves the owner and removes every privilege granted on that
  one object in the same transaction, each removal audited
  (`REVOKE_PRIVILEGE`); grants by name (`ALL`, `FUTURE`, a database, the
  account) are not on the object and stay. The gateway then reads the store
  again, so the next statement no longer sees the removed grants. A refused
  transfer changes neither the owner nor the grants.
  Tasks, pipes and dynamic tables keep the named execution user and take
  the new role. A changed catalog revision fences publication of an older
  owner. The reconciler repairs a stale display or run role from the store.
  The [W5 plan](W5_CUTOVER_PLAN.md) tracks transfer of database and
  account-connection ownership.
- **`ALTER PIPE ... SET RUN_AS_USER`.** The session needs `OWNERSHIP` of
  the pipe and `IMPERSONATE` on the user (the snapshot below, through
  `PolicyProvider::may_impersonate`), or `accountadmin`. The user must be
  able to activate the pipe's role. Grants too old to answer fail the
  statement (`LAKESPACE_STORAGE_UNAVAILABLE`).
- **Impersonation.** `lakespace_gateway::policy_store::PgImpersonations`
  reads `policy_store_impersonations()` as the policy reader `lakespace-policy`,
  under the same transaction protocol, and needs schema version 70 or later.
  A sign-in cannot wait on PostgreSQL, so `lakespace_gateway::impersonation`
  keeps a snapshot that a background task reads at start and every 5
  seconds. The snapshot answers for 30 seconds after its last successful
  read; before the first read, after that, and without `policy_store`,
  every task worker assertion is refused (`impersonation_not_granted`). A
  revoked grant therefore stops being honoured within 30 seconds.
- The gateway runs the reconciler when `policy_store` is configured
  (engine README), at start and on an interval. When it retires the owner of
  an object the catalog no longer has, it removes that object's privilege
  grants (`retire_object_privileges`) in the same transaction (schema
  version 69 or later). Grants on an object that never had an owner are not
  found this way. Each repair is an
  `ownership_repair` audit record and a
  `lakespace_gateway_ownership_repairs_total{action}` count (`granted`,
  `retired`, `failed`).
- With `policy_store`, `CREATE TABLE`, `CREATE SCHEMA` and the new table of
  `CREATE OR REPLACE TABLE` (a new object) call `grant_on_create` for the
  creating role after the object is recorded. When the grant fails, the
  statement succeeds with the `lakespace.warning` `ownership pending; reconciler
  will apply it`; the record keeps the owner, and the next reconciler pass
  grants it. `UNDROP` keeps the object ID, so it needs no grant. Without
  `policy_store` (the static configuration) nothing is granted. The
  `lakespace-gateway` test `tests/it/create_ownership.rs` covers this against
  the catalog stack with in-memory stores.
- **Privileges for DDL.** With `policy_store` and an object catalog,
  `lakespace_gateway::policy_store::PgPrivileges` reads `policy_store_roles()`
  and `policy_store_privileges()` as `lakespace-policy` in one transaction (schema
  version 69 or later); both lists must carry the same store revision, or the
  read is refused and the next one is taken. `lakespace_gateway::store_grants`
  keeps the result as a snapshot on the same terms as impersonation: read at
  start and every 5 seconds, answering for 30 seconds after the last
  successful read. The planner asks it (`PolicyProvider::grants`) when the
  provider refuses a privilege, before ownership. The answer is the policy
  engine's `may_ddl` over the store's roles and hierarchy: `USAGE` on the
  database and schema besides the privilege, through the role and what it
  inherits. A grant on one object is matched by the object ID of the live
  object of the name asked about, and of its schema, read from the object
  catalog for each question, so a replaced object's grants never pass to the
  new one. Grants too old to answer fail the statement
  (`LAKESPACE_STORAGE_UNAVAILABLE`). Grants by name on the account, a
  database, and `ALL` or `FUTURE` tables, views, tasks, stages, pipes,
  dynamic tables or streams in a schema or in a whole database apply (a
  database grant reaches every schema of it, with `USAGE` on each schema
  still needed; a scope never grants ownership, so `ALTER` and `DROP` still
  need the owner). `ALL` and `FUTURE` models, and grants on connections,
  are left out (logged): the gateway grants nothing with them. Models are
  not engine objects; the app's ML API applies model grants itself
  ([Model grants in the ML API](#model-grants-in-the-ml-api-0135)).
- **Role activation.** The same read takes `policy_store_user_roles()`
  (metadata 0077, schema version 77 or later): every user's direct role
  grants and whether the user is locked. A locked user is left out of the
  snapshot. When the provider refuses to let a user activate a role (sign-in
  and `USE ROLE`), the gateway asks the snapshot: the role granted to the
  user, directly or through the store's role hierarchy. Grants too old to
  answer fail the activation (`LAKESPACE_STORAGE_UNAVAILABLE`) rather than
  refuse it. The snapshot's unlocked users are also principals that an
  identity assertion may name (IDENTITY_ASSERTION.md step 6), as enabled
  users with no service purpose. A configured principal is answered as
  configured, and a stale snapshot knows no store user.
- **Reads.** When the provider refuses a role a table it scans, and the role
  does not own it, the planner asks the same snapshot for `SELECT` on it:
  granted on the table's object ID or on all tables of its schema or
  database, with `USAGE` on the database and schema. A view is also read
  through `SELECT` on all views (or future views) of its schema or database; that grant reads no table
  and allows no row changes. A stream, likewise, through `SELECT` on all
  streams (or future streams) of its schema or database; the object catalog
  says which scanned name is a view or a stream. A granted table is read through
  `PolicyProvider::granted_table_policy`, which applies the table's row
  access and masking policies (below). Grants too old to answer fail the
  statement. With the store as the only source of grants (below) the
  gateway serves these reads itself; a provider that does not know them,
  with no policy store, refuses them (fail closed).
- **Row access and masking policies.** A session runs `CREATE [OR REPLACE] [IF NOT
  EXISTS] ROW ACCESS | MASKING POLICY`, `DROP ROW ACCESS | MASKING POLICY
  [IF EXISTS]`, `ALTER TABLE t ADD | DROP ROW ACCESS POLICY p` and `ALTER
  TABLE t ALTER COLUMN c SET | UNSET MASKING POLICY p` against this store
  (`GrantLookup::change_policy`), as the signed-in user and its active role;
  the store decides who may. Names are taken in full (the session's database
  and schema complete a short one). Before a change is written, the gateway
  checks it against the store as last read (fresh, or
  `LAKESPACE_STORAGE_UNAVAILABLE`): a policy whose branch names a role the
  store does not have is `LAKESPACE_OBJECT_NOT_FOUND`, and a mask attached to
  a column whose type is not its argument's (a `VARCHAR` argument fits a
  `VARCHAR(n)` column) is `LAKESPACE_TYPE_MISMATCH`; nothing is written. `CREATE OR REPLACE` of a policy changes its
  body in one store transaction and keeps its attachments (0120); a
  replacement that reads a different number of columns than an attachment
  binds is refused (`LAKESPACE_DEPENDENT_OBJECTS`): detach it first.
  After a change the gateway reads the store again. With each read the
  gateway compiles the stored policies against each table's live schema, as
  it compiles the governance script's: a query reads the branches of the
  active role and every role it inherits, and the most restrictive wins.
  A table whose policy does not compile, or
  whose schema cannot be read, is refused to every role
  (`LAKESPACE_PERMISSION_DENIED`) until it does; other tables are not
  affected. A table with a row access policy or a mask on the same column in
  both the governance script and this store is refused, and a stale store
  refuses every table (`LAKESPACE_STORAGE_UNAVAILABLE`); policies are never
  skipped.
- **GRANT and REVOKE of privileges.** A session runs `GRANT <privileges>
  ON <target> TO ROLE r [WITH GRANT OPTION]` and `REVOKE [GRANT OPTION FOR]
  <privileges> ON <target> FROM ROLE r` against the policy store
  (`GrantLookup::change`), as the signed-in user and its active role
  (0078). A grant on a schema, table, view, stream, dynamic table, stage,
  task or pipe is recorded by the object's live object ID, so the object
  must exist. The account, a database, and `ALL` or `FUTURE` tables, views,
  streams, tasks, stages, pipes or models in a database or schema are
  recorded by name. Several privileges in one statement are one
  transaction. The store's functions decide who may, and their refusal
  (`LAKESPACE_PERMISSION_DENIED`) is the statement's. After a change the
  gateway reads the store again, so the next statement sees it. Grants on
  connections, functions, models by name, users, policies, and `ALL`
  databases or schemas are refused (`LAKESPACE_FEATURE_UNSUPPORTED`).
  `GRANT ROLE` and `REVOKE ROLE` are statements here too ([Roles granted
  in SQL](#roles-granted-in-sql-0136)).
- **Tests of grants and policies through SQL.**
  `grants_and_policies_in_the_store_govern_reads` in lakespace-gateway's
  `tests/it/policy_store.rs` (PG17, CI's "Engine policy store (PostgreSQL
  17)" job) runs `GRANT`, `REVOKE`, `CREATE ROW ACCESS | MASKING POLICY` and
  their attachments in sessions over this store, with it as the only source
  of grants, and reads under each role: a grant on one table and `ALL` and
  `FUTURE` grants, a revoke on the next statement, row access branches and
  `ELSE`, each mask kind's value, and the two refusals above
  (NSQL-GOV-001..003, NSQL-POL-001..003 and -007..010).
- **A new database's creator (0128).** `CREATE DATABASE d` (an internal
  database, grammar/ddl.md section 2) grants the creating role `USAGE` and
  `CREATE SCHEMA` on `d` through `grant_database_creator(d, role)`
  (`GrantLookup::grant_database_creator`), not `GRANT`: a grant on a
  database is an administrator role's, and the creator often is not one.
  Only the engine's login calls it, as the signed-in USER whose active role
  is `role` and holds `CREATE DATABASE` (or `ALL`) on the account, directly
  or through the hierarchy, and only for a database with no grant yet;
  anything else is `42501`. Each grant is audited and the revision bumped.
  A refusal leaves the database made and the statement's notice
  (`lakespace.warning`) says what was not granted; the Explorer's Add
  catalog shows it. 0128 also grants `accountadmin` `CREATE DATABASE` on the
  account. Tests: `the_creator_of_a_database_is_granted_its_use` in
  lakespace-gateway's `tests/it/policy_store.rs` on PG17 (CI's "Engine
  policy store" job). Reverse with
  `rollback/0128_database_creator_grant.sql` (`--revert 128`); grants
  already made stay.
- **CREATE SEMANTIC VIEW (0129).** A schema privilege, granted with `GRANT
  CREATE SEMANTIC VIEW ON SCHEMA d.s TO ROLE r` and held through the
  schema's ownership like `CREATE MODEL`. Semantic views are kept by the
  app: `SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML` asks the gateway's
  `AuthorizeCreateSemanticView` (grammar/ddl.md section 12) before it stores
  one. 0129 adds the privilege to `policy_store_privilege_valid`. Tests:
  `semantic_view_creation_needs_create_semantic_view_on_the_schema`
  (lakespace-policy) and `test_only_privileges_of_the_kind_are_stored`
  (PG17). Reverse with `rollback/0129_create_semantic_view_privilege.sql`
  (`--revert 129`) after revoking those grants.
- **Semantic views from Ossie YAML (0131).** Every Ossie import, including a
  worksheet's `CALL` in the query process, stores the view through one
  function, `create_semantic_view_from_import(database, schema, name, id,
  definition, fingerprint, validation)`. It creates the view, its first
  version and the app's check report, and publishes it when the check passes.
  It runs only for a bound USER on the web, agent or query login, after the
  app asked the gateway's `AuthorizeCreateSemanticView`, which decides the
  privilege (granted, through the role hierarchy or through the schema's
  ownership). The store does not repeat that check: schema grants are keyed
  by the engine object's ID, and the store cannot map a schema name to it.
  Inside the function the owner writes, so 0131 also lets the Intelligence
  write guard (0022) admit the owner on the semantic view tables for the
  marked view only. The query login gains `EXECUTE` on this function
  only and stays SELECT-only on every table. Owner row policies reach only
  the one view id the function marks for the call. Tests:
  `test_metadata_semantic_import.py` (PG17) and, through a real gateway,
  `test_docs_examples_stack.py`. Reverse with
  `rollback/0131_semantic_view_import_function.sql` (`--revert 131`).
- **SHOW GRANTS TO ROLE.** `SHOW GRANTS TO ROLE r` lists the privileges
  granted to `r` directly, from the same snapshot (fresh, or
  `LAKESPACE_STORAGE_UNAVAILABLE`): `privilege`, `granted_on` (`account`,
  `database`, the object's kind, or `all <kind>` / `future <kind>`),
  `database`, `schema`, `name`, `grant_option` and `grantee`. A grant on one
  object is listed under the live name of its object ID; a grant on an
  object that no longer exists is left out until the reconciler retires it.
  An administrator role, or a role that holds `r`, may list them; any other
  role is refused (`LAKESPACE_PERMISSION_DENIED`).

## Roles granted in SQL (0136)

A session runs `GRANT ROLE r TO ROLE p`, `GRANT ROLE r TO USER u`, `REVOKE
ROLE r FROM ROLE p` and `REVOKE ROLE r FROM USER u` against this store
(`GrantLookup::change_role`), as the signed-in user and its active role
(NSQL-GOV-004). Names fold as the session folds them (lower case unless
quoted).

- **The function.** `change_role_grant(grant, role, grantee_kind,
  grantee)` returns `granted`, `already_granted`, `revoked` or
  `not_granted`. For a role grantee it calls `grant_role_to_role` or
  `revoke_role_from_role` (0068); for a user it adds or removes the
  `lakespace_user_roles` row (0065). Only the engine's login
  (`lakespace_meta_engine`) may call it, and it has no grant on any table.
- **Who may.** As in the app's role administration (`LakeSpaceRoleAdmin`):
  a bound USER actor whose active role is an administrator role
  (`accountadmin`, `securityadmin`, `user_admin`, `security_admin`).
  Roles have no owners in this store, so neither an owner nor a holder
  grants a role. 0136 lets `policy_store_role_change()` admit that actor on
  the engine's login; the engine's login executes only `change_role_grant`
  of the role functions, so `create_role`, `set_role_comment` and
  `drop_role` stay the web's.
- **ACCOUNTADMIN.** The roles around `accountadmin` do not change in SQL:
  granting `accountadmin` to a role, granting a role to `accountadmin`, and
  either revoke are refused (`42501`, "protected role"), as the app's
  "ACCOUNTADMIN hierarchy is immutable" refuses them. `accountadmin` is
  never revoked from a user here. Granting `accountadmin` to a user, and
  any change to the roles of a user who holds it, needs an `accountadmin`
  actor (the user store's guard). The session refuses the first two kinds
  before the store is asked; the store refuses them again.
- **Refusals.** A cycle in the hierarchy is `23514` (the statement's
  `LAKESPACE_FEATURE_UNSUPPORTED`), an unknown role or user `42704`
  (`LAKESPACE_OBJECT_NOT_FOUND`), and revoking a user's default role
  `2BP01` (`LAKESPACE_DEPENDENT_OBJECTS`): change the default role first.
- **Lock, revision and audit.** Every change takes the role-change lock,
  bumps the store revision (also for a user's roles, so the gateway's next
  read installs it and an older periodic read never replaces it) and is
  audited in the same transaction: `GRANT_ROLE` or `REVOKE_ROLE` under the
  grantee role (`lakespace_role`) or the user (`lakespace_user`). 0136 lets
  the user store's guard and audit trigger admit the engine's login for
  role assignments, and adds `lakespace_user` to the engine's audit policy
  (0080).
- **The next statement.** After the change the gateway reads the store
  again: a role grantee holds the granted role's privileges on the next
  statement, and a user may activate the role at the next sign-in or `USE
  ROLE`. Gateways that did not run the statement take it at their next
  read (every 5 seconds).
- **Open web sessions (0137).** The app's own API fences the open sessions
  of every user who loses a role in its session store before the change
  commits (`auth/session_roles.py`, USER_STORE.md "Sessions and role
  changes"). The gateway cannot reach that store, so `change_role_grant`
  records the intent instead, in the revoke's own transaction:
  - A revoke that removed a row writes one event to
    `lakespace_session_role_fences`: for `REVOKE ROLE r FROM USER u` the
    user; for `REVOKE ROLE r FROM ROLE p` every user who holds `p` or a
    role that inherits `p` at any depth (read under the role-change lock),
    with the revoked role, the grantee and the store revision. A grant, a
    revoke that changed nothing (`not_granted`), a refused revoke and a
    revoke whose grantee nobody holds write nothing; the event rolls back
    with the revoke. Grants need no fence: a granted role is offered at the
    next sign-in or `USE ROLE`.
  - The app's outbox worker (`lakespace_meta_outbox`, a SERVICE actor)
    claims events with a lease and fencing token as it claims job wakeups,
    sets each user's role epoch in the session store to a token derived
    from the event, and records the receipt (`applied_at`,
    `applied_lease_token`; immutable). Each open session of those users
    then reports no active role and re-reads the store as the user at its
    next request, the path a session takes when an app-side publication
    did not reach it: a revoked active role is cleared and the user chooses
    another; other roles continue under a new security context version.
    Notebook and task data tokens stop at their next command. A change
    already being made through the app keeps its pending mark: it publishes
    after its own commit, which reads the store after this one.
  - Delivery is at least once. A failed fence (Redis unavailable, a
    timeout under the lease) is deferred with backoff of at most 30 seconds
    and retried without end; a lost lease records no receipt and does not
    defer the newer claim. Applying the same event again sets the same
    epoch, so it changes nothing. Forced RLS lets only the outbox login
    read and lease events (`job_worker('outbox')`); no login inserts or
    deletes them; the engine's login reaches the table only through
    `change_role_grant`.
  - The window: between the revoke's commit and the worker applying the
    event (its poll is 1 second) the web session still uses its cached
    roles in the app's own checks (metadata row security, Access Control
    pages, model access). The gateway refuses the revoked role at the next
    identity assertion once it has read the store (at once on the gateway
    that ran the revoke, within 5 seconds on the others). If the outbox
    worker is down the events wait in the table and apply when it returns;
    the window lasts that long. A per-request store read in the web was
    not added: it would put a PG read on every request.
  - Still open: an open gateway session (a MySQL client or a Flight SQL
    connection) keeps the role it signed in with until it closes or runs
    `USE ROLE`; applied events are not yet pruned.
  - `GRANT OWNERSHIP ... DROP CURRENT GRANTS` changes privileges, not
    roles, so it writes no event: the gateway and the app read privileges
    from the store per statement or request.
- Reverse 0137 with `rollback/0137_sql_role_revoke_session_fences.sql`
  (`--revert 137`): unapplied events are dropped and a SQL revoke no longer
  fences web sessions, as at 0136. Tests:
  `backend/tests/integration/test_metadata_session_role_fences.py` (PG17:
  the event per revoke kind, none for a grant or a no-op, rollback with the
  revoke, outbox-only RLS and grants, fenced concurrent claims, immutable
  receipt, deferral, the consumer fencing real sessions that then re-read
  the store, the reversal) and `backend/tests/unit/test_session_role_fences.py`
  (idempotent redelivery, a change in flight, retries with backoff, a lost
  lease, shutdown, the outbox loop).
- Reverse with `rollback/0136_policy_store_sql_role_grants.sql` (`--revert
  136`): the gateway refuses these statements again; grants already made
  stay.
- Tests: `role_grants_and_ownership_transfers_in_sql_change_the_store` in
  lakespace-gateway's `tests/it/policy_store.rs` (PG17, CI's "Engine policy
  store" job), `grant_and_revoke_of_roles_reach_the_policy_store` in
  lakespace-sql `tests/it/ddl.rs`, and
  `backend/tests/integration/test_metadata_policy_sql_role_grants.py` on
  PG17 (grants, refusals, a cycle, the `accountadmin` guards, `DROP CURRENT
  GRANTS` and its refusals, the reversal).

## Roles created in SQL (0139)

A session runs `CREATE ROLE [IF NOT EXISTS] r [COMMENT = '...']` and `DROP
ROLE [IF EXISTS] r` against this store (`GrantLookup::define_role`), as the
signed-in user and its active role, and `SHOW ROLES [LIKE ...]` from it
(`GrantLookup::roles`).

- **The function.** `change_role_definition(create, role, comment)` calls
  `create_role` (0068) and returns `created` or `exists`, or drops the role
  through `drop_role` (0068) and returns `dropped` or `missing`. Only the
  engine's login may call it; it still has no grant on any table, and
  `create_role`, `set_role_comment` and `drop_role` stay the web's. The
  engine needs this SECURITY DEFINER wrapper for the same reason as
  `change_role_grant`: the web's functions are not granted to its login.
- **Who may.** As for `change_role_grant`: a bound USER actor whose active
  role is an administrator role (`user_store_administrator`). Roles have no
  owners.
- **Names.** The session folds the name to lower case (quoted or not) and
  refuses a name that is not plain (a letter or `_`, then letters, digits,
  `_` or `$`, at most 128), more than one part, and `all`, `none` or
  `default`; the store checks the same (`22023`).
- **Refusals.** `accountadmin` and every built-in role are never dropped
  (`42501`; the session and the parser refuse `accountadmin` first). A role
  a user holds is `2BP01` ("role r cannot be dropped: it is still granted
  to a user"); a role that owns objects `23503`. Nothing changes.
- **Lock, revision and audit.** The role-change lock, one revision bump per
  change, `CREATE_ROLE`/`DROP_ROLE` (and `REVOKE_ROLE` per removed edge) in
  the same transaction. The gateway reads the store again after a change.
- **Open web sessions.** The store does not fence them for these
  statements; the app fences the users a worksheet's role statement reaches
  (the analysis carries `detail.role`: action, role, grantee kind and
  grantee). REVOKE ROLE keeps its 0137 fence.
- **SHOW ROLES.** The gateway reads `policy_store_roles()` and the user's
  direct roles on its policy reader, then shows every role to an
  administrator role and otherwise only the roles the user holds and its
  active role with everything they inherit, the rule of the app's role list
  (`policy_store_session_roles`, 0122). Columns: `name`, `comment`,
  `built_in`, `inherits`.

## Grants of a dropped database (0139)

`DROP DATABASE d` of an internal database calls `drop_database_grants(d)`
before anything is dropped. It removes every grant by name with
`database_name = d` (database scope, `ALL` and `FUTURE`), each audited, and
bumps the revision, so a database created later with that name starts
clean and its creator is granted its use again (0128).

- Who may: an administrator role, or an active role holding `CREATE
  SCHEMA`, `ALL` or `OWNERSHIP` on `d` (the creator's grant) through the
  hierarchy. A database without grants returns 0 for anyone, so a drop that
  stopped half way can be finished.
- It refuses (`2BP01`) while a row access or masking policy is defined in
  `d` or attached to one of its tables, under the data-policy lock: only an
  administrator may remove those.
- The engine side (`lakespace_engine.internal_databases`, engine migration
  0039) records the drop as `dropping` after this call and before any
  schema, table or Polaris catalog goes; a later `DROP DATABASE` finishes a
  `dropping` database. Iceberg data files stay in the lake folder, as for
  `DROP SCHEMA` and `DROP TABLE`.
- Reverse with `rollback/0139_policy_store_sql_roles_and_database_drop.sql`
  (`--revert 139`). Tests: `test_metadata_policy_sql_roles.py` (PG17),
  `roles_and_database_grants_are_defined_in_sql` in lakespace-gateway
  `tests/it/policy_store.rs` (PG17), `create_and_drop_role_reach_the_policy_store`,
  `show_roles_lists_the_policy_store_roles` (lakespace-sql `tests/it/ddl.rs`)
  and the `drop_database_*` tests in `tests/it/schemas.rs`.

## The engine's login (0080)

The gateway reads and changes the store as `lakespace_meta_engine`, its own
`lakespace_control` login, and no longer shares `lakespace_meta_maintenance` with the
app's maintenance process.

- **Provisioning.** `metadata_bootstrap.py` creates the login with the other
  logins on a fresh database. An existing deployment gains it on its next
  bootstrap (`ADDED_LOGINS`): the login is created under the deployment's
  marker, gets `CONNECT` and the private logging settings, and every other
  login and its password stay as they are. Any other difference in the role
  set is still refused. The bootstrap credentials need its password;
  `deploy/production/init-secrets.sh` adds it to an existing
  `metadata_role_passwords`.
- **What it holds.** It is not a member of `lakespace_meta_app`. Migration 0080
  gives it `USAGE` on the schema, `SELECT` on `schema_migrations` and
  `deployment_state`, `actor_context_valid()`, the store functions the
  gateway calls (ownership grant, retire and transfer; roles, privileges,
  users' roles and impersonation reads; privilege grant, revoke and retire;
  row access and masking policies, listed and changed),
  `SELECT` on the ownership table and the store revision, and the three row
  policies on them. The store's audit triggers write as the schema owner,
  and 0009's `audit_trigger_insert` admits only sessions of `lakespace_meta_app`
  members, so 0080 adds `audit_engine_trigger_insert`: the engine login's
  audit rows, with the same actor checks, for the store's object types
  (`engine_object`, `lakespace_role`, `lakespace_privilege`, `lakespace_impersonation`,
  `lakespace_data_policy`) only. 0080 revokes the rest from `lakespace_meta_maintenance`. The
  actors are unchanged: `lakespace-object-ownership`, `lakespace-policy` and the
  signed-in USER. Reverse with
  `rollback/0080_policy_store_engine_login.sql` (`--revert 80`), which gives
  them back to the maintenance login. Tests:
  `test_metadata_policy_engine_login.py` and the bootstrap's
  `test_an_existing_deployment_gains_the_added_logins_and_nothing_else`.
- **Production.** `lakespace-engine-bootstrap` writes `policy_store` (the
  `metadata_policy_store_dsn` secret and the app's `LAKESPACE_METADATA_EPOCH`)
  into the gateway's configuration, and refuses a DSN for another login or
  without `sslmode=verify-full`. The gateway mounts `metadata_tls_ca` and
  starts after `lakespace-metadata-migrate`. `check-compose.py` checks this
  wiring. The development stack sets no DSN and reads no store.

## The only source of grants (W5 R2)

With `policy_store` set, the store is the gateway's only source of roles'
privileges, users' roles and row access and masking policies:

- **Configuration.** `GatewayConfig::check` refuses a governance script, a
  configured role with grants or privileges, and a user (kind `user`) with
  roles. The configuration keeps identities: service principals with their
  purposes and the names of the roles they activate, which hold privileges
  only in the store. `lakespace-engine-bootstrap` refuses the same in the
  operator's policy file when `LAKESPACE_POLICY_STORE_DSN` is set, and writes
  the app's service roles (`syntax_analysis`, `ai_search`) as names only.
- **Reads.** A table the store grants `SELECT` on, with `USAGE` on its
  database and schema, is read as the table itself with the store's row
  access and masking policies (`WithOwners::granted_table_policy`). The
  owner the store records reads its table only with `USAGE` on the
  database and schema granted in the store (`GrantLookup::owner_may_read`,
  asked by the planner before it treats the table as owned); owning the
  schema does not grant `USAGE`, as owning it does not grant `CREATE`. No
  grant, or a grant in another database, reads nothing.
- **Listings.** `SHOW SCHEMAS`, `SHOW TABLES`, the `information_schema`
  views and Flight SQL `GetTables` walk every Iceberg table the catalog
  lists; the session's policy, answered by the store, keeps the tables the
  active role may read, as a read is governed: a table the store names the
  role owner of is listed with no `SELECT` grant, so the role that created
  it sees it (`policy::owned_reads`, used by the planner and by
  `plan/listing.rs`). The configuration's grants, which are empty here, do
  not prefilter them (`static_policy::build`). A catalog that refuses a
  listing lists nothing and the gateway logs the error's kind on stderr.
  Test: `test_gateway_listing_policy_store_stack.py`.
- **Without `policy_store`** (the development stack, the gateway's end-to-end
  fixtures and the offline Ranger equivalence and apply gate, which compare
  against Ranger on StarRocks), the static configuration or a governance
  script grants, and `PolicyProvider::owner_table_policy` and
  `granted_table_policy` keep the trait's default: refused.
- Tests: `ownership.rs` (`a_read_granted_in_the_store_applies_its_row_access_and_masking`,
  `an_owner_without_usage_in_the_store_reads_nothing`,
  `no_grant_or_a_grant_elsewhere_reads_nothing`,
  `without_store_only_a_store_granted_read_is_the_providers`), `config.rs`
  (`the_policy_store_is_the_only_source_of_grants`), lakespace-sql
  `an_owner_without_usage_in_the_policy_store_is_refused`, and the stack
  tests that seed the store (`tests/integration/policy_store_seed.py`).

Waits for the cutover window (W5 step 6), because each needs the
deployment's database names: `GRANT USAGE, CREATE SCHEMA ON DATABASE <engine
database> TO ROLE ai_search`, and `accountadmin`'s `USAGE` and `CREATE
SCHEMA` on each migrated database. The roles themselves exist before
the window: metadata 0118 makes `syntax_analysis` and `ai_search` built-in
roles, like `accountadmin`, so nobody drops or comments on them, and a role
of either name an administrator made first keeps its grants
(`test_metadata_policy_service_roles.py`). The seed writes no audit event,
as 0068's `accountadmin` does not; its reversal leaves them as ordinary
roles.

## Open until W5

- **The rest of D1.1:**
  - The engine reads roles, the hierarchy and privileges from this store for
    DDL and users' roles for role activation, `SELECT` for reads, and row
    access and masking policies (above); with `policy_store` it is the only
    source (above). Model grants are applied by the app's ML API, not by
    the gateway ([below](#model-grants-in-the-ml-api-0135)). Still open:
    the built-in service roles' migration (after #618) and the window grants
    above.
  - Granting the task worker's role `IMPERSONATE` on each task owner: no
    caller writes these grants yet; an administrator calls
    `grant_impersonation`. The task worker's Engine Port (W5 R7) adds it.
