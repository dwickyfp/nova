# PostgreSQL schema installation

The one-shot command `python -m app.core.metadata_migrations --app-version SHA`
installs the revisions shipped in `backend/metadata_migrations/`. `SHA` is the
40-character source commit. The command reads its TLS DSN from
`LAKESPACE_METADATA_MIGRATOR_DSN`; never put that DSN in command arguments or reports.
The separate settings class does not load `.env`. Production deployment will
supply the value only to the migration process through its private Compose file.

This is a tested schema installer, not a completed LakeSpace metadata migration.
Revision `0001` creates only `schema_migrations` and `deployment_state`. All
application domains still use StarRocks. No current API lifecycle invokes this
installer, and it cannot publish a metadata epoch or import legacy rows.

## Ownership and admission

The database must be PostgreSQL 17 `lakespace_control`, with an explicit TCP hostname
and `sslmode=verify-full`. Unix sockets are refused because their TLS setting
would not authenticate a server. Bootstrap must provision the named roles from
the [approved source specification](source/NOVA_PRODUCTION_ARCHITECTURE_REFACTOR_SPEC.md): <!-- rebrand-r8: keep (file name of the verbatim source spec) -->

- `lakespace_meta_owner`: NOLOGIN schema/table owner, without superuser, bypass-RLS,
  database-creation, role-creation or replication attributes.
- `lakespace_meta_migrator`: restricted login able to SET ROLE to the owner. The
  owner requires CREATE on this database; application logins do not.
- `lakespace_meta_app` and `lakespace_meta_readonly`: restricted access roles. Revision
  `0001` grants only schema USAGE and SELECT on the two deployment tables.
- `lakespace_meta_backup`: separate backup role. Revision `0001` gives it no SQL
  table access; this installer does not implement the backup/PITR service.

Role provisioning and per-workload login credentials belong to the separate
[bootstrap command](PG_BOOTSTRAP.md), not the application pool. That command
creates and verifies restricted roles before schema installation; its tests use
only the explicitly disposable fixture. Production Compose wiring, complete
domain grants and RLS policies remain to be delivered.

Application startup rejects schema/table/database ownership, schema or database
CREATE access, elevated attributes, membership in elevated roles, and broad
data/server-file privileges. It also checks the packaged migration checksums,
schema version and expected epoch. Missing or incorrect state prevents readiness.
An installed schema with a NULL epoch cannot serve application transactions.

## Atomic installation and recovery

Revision files have contiguous numbers starting at `0001`, stable names and
SHA-256 checksums over their exact UTF-8 bytes. Editing or renaming an applied
revision, omitting an applied revision, or finding an unexplained existing schema
refuses installation. The installer does not adopt existing tables as a baseline.

One transaction acquires the deployment advisory lock, validates the entire
applied prefix, runs pending DDL, records its ledger and updates schema version.
Every revision executes inside a PostgreSQL DO block nested in that transaction.
Explicit or dynamic COMMIT inside a revision fails and rolls everything back.
The reserved dollar delimiter is rejected in revision content. Migrations that
require work outside a transaction need a separately reviewed protocol; they
cannot be slipped into these revision files.

The schema is `lakespace_meta` and its roles are `lakespace_meta_*`. Revisions
written before that rename name the schema and roles with the earlier prefix.
They keep their bytes and checksums, and the installer applies them with that
prefix read as `lakespace_meta`, as a whole name or role prefix only. New
revisions use `lakespace_meta`.

A deployment installed by an earlier release still has the earlier schema and
role names. Its upgrade runs the [identity bootstrap](PG_BOOTSTRAP.md) first,
which renames the roles. The installer then renames the schema in the same
transaction as any pending revisions, and only in maintenance. PostgreSQL
keeps function bodies, row policies and views as text, so the installer
rewrites the ones that name the old schema or a role. If the earlier name is
still in a function, policy, view, constraint, default, trigger or comment
afterwards, it refuses and rolls everything back. The upgraded catalog matches
a fresh install, except that PostgreSQL prints a rewritten row policy in its
normalized form, which means the same. The ledger, epoch, data and passwords stay as they were.
The earlier release cannot run against the renamed roles, so rolling back the
release after this upgrade needs a restore from backup.

The owner revokes PUBLIC schema/default-object privileges. Future domain tables
receive no blanket application or observability grant. New grants must name
their intended consumers and accompany their authorization/RLS tests.

Every application transaction, including reads, holds a shared deployment lock.
The exclusive migrator therefore cannot change schema beneath an admitted
reader. Pending revisions on an existing deployment require maintenance. A
successful upgrade preserves its existing epoch and maintenance state. Re-running
an unchanged installation does not rewrite ledger timestamps or app versions.

Connection loss returns `MetadataOutcomeUnknown`; the command does not retry.
An operator can inspect the ledger using a fresh connection and rerun the same
immutable schema package. The ledger and DDL commit together, so that rerun either
verifies the committed prefix or applies a rolled-back revision. This recovery
applies only to PostgreSQL DDL. It does not authorize replaying external effects.

Schema installation leaves a fresh deployment in maintenance with a NULL epoch.
The later cutover procedure must validate the complete import, freeze all legacy
writers and publish its epoch. It must not infer authority from an installed
schema or a successful process exit.

## Reverting the latest revision

`python -m app.core.metadata_migrations --revert VERSION` undoes the latest
applied revision with its reviewed reversal script,
`backend/metadata_migrations/rollback/<revision name>`. Only revisions that ship
such a script can be reverted (the first is `0065_nova_users.sql`). The command <!-- rebrand-r8: keep (applied migration keeps its name) -->
refuses unless the deployment is in maintenance, `VERSION` is the latest
applied revision and its applied bytes match this release's file. It runs the
reversal inside a DO block in one transaction with removal of the ledger row and
`schema_version = VERSION - 1`, under the same deployment lock and owner checks
as installation. It never publishes or clears an epoch. Data held by the
dropped objects is gone. Audit rows they wrote stay in `lakespace_meta.audit_log`.
After a revert, deploy the release without that revision, or rerun the
installer to apply it again. A reversal file never counts as a revision of its
own.

## Verified boundaries

The current local PG17 suite passed 31 tests without skips on the existing TLS
fixture. It covers fresh installation, unchanged reapplication, checksum drift,
concurrent migrators, fresh/upgrade rollback, attempted COMMIT escape, connection
termination during DDL, bounded lock waiting, retained epochs, private grants,
startup refusal, revision CAS, actor isolation and typed-value round trips.
The subprocess test uses the ordinary one-shot CLI and verifies that its output
contains no connection password. Fixture cleanup refuses pre-existing resources
or changed ownership markers; no StarRocks or application data is reset.

These tests do not prove complete domain translation, production role bootstrap,
PgBouncer transaction pooling, PITR, backup restore, migration rehearsals, or
cutover. Those gates remain open in [TRACEABILITY.md](TRACEABILITY.md).

The transaction and role-membership implementation follows the
[psycopg transaction contract](https://www.psycopg.org/psycopg3/docs/basic/transactions.html)
and [PostgreSQL 17 role grants](https://www.postgresql.org/docs/17/sql-grant.html),
with the behaviors above exercised against the pinned PG17 fixture.
