# Module 29: Access Control without Ranger

> **Apache Ranger is gone.** It was removed together with StarRocks at the W5
> cutover (owner decision, 7 December 2026). LakeSpace now keeps roles, the role
> hierarchy, privileges, and row access and masking policies in its own
> [policy store](architecture/native-engine/POLICY_STORE.md) in PostgreSQL
> (`lakespace_control.lakespace_meta`), and the LakeSpace gateway enforces them
> on every statement. This page keeps its old file name because other pages
> link to it.

---

## Concept/Overview

Every user-data operation still carries a `SecurityContext`: a principal,
exactly one active role and a security context version. What changed is who
checks it.

```text
client -> LakeSpace session -> SecurityContext(principal, active_role, version)
       -> identity assertion -> LakeSpace gateway session (one fixed role)
       -> gateway policy engine reads the policy store
       -> privilege check + row access policy + masking policy -> result
```

| Concern | Before W5 (removed) | Now |
|---|---|---|
| Users and passwords | StarRocks users | PG user store (`lakespace_users`, `lakespace_user_roles`), see [user store](architecture/native-engine/USER_STORE.md) |
| Roles, hierarchy, privileges | Ranger policies plus StarRocks marker roles | Policy store tables `lakespace_roles`, `lakespace_role_grants`, `lakespace_object_privileges`, `lakespace_scope_privileges`, `lakespace_object_ownership` |
| Row filters and masks | Ranger row-filter and data-mask items | Row access and masking policies (`lakespace_data_policies`, `lakespace_policy_attachments`) |
| Decision point | Ranger plugin in a patched StarRocks FE | The LakeSpace gateway (`engine/crates/lakespace-gateway`, `lakespace-policy`) |
| How the engine learns the active role | `SET ROLE` on a StarRocks connection | The role named in the signed [identity assertion](architecture/native-engine/IDENTITY_ASSERTION.md) |

LakeSpace is still the management plane: the Users, Roles and Data Access pages
and the SQL statements below write to the policy store, and the gateway reads
it. The app never decides access itself and has no second policy engine
(ADR-003 D1, [ADR-003](architecture/native-engine/ADR-003-access-protocol-platform.md)).

The invariant is unchanged except for where enforcement happens:

```text
Every operation that can observe, derive, transform, export, cache, persist,
embed, or train on user data must use a valid SecurityContext. No user-data
operation may use root. Enforcement happens in the LakeSpace gateway, not in a
UI, prompt, or injected WHERE clause.
```

## Operations

Start the local stack as described in [HOW_TO_RUN.md](../HOW_TO_RUN.md)
(`docker/docker-compose-engine.yml`, profiles `lakespace-engine` and `app`).
There is no Ranger Admin, Ranger database, Solr or policy bridge to run, and no
port 6080. The Ranger acceptance script (`scripts/verify_ranger_e2e.py`) was
removed with Ranger; the policy acceptance tests now run in CI ("Engine policy
store (PostgreSQL 17)" and "Engine stack gates", including
`tests/integration/test_access_control_policy_store_stack.py`).

