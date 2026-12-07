# PostgreSQL identity provisioning

`python -m app.core.metadata_bootstrap` provisions identities before the schema
installer. It requires a dedicated PostgreSQL 17 `lakespace_control` database, verified
TLS and its password-authenticated superuser database owner. Use the direct PG
endpoint. The command does not create a database, install domain tables, publish
an epoch, rotate existing passwords or connect to StarRocks.

This command is implemented and tested on the existing disposable PG fixture.
The production Compose and its private credential configuration are still to be
delivered. Runtime callers require PG; the [delivery record](../../reports/production-refactor/importer-agent-cutover/README.md) tracks each deployment's cutover separately from provisioning.

## Private configuration

The separate settings class reads these environment values without `.env`:

| Variable | Value |
| --- | --- |
| `LAKESPACE_METADATA_BOOTSTRAP_DSN` | Direct administrative DSN with `dbname=lakespace_control`, explicit TCP hostname and `sslmode=verify-full` |
| `LAKESPACE_METADATA_BOOTSTRAP_DEPLOYMENT_ID` | Stable, nonzero deployment UUID; keep the same value across restarts |
| `LAKESPACE_METADATA_BOOTSTRAP_ROLE_PASSWORDS` | JSON object from every login name below to its distinct password |
| `LAKESPACE_METADATA_BOOTSTRAP_STATEMENT_TIMEOUT_MS` | Optional statement budget, 60,000 ms by default |
| `LAKESPACE_METADATA_BOOTSTRAP_LOCK_TIMEOUT_MS` | Optional deployment-lock budget, 5,000 ms by default |

Every password must have 24–256 characters, contain no NUL and be distinct from
the other login passwords and an explicitly supplied administrative password.
Generate random values; the length check does not establish entropy. Missing,
extra, repeated JSON keys and common placeholder values are refused. The JSON
map and DSN are secret fields, and neither belongs in CLI arguments or reports.
The deployment's actual Compose remains outside Git with restricted file access.

## Roles and grants

- `lakespace_meta_owner` and `lakespace_meta_app` cannot log in. Only the owner receives
  database CREATE. The app group receives deployment-table reads from schema
  revision `0001`, not blanket access to future domain tables.
- `lakespace_meta_migrator` can explicitly SET ROLE to the owner, without inheriting
  it automatically or granting that membership onward.
- `lakespace_meta_readonly` receives the explicit reads in schema migrations.
- `lakespace_meta_backup` alone has REPLICATION. It receives no SQL table reads from
  revision `0001`. Physical backup/PITR and replication HBA acceptance remain open.
- Workload logins are `lakespace_meta_web`, `lakespace_meta_query`, `lakespace_meta_proxy`,
  `lakespace_meta_agent`, `lakespace_meta_scheduler`, `lakespace_meta_task`,
  `lakespace_meta_ingestion`, `lakespace_meta_ml`, `lakespace_meta_notebook`,
  `lakespace_meta_automation`, `lakespace_meta_maintenance` and `lakespace_meta_outbox`.
  They inherit the app group's common reads but cannot SET ROLE to it or to the
  owner. Future domain migrations must grant each workload's reviewed access.
- `lakespace_meta_engine` is the LakeSpace engine gateway's policy-store login. It
  is not an app workload and is not a member of the app group; migration
  0080 grants it the policy store alone ([POLICY_STORE.md](../native-engine/POLICY_STORE.md)).
  A deployment bootstrapped before it gains it on its next bootstrap.

All logins receive CONNECT explicitly. PUBLIC database CONNECT/CREATE/TEMP and
public-schema privileges are revoked. No managed role has superuser, CREATEDB,
CREATEROLE or BYPASSRLS. There are 16 logins and two NOLOGIN roles; these are
infrastructure identities, not a replacement store for LakeSpace user authentication.

## Atomic setup and reapplication

One transaction takes the exclusive metadata deployment lock and creates the
roles, memberships, database grants and deployment markers together. A database
with unexplained roles, schemas, objects, grants or a deployment marker is not
adopted. A partial role set is refused rather than filled in around unknown state.
The one exception is a login added in a later release (`ADDED_LOGINS`, today
`lakespace_meta_engine`): a deployment with this marker and every other role gains
it on reapplication, and the result names it in `added_logins`.

A deployment from before the `lakespace_meta` rename has the same roles under
their earlier names. With its deployment marker on the database and on every
one of those roles, reapplication renames them to the current names first and
reports them in `renamed_roles`. It refuses if a current name already exists.
A rename keeps each role's grants, memberships, ownership and SCRAM verifier,
so the private configuration needs the current names as keys and the same
passwords. The production `init-secrets.sh` renames the keys in an existing
deployment's secret files. The [schema installer](PG_MIGRATIONS.md) then renames
the schema.

Passwords are converted to SCRAM verifiers through
[libpq's password API exposed by psycopg](https://www.psycopg.org/psycopg3/docs/api/pq.html#psycopg.pq.PGconn.encrypt_password).
Plaintext is not placed in DDL. The privileged setup transaction and every
provisioned login use the fixed [metadata logging policy](PG_LOGGING.md) so
statement diagnostics cannot disclose verifier or domain values. Database
background logging retains the operator's server defaults; LakeSpace reports
sanitized transaction categories and SQLSTATE separately from governed audit.

Reapplication verifies the deployment markers, exact role attributes,
memberships, database/public-schema grants, SCRAM verifiers, exact logging
defaults and absence of uncontrolled parameter grants or database-specific role
settings. It performs no password replacement or silent grant
repair. After commit, a real authenticated connection verifies every configured
login. A failed login reports `BootstrapVerificationFailed`; already committed
identities remain available for inspection. A lost provisioning commit reports
`MetadataOutcomeUnknown` without an automatic retry. Re-running the same private
configuration verifies the marker and roles or installs a rolled-back setup.

The success result is `IDENTITIES_VERIFIED`, with the login count and whether
roles were created. It always reports `metadata_epoch_published=false`. Run the
[schema installer](PG_MIGRATIONS.md) afterward. Neither command establishes a
completed import or authorizes reopening writes after a migration.

## Verification and remaining boundaries

The combined local PG17 suite for revision 0008 passes 285 cases without skips,
including 47 provisioning cases. Every workload login can read deployment state after the
installer and is denied DDL, temporary tables, authority updates and owner/app
role switching. Other cases cover stable reapplication, concurrent provisioning,
wrong credentials, foreign/partial state, privilege and role-setting drift,
ordinary CLI output, transactional rollback, connection termination and private
logging defaults for all 15 logins. Cleanup
verifies deployment markers and restores the fixture's original public grants
and database comment. Final inspection found no new roles or test schemas.

The [checkpoint evidence](../../reports/production-refactor/WP-03/ai-configuration-commands.json)
records the exact source and separate domain/PgBouncer checks. Provisioning alone
does not prove all domain grants/RLS, production Compose deployment, per-role
pool sizing, backup recovery or a completed metadata cutover.
