# Access Control Agent Guide

Inherit the [root](../../../../AGENTS.md) and
[backend](../../../AGENTS.md) contracts. Read the
[policy store](../../../../docs/architecture/native-engine/POLICY_STORE.md) and
[user store](../../../../docs/architecture/native-engine/USER_STORE.md).
Paths below are repository-relative; local Python commands run from `backend/`.

## Security ownership

- The PG user store in `lakespace_meta` authenticates principals and owns role
  assignments and defaults. User-data authorization is principal + exactly one
  active role + the policy store: roles, the role hierarchy, privileges, and row
  access and masking policies, which the gateway enforces.
- `SecurityContext` owns validated caller state. Role activation validates the
  assignment in the user store, sets the requested role, and verifies it before
  updating session state. Preserve assigned, default, and active roles as
  distinct values; never choose a role by list order or activate all roles.
- Propagate principal, active role, session identity, and context version through
  SQL, Semantic Views, ML, Studio, delegation, and caches. Revalidate delegated
  state at established checkpoints. Cache data with the existing security
  partition and any policy scope required by its owner.
- A change that takes a role away from users (revoking it from a user,
  revoking or dropping a role in the hierarchy) runs inside
  `auth/session_roles.role_change` and names the affected users before it
  commits, so their open sessions advance their context version and drop a
  revoked active role ([user store](../../../../docs/architecture/native-engine/USER_STORE.md#sessions-and-role-changes)).
  A `REVOKE ROLE` run in SQL on the gateway cannot reach the session store:
  `change_role_grant` records the affected users in
  `lakespace_session_role_fences` in its transaction (metadata 0137) and the
  outbox worker applies the fence (`auth/session_role_fences.py`). A new
  store path that takes a role away from users writes that event too; grants
  need none.
  New passwords go through `LakeSpaceUserRepository`, which refuses the last
  three; never write `password_hash` around it.
- Access Control writes roles and members through the policy store functions.
  Permissions, row filters and masks are `GRANT`/`REVOKE` and row access or
  masking policy statements sent in the caller's own gateway session, so the
  gateway authorizes every change. Reads use `policy_store_roles()` for an
  administrator and `policy_store_session_roles()` for anyone else; an
  unreadable store fails closed.
- ML models are not engine objects, so the gateway grants nothing with a
  model grant. Every ML path that lists, reads, scores, changes or deletes
  a model asks `model_access` (ownership by the trainer, else `USAGE` from
  `policy_store_session_model_grants()`, metadata 0135); do not add a model
  check elsewhere or bypass it with a direct registry read. An unreadable
  store refuses (503) and refusals are audited
  ([policy store](../../../../docs/architecture/native-engine/POLICY_STORE.md#model-grants-in-the-ml-api-0135)).
- Never substitute root/system, agent-owner, or more privileged service
  credentials for the caller. Existing scheduled service work must use its
  explicitly authorized principal/role and revalidation contract. Control-plane,
  bootstrap, and health privileges do not authorize user-data reads.
- UI and SQL governance converge on the access-control service and the
  gateway. Policy/filter/mask logic belongs there; do not create a parallel
  policy engine. Unsupported managed governance forms fail closed.
- Preserve `ACCOUNTADMIN` guards in both generic SQL and managed operations.
  A session folds its active role to lower case, so compare role names only
  through `app/common/roles.py` (`is_account_admin`, `is_security_admin`,
  `is_user_admin`, `is_any_role`), never with `==` or `in` on names as
  written; `tests/unit/test_admin_roles_any_case.py` scans for direct
  comparisons.
  Audit role switches, policy administration, and denied execution with redacted
  fields. Never expose control-plane credentials or raw provider secret payloads.
- A committed policy change reaches a gateway when it next reads the store
  (every few seconds, bounded by its maximum age). Code that depends on a change
  being applied waits for that bound instead of assuming it is immediate.

Read this guide for `backend/app/core/` role/auth gates,
`backend/app/modules/auth/`, stage access, and user-data adapters even though
they are outside this directory. Read the
[SQL guide](../../sql_frontend/AGENTS.md) for managed SQL.

## Validation

Run applicable backend CI gates and seeded integration. Focused security checks:

```bash
uv run pytest tests/unit/test_access_control_policy_store.py tests/unit/test_query_active_role.py tests/unit/test_active_role_gate.py tests/unit/test_shared_agent_rbac.py
uv run pytest tests/eval/test_security_context_boundary.py
uv run python scripts/check_user_data_system_access.py
```

Exercise assigned-but-inactive roles, missing/multiple roles, revoked assignments,
session-version changes, unauthorized delegation, cache isolation, row filters,
masking, `ACCOUNTADMIN`, policy failures, and native compatibility as affected.

Real-engine acceptance runs in CI: the "Engine policy store (PostgreSQL 17)"
job and the "Engine stack gates" job, which runs
`tests/integration/test_access_control_policy_store_stack.py` against the
gateway. Do not claim policy acceptance from unit mocks. If required
infrastructure is missing, report the unmet gate before commit/push.