The gateway reads the policy store when its configuration names one
(`LAKESPACE_POLICY_STORE_DSN`, set in the production template). Without it, as
in the default local stack and the gateway's test fixtures, the gateway takes
users and roles from the operator policy file instead
(`LAKESPACE_ENGINE_POLICY_FILE`; see
[docker/lakespace-engine/README.md](../docker/lakespace-engine/README.md#users-and-roles)).

The first administrator is created once on a fresh install:

```bash
cd backend
python -m app.modules.auth.first_admin --user NAME --password-out FILE
```

The public SQL endpoint is the LakeSpace MySQL proxy (TLS only):

```bash
mysql -h 127.0.0.1 -P 4406 -u alice -p --ssl-mode=REQUIRED
```

The session starts in the user's default role. Drivers that support custom
MySQL connection attributes can ask for another assigned role during the
handshake:

```text
lakespace_role=finance
```

For MySQL Connector/J, add a driver property named `connectionAttributes` with
the value `lakespace_role:finance`. In DBeaver, add the same property under
Driver Properties. A role the user does not hold rejects the connection; there
is no fallback to the default.

A proxy connection's role is fixed for its life, because its gateway session
is opened for one role. `SET ROLE` or `USE ROLE` naming another role is refused
with a request to reconnect with that role. `SET ROLE ALL`, `SET ROLE NONE` and
comma-separated roles are always rejected. In the web app, the role picker
switches roles (`POST /api/v1/auth/switch-role`); the gateway confirms the new
role before the session uses it, and the switch advances the security context
version.

Roles, the role hierarchy and role members are managed on the Users and Roles
pages (or `/api/v1/users/roles/...` and `/api/v1/access-control/roles/...`),
which call the policy store functions. Privileges, ownership and data policies
are SQL statements that the gateway applies to the store, following the
[governance grammar](architecture/native-engine/grammar/governance.md):

```sql
GRANT SELECT ON TABLE analytics.sales TO ROLE marketing;
REVOKE SELECT ON TABLE analytics.sales FROM ROLE marketing;
SHOW GRANTS TO ROLE marketing;
SHOW EFFECTIVE ACCESS TO ROLE marketing ON TABLE analytics.sales;
```

Row access and masking policies are `CASE` expressions on `CURRENT_ROLE()`,
created once and attached to a table or column:

```sql
CREATE ROW ACCESS POLICY analytics.by_region
  ON (region VARCHAR) AS CASE WHEN CURRENT_ROLE() = finance THEN TRUE ELSE region = 'ID' END;
ALTER TABLE analytics.sales ADD ROW ACCESS POLICY analytics.by_region ON (region);
```

Per-person data scopes (the old role-specific user attributes evaluated with
`GET_USER_ATTR_Q`) no longer exist. The API refuses them with "Per-person row
scopes are not available. Add a row condition for the role."

## LakeSpace UI

The sidebar groups Users, Roles, Data Access and Audit under Governance. The
Data Access page (`/access-control`) has the tabs Rules, Check access, History
and Roles:

- **Rules** create permissions (`GRANT`/`REVOKE` in the caller's own gateway
  session), row conditions (whole-number column `IN (...)` per role) and named
  column masks (`MASK`, `MASK_HASH`, `MASK_NULL`, `MASK_DATE_SHOW_YEAR`). Row
  conditions and masks are compiled into one generated row access policy per
  table and one masking policy per column.
- **Check access** answers from the gateway's `SHOW EFFECTIVE ACCESS`.
- The page badge shows the policy store's health
  (`GET /api/v1/access-control/health`): the store revision, changes still
  `PENDING`, and changes the engine refused (`ERROR`).

Some labels and toasts on that page still say "Ranger" (for example "Mask sent
to Ranger"); they are leftover wording and refer to the policy store.

## Implementation Notes

- **App side.** `backend/app/modules/access_control/service.py` writes roles and
  members through the policy store functions
  (`app.modules.access_control.policy_store.LakeSpacePolicyRepository`,
  `app.modules.users.lakespace_roles.LakeSpaceRoleAdmin`). Privileges, row
  conditions and masks become engine statements run in the caller's own
  gateway session, so the gateway and the store check the caller again.
- **Intent first.** A row condition or mask is recorded as `PENDING` in
  `lakespace_meta.config_security_policies` before the statements run, then
  `ACTIVE` or `ERROR`. An outcome the engine did not confirm stays `PENDING`
  and must be verified before the rule is edited again; it is never replayed.
- **Propagation.** A committed change reaches a gateway when it next reads the
  store. The gateway keeps a snapshot it rereads every 5 seconds and uses for
  at most 30 seconds after the last successful read; a store it cannot read
  fails the statement closed (`LAKESPACE_STORAGE_UNAVAILABLE`).
- **ACCOUNTADMIN.** It cannot be dropped, commented or have roles revoked from
  it, in the store and in the app's guards. Only an `ACCOUNTADMIN` actor grants
  or revokes `accountadmin`.
- **Caller identity everywhere.** Agent, semantic, ML, artifacts and scheduled
  tasks keep the authenticated principal and active role. A role switch
  advances `security_context_version`, which partitions data-derived caches.
  Scheduled work runs as its owner through the task worker's impersonation
  assertion, which needs an `IMPERSONATE` grant in the store.
- **Audit.** Store changes write `audit_log` events in the same transaction
  (`CREATE_ROLE`, `GRANT_PRIVILEGE`, `CREATE_POLICY`, ...). Access Control
  administration is also audited as `security_admin` events.

### What remains of Ranger in the code

Nothing in LakeSpace talks to Ranger. A few names survive as legacy fields:

- The audit record keeps a `ranger_policy_ids` column (`app/common/audit.py`,
  `app/common/metadata_audit.py`); new events leave it empty, and the audit
  page still shows it for older events. The rule-change filter also matches
  the older object types `RANGER_POLICY`, `RANGER_ROW_FILTER` and
  `RANGER_MASK_POLICY`, so earlier events stay visible.
- `lakespace_meta.config_security_policies` and
  `config_security_role_projections` still have `ranger_id`, `ranger_guid` and
  `ranger_exists` columns (`access_control/metadata_repository.py`); they are
  written as before but nothing reads them as Ranger state.
- The Ranger settings (Admin URL, service name, credentials and
  `RANGER_MANAGED_POLICY_PREFIX`) are no longer in `app/core/config.py`.

### Migration

There is no migration from Ranger. LakeSpace starts fresh at W5: the
`migrate-to-ranger` and `verify-ranger` commands and the StarRocks user import
were removed. Recreate roles, grants and policies in the policy store through
the UI or SQL above.

### Troubleshooting

| Symptom | Meaning | Action |
|---|---|---|
| Requested role is not assigned | The role in `lakespace_role` or the role picker is not the user's | Grant the role, then reconnect or switch |
| Role change refused on the MySQL proxy | A proxy connection's role is fixed | Reconnect with `lakespace_role` set |
| `LAKESPACE_STORAGE_UNAVAILABLE` | The gateway could not read the policy store within its bound | Restore PostgreSQL access for the engine's login; statements fail closed meanwhile |
| Rule shows `PENDING` | The engine did not confirm a change | Verify the rule on the Data Access page before editing it |
| Rule shows `ERROR` | The gateway refused the generated statement | Read the stored message, fix the rule and save again |
| Change not visible yet | The gateway has not reread the store | Wait a few seconds (at most about 30) and retry |

## Limitations

- Policy changes reach the gateway within its snapshot bound, not instantly.
- A role revoked after sign-in stays on open sessions until the session's
  security context version changes.
- Per-person data scopes are not available; use row conditions per role.
