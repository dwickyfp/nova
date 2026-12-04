# Nova policy store: object ownership

Status: **prepared, not active.** Ranger and the patched StarRocks FE keep
governing the product until the W5 cutover (ADR-003 D1.8). Nothing in the
product path reads this store yet.

ADR-003 D1.1 puts roles, the role hierarchy and object privileges in Nova
PostgreSQL (`nova_control.nova_meta`). Migration **0066** adds the first part:
which role owns each engine object. Roles, the hierarchy and the other
privileges come in a later migration. Until then, `nova-policy` answers them
from a loaded governance script.

## Tables and functions (0066)

| Object | Purpose |
| --- | --- |
| `nova_object_ownership` | One owner per engine object, keyed by the engine object catalog's object ID (`nova_engine.engine_objects.object_id`). Columns: owner role, source (`create`, `reconcile`, `transfer`), row revision, who granted it and when |
| `nova_policy_revision` | One row. Every ownership change bumps it in the same transaction, so a cached decision is never older than the change |
| `grant_ownership_if_unowned(object, role, source)` | Grants an owner to an object without one and returns `granted`. If an earlier grant or a transfer won, it returns `already_owned` and changes nothing |
| `transfer_ownership(object, role, revision)` | `GRANT OWNERSHIP`: compare-and-swap on the row revision (`40001` when it changed). Only an administrator or the current owner may transfer |
| `retire_ownership(objects)` | Removes the owners of objects the catalog no longer has, and returns them |

Every grant, transfer and retirement writes an `audit_log` event in the same
transaction: `OWNERSHIP_GRANTED`, `OWNERSHIP_TRANSFERRED` (with the previous
owner) or `OWNERSHIP_RETIRED`. A reconciler repair is a grant with source
`reconcile`. Reverse with `rollback/0066_nova_policy_grants.sql`
(`--revert 66`, see [PG_MIGRATIONS.md](../production-refactor/PG_MIGRATIONS.md)).

## Why object IDs, and why no shared transaction

- **Object IDs, not names.** An object that takes a dropped object's name
  never inherits its owner. `UNDROP` and `RENAME` keep the owner.
- **No shared transaction.** The object catalog is in the engine's own
  database (`nova_engine`), and the policy store is in `nova_control`. They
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
  reconciler act as the SERVICE actor `nova-object-ownership` through the
  `nova_meta_maintenance` login.
  - That actor alone may call `grant_ownership_if_unowned` and
    `retire_ownership`.
  - That actor alone reads the two tables (forced row security).
  - Any other actor on that login, and every other login, is refused.
- **Transfers:** `transfer_ownership` is granted to no login yet.

## Engine side

- `nova_policy::ownership` holds the store interface, `grant_on_create`
  (a failed grant leaves the `CREATE` with the pending warning) and the
  `Reconciler`. One pass grants every catalog object with a recorded
  owner that the store lacks (source `reconcile`; live and dropped objects,
  so `UNDROP` keeps its owner) and retires the owners of objects the
  catalog no longer has (the `DROP ... CASCADE` purge). A failed pass is
  reported and retried at the next one.
- `nova_gateway::policy_store::PgOwnership` is the PostgreSQL client. Each
  call is one transaction under the metadata transaction protocol: the
  server's logging must keep statements private, the actor is the SERVICE
  `nova-object-ownership`, the shared deployment lock is held, and the
  deployment state must carry the configured epoch and schema version 66
  or later; writes wait while the store is in maintenance. It connects with
  verified TLS (`sslmode=verify-full`). A commit with an unknown outcome is
  not replayed: the next reconciler pass reads the store again.
  Its PostgreSQL 17 tests (`nova-gateway` `tests/it/policy_store.rs`) run
  through `engine/scripts/policy-store-pg17.py` on a disposable deployment.
- **Privilege checks.** With `policy_store`, the owner recorded here holds
  `OWNERSHIP` on the object, and with it `ALTER`, `DROP` and `OPERATE`, in
  addition to what the governance script or the static privileges grant
  (until W5 both apply). `CREATE` is only granted, never implied by owning
  the schema. Each DDL statement resolves the live object of the name in
  the object catalog to its object ID and reads that object's owner; no
  object ID or owner is cached across statements, so a transfer applies to
  the next statement and a dropped or replaced object's owner never passes
  to the object that now has its name. A database has no owner here. A
  store that cannot be answered fails the statement
  (`LAKESPACE_STORAGE_UNAVAILABLE`); it never grants. Owners are matched to the
  active role only: the role hierarchy arrives with the rest of D1.1.
- The gateway runs the reconciler when `policy_store` is configured
  (engine README), at start and on an interval. Each repair is an
  `ownership_repair` audit record and a
  `lakespace_gateway_ownership_repairs_total{action}` count (`granted`,
  `retired`, `failed`).
- With `policy_store`, `CREATE TABLE`, `CREATE SCHEMA` and the new table of
  `CREATE OR REPLACE TABLE` (a new object) call `grant_on_create` for the
  creating role after the object is recorded. When the grant fails, the
  statement succeeds with the `nova.warning` `ownership pending; reconciler
  will apply it`; the record keeps the owner, and the next reconciler pass
  grants it. `UNDROP` keeps the object ID, so it needs no grant. Without
  `policy_store` (the static configuration) nothing is granted. The
  `nova-gateway` test `tests/it/create_ownership.rs` covers this against
  the catalog stack with in-memory stores.

## Open until W5

- **A dedicated engine login (`nova_meta_engine`).**
  - Logins are provisioned by `metadata_bootstrap.py`. Today it creates them
    only on a fresh database, and it refuses an existing deployment whose
    role set differs.
  - Adding the login needs a bootstrap upgrade path (create the missing login
    under the same deployment marker) and a new password in every
    deployment's bootstrap credentials.
  - The login then takes the reconciler grants from `nova_meta_maintenance`,
    and `EXECUTE` on `transfer_ownership` for `GRANT OWNERSHIP`.
- **The rest of D1.1:** roles, the role hierarchy and object privileges.
