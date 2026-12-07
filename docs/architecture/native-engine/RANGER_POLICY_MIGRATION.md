# Ranger → LakeSpace policy migration

- Decision: [ADR-003](ADR-003-access-protocol-platform.md) D1.6.
- Target syntax: [governance grammar](grammar/governance.md) sections 1 to 4.
- Code: `backend/app/integrations/ranger/migration.py` (translation) and
  `backend/app/integrations/ranger/migrate.py` (command).
- Tests: `backend/tests/unit/test_ranger_policy_migration.py`, and the
  equivalence check in `backend/tests/policy_equivalence/`.

This is cutover tooling for roadmap wave W5. Ranger and the patched FE govern
the product until then. Nothing here is active product behavior. The tool
applies nothing: it writes a SQL plan and a report.

## What it does

It reads the roles and policies of LakeSpace's Ranger service and writes them in
the LakeSpace dialect:

| Ranger | LakeSpace |
|---|---|
| Role with users | `CREATE ROLE IF NOT EXISTS`, `GRANT ROLE … TO USER`. `ACCOUNTADMIN` is built in and is never created. A member role is reported, not granted (`member_role`, below). |
| Access policy on a table or view | `GRANT SELECT/INSERT/UPDATE/DELETE ON TABLE …`, `GRANT SELECT ON VIEW …` |
| Access policy with table `*` | `GRANT … ON ALL TABLES IN SCHEMA …` (covers future tables, as Ranger's wildcard does) |
| `create table` / `create view` on a database | `GRANT CREATE TABLE / CREATE VIEW ON SCHEMA …`; `create table` also grants `CREATE MODEL` on the same schema (below) |
| Row-filter policy on one table | `CREATE ROW ACCESS POLICY` with a `CASE` on `CURRENT_ROLE()` and `ELSE TRUE`, then `ALTER TABLE … ADD ROW ACCESS POLICY` |
| Data-mask policy on one column | `CREATE MASKING POLICY` with a `CASE` on `CURRENT_ROLE()` and `ELSE val`, then `ALTER TABLE … ALTER COLUMN … SET MASKING POLICY` |

Mask types map as in the grammar: `MASK_NONE` to the value, `MASK_NULL` to
`NULL`, `MASK` to `MASK_SHAPE`, `MASK_HASH` to `MASK_HASH`,
`MASK_DATE_SHOW_YEAR` to `MASK_YEAR`. A `CUSTOM` mask becomes its expression,
with `{col}` replaced by the argument.

`MASK_HASH` on a column whose LakeSpace type is not text (`VARCHAR`, `CHAR`,
`STRING`, `TEXT`) becomes `NULL` (decided 2026-12-01). StarRocks casts the
128-digit hash text back to the column's type, which overflows, so users
read `NULL` there today. `NULL` also keeps the column's type, which LakeSpace's
text hash would change. Each such branch is listed in the report's `info`
entries (`mask_hash_as_null`). Info entries need no decision and do not
change the exit status.

Each role with object grants in a database also gets `USAGE` on that database
and its schema, because Ranger table access implies seeing the database. The
plan's notes say so.

### `CREATE MODEL` follows `CREATE TABLE`

On the gateway engine, training an ML model (`CREATE ML_MODEL`, the train
API, the feature store) first asks the policy engine for `CREATE MODEL` on
the schema the model goes in, in the caller's own gateway session, before
any training data is read. The role needs that privilege or ownership of the
schema, and `USAGE` on the database and schema. The gateway audits each
answer (`authorize_create_model`, `ok` or `denied`) and a refusal is
`LAKESPACE_PERMISSION_DENIED`.

Ranger has no model privilege, and StarRocks lets any role that can read the
training data train a model. To keep table creators able to train after
cutover without keeping that gap, the plan grants `CREATE MODEL` exactly
where a role gets `CREATE TABLE` (decided 2026-12-05):

- `create table` on a database becomes
  `GRANT CREATE TABLE, CREATE MODEL ON SCHEMA <database>.<schema> TO ROLE <role>;`
  (with `create view` as well, `CREATE TABLE, CREATE MODEL, CREATE VIEW`).
- A role with only `select` (or other table access) gets no `CREATE MODEL`
  and can no longer train; it needs an explicit grant.
- `migration.py` holds the mapping in `IMPLIED_PRIVILEGES`.
  `test_model_creation_follows_create_table` checks the plan, and
  `migrated_create_table_carries_create_model_and_reading_does_not` in
  `engine/crates/lakespace-policy/tests/policy.rs` loads the same plan
  (`tests/fixtures/migrated_model_grants.sql`) into the policy store and
  checks that the table creator may create a model and the reader may not.

## Exact or reported

A policy is translated whole or reported whole, never approximated. The report
lists every reason found, with the policy name and id, the item and a
reason code:

| Area | Reason codes |
|---|---|
| Policy settings | `disabled`, `validity_schedule`, `policy_condition`, `deny_all_else`, `security_zone`, `unknown_policy_type` |
| Deny and exceptions | `deny_item`, `deny_exception`, `allow_exception` |
| Grantees and items | `user_grantee`, `group_grantee`, `no_role`, `item_condition`, `delegate_admin`, `not_allowed_access`, `no_access`, `no_items` |
| Roles | `group_member`, `role_admin`, `member_role` |
| Resources | `external_catalog`, `excludes`, `empty_resource`, `partial_wildcard`, `all_databases`, `column_level_access`, `not_one_object`, `no_nova_equivalent`, `unmapped_access` |
| Row filters and masks | `several_policies`, `column_type_unknown`, `no_column`, `unmapped_mask_type`, `other_column` |
| Expressions | `user_attribute`, `function_call`, `unsupported_expression`, `qualified_name`, `comment_in_expression`, `escaped_string`, `empty_expression`, `unreadable_expression` |

An expression is accepted only in the form the grammar allows. It may use
column names, string and number literals, comparisons, `AND`/`OR`/`NOT`,
`IN` lists, `IS NULL`, `BETWEEN` and `LIKE`. The policy function allowlist
does not exist yet, so every function call is reported.

LakeSpace's own role-scope row filters read Ranger user attributes
(`GET_USER_ATTR_Q`). They are reported as `user_attribute`, because the
ADR-002 policy form has no user attributes. Moving them needs an owner
decision: extend the policy form, or express scopes another way.

## Member roles are not translated

A Ranger role can list another role as a member: role `analyst` with member
role `senior`. The plan does not write `GRANT ROLE analyst TO ROLE senior`.
It reports one `member_role` entry per member role, naming both roles, for
an owner decision at the W5 cutover (decided 2026-12-01). The role itself and
its user members are still translated. Decided 2026-12-05 (W5 plan, R3): member
roles are not translated, and each `member_role` entry is recorded as decided.

The reason is that the grant would widen access. In LakeSpace, `senior` would
inherit the grants, row filters and masks of `analyst` (the policy engine
picks branches over the role and the roles it inherits). Today neither
Ranger nor StarRocks gives `senior` any of them:

- The patched FE runs Ranger in `active_role` mode and sends exactly the
  active role as the request's roles. Ranger 2.8, the version the FE bundles,
  uses a request's roles as given (`RangerAccessRequestUtil.getUserRoles`)
  and expands role membership only when the request has no roles. A policy
  item naming `analyst` does not match a request for `senior`.
- StarRocks lets a user activate only roles granted to that user directly
  (`AuthorizationMgr.getRoleIdsByUser`, the user's own role collection).
  A user of `senior` cannot `SET ROLE analyst`.

The equivalence check measured the difference before this rule existed.
Over 200 generated corpora (8,965 cases), every mismatch involved a member
role, and every case without one matched. With member roles granted, LakeSpace
allowed table access that Ranger denies in 250 cases and column access in
1,107 cases. LakeSpace also let users activate a role they hold only through
another role in 904 cases, which StarRocks refuses. Row filters and masks
differed in the same cases, with LakeSpace the stricter. LakeSpace's own role
inheritance (`GRANT ROLE … TO ROLE` written in LakeSpace) is unchanged.

## Semantics it relies on

- In a row-filter or mask policy, Ranger applies the first item that names
  the principal's role. A role named again later is unreachable, and the plan
  notes it. A principal that no item names is neither filtered nor masked,
  hence `ELSE TRUE` and `ELSE val`.
- LakeSpace sessions have exactly one active role. `CURRENT_ROLE()` is that role,
  the same role the patched FE evaluates in Ranger.
- Allow items in access policies add up, so each becomes its own grant.

These are checked against Ranger by the equivalence check (ADR-003 D1.7), not
by this tool.

## Inputs that need decisions

- **Namespace.** The default maps `default_catalog.<database>.<table>` to
  `<database>.public.<table>`. `--schema` changes the schema name. The table
  migration (ADR-003 D4) must use the same layout, with the database and
  schema created under the names the plan writes (below).
- **Column types.** Row access and masking policies need LakeSpace argument types.
  `--column-types` takes a JSON object from `database.table.column` to the
  LakeSpace type that the table migration assigns. Without it, those policies are
  reported as `column_type_unknown`.

## Running it

```bash
cd backend
uv run python -m app.integrations.ranger.migrate --out ../tmp/ranger-migration \
    --column-types column_types.json
```

It reads Ranger with the deployment's existing Ranger client settings and
writes:
- `nova_grants.sql`: the statements in apply order;
- `report.json`: the summary, notes, reported policies, `info` entries,
  and under `source` the Ranger service and when it was read.

## Snapshots

`--snapshot FILE` also writes what was read from Ranger to `FILE`: the roles
and policies exactly as Ranger returned them, the service name and the time
of the read, in a JSON file with `"format": "nova-ranger-snapshot"` and
`"version": 1`. `--from-snapshot FILE` makes the plan from such a file
instead of reading Ranger, so the plan can be made again offline, reviewed
against the same input, and the equivalence check (ADR-003 D1.7) can compare
LakeSpace with Ranger on the roles and policies the plan came from. Either way
`report.json` names the snapshot's SHA-256 under `source`.

```bash
uv run python -m app.integrations.ranger.migrate --out ../tmp/ranger-migration \
    --snapshot ../tmp/ranger-snapshot.json
uv run python -m app.integrations.ranger.migrate --out ../tmp/ranger-replan \
    --from-snapshot ../tmp/ranger-snapshot.json --column-types column_types.json
```

A snapshot holds role memberships, resources and policy expressions, not
Ranger's service configuration or any credential. It is still governance
data: the file is written readable by its owner only, and it stays outside
Git. A file of another format or version, or one whose roles or policies are
not lists of objects, is refused before anything is written.

The exit status is 0 for an empty report and 3 otherwise. A non-empty report
needs an owner decision before cutover. Exit status 4 means Ranger role names
fold to the same LakeSpace name; no plan is written (see "Loading the plan into the
policy engine"). Nothing is applied: the plan is
applied through the LakeSpace gateway when the policy engine exists (W3).

## Loading the plan into the policy engine

The `lakespace-policy` crate (`engine/crates/lakespace-policy`) loads the plan as it is
written. `Governance::load` reads the statements in order, and
`LakeSpacePolicy::compile` compiles each row access and masking policy through the
LakeSpace planner. The result is the planner's `PolicyProvider`. The crate's tests
load a plan in this tool's output form and run queries under each role.

Loading fails closed and refuses the whole script when:

- a statement is not a role, grant or policy statement;
- a name is not fully qualified;
- a role or policy is missing, or a role grant makes a cycle;
- a table already has a row access policy, or a column already has a mask;
- a policy does not compile on its table.

How the engine applies the plan:

- **Reads.** A role reads a table when it, or a role it inherits, has `USAGE`
  on the database and the schema and `SELECT` on the table or on all tables
  in the schema. `ACCOUNTADMIN` exists but has no privilege that is not
  granted to it.
- **Policy branches.** A query reads the branches that name the active role
  or any role it inherits, directly or over several levels: the same role
  set its grants come from, so a role never reads more through inheritance
  than the role it inherits from. When several branches apply, the most
  restrictive result wins:
  - row access: a row is kept only when every applying branch keeps it;
  - masks: the applying branch that reveals least, in this order: `NULL`; an
    expression that does not read the value; `MASK_SHAPE`; `MASK_YEAR`;
    `MASK_HASH` (a digest of a low-entropy value can be reversed by trying
    every value); any other expression of the value; the value itself. Two
    branches of the same rank: the earlier one.

  A role set that no branch names reads `ELSE`. `USE ROLE` changes the
  active role, and the next query reads the branches of the new role's set.
- **Masks.** A masked value replaces the column wherever the query reads it,
  in filters as well as in output.
- **DDL.** Every DDL check needs `USAGE` on the database and the schema.
  `CREATE TABLE` needs `CREATE TABLE` (or `ALL`) on the schema, or its
  ownership; creating an ML model needs `CREATE MODEL` the same way. `ALTER TABLE` and `DROP TABLE` need ownership of the table. The
  same inherited role set as reads applies. `GRANT OWNERSHIP` gives an object
  one owner, and a later grant transfers it. `DROP CURRENT GRANTS` and
  ownership of all tables in a schema are refused at load. The plan from
  Ranger grants no ownership, so migrated roles run no DDL until an owner is
  granted.

Database, schema, table, view and column names are written as the gateway
reads them (W5 rehearsal finding 6, 5 December 2026): a plain name (letters,
digits and `_`) is folded to lowercase, so StarRocks' `NOVA_DEMO` is the
database `nova_demo`, and any other name is quoted with its case kept. Plain
names that differ only in case, with the same parents (`Sales` and `SALES`,
or tables `Orders` and `orders` in one database), would name one LakeSpace
object: the tool refuses them before it writes a plan, with exit status 4
and an error that lists each set. Grants on `information_schema` are not
translated and not reported as gaps. The plan's notes list each policy that
named it, because the gateway serves `information_schema` by its own rules:
each role sees there only what it may read.

Role names are folded to lowercase (decided 2026-12-01; ADR-002 Q1 stores
unquoted names in lowercase, and there is no case-preserving form):

- The tool writes every role name in lowercase. Ranger's `ANALYST` becomes
  `analyst`, and so do the names in role grants, object grants and policy
  `CASE` branches. User names are written as Ranger has them.
- The app folds the active role the same way where it signs the identity
  assertion (`open_lakespace_session`), so a session asserts `analyst`. The policy
  engine still compares names exactly.
- Two Ranger roles that differ only in case would become one LakeSpace role. The
  tool refuses them before it writes a plan, with exit status 4 and an error
  that lists each set, for example `analyst: ANALYST, Analyst`. Rename them
  in Ranger and run the tool again. The check covers roles, member roles and
  the roles that policy items name.

## Equivalence check (ADR-003 D1.7)

`backend/tests/policy_equivalence/` checks that the policy engine decides as
Ranger does, on the same governance. It needs no StarRocks, no Ranger server
and no Docker, and it runs in the CI gateway job:

1. **Corpora.** One is written by hand, with one of each translated form:
   table grants, a grant on every table of a database, row filters (one with
   a role named twice), masks of every translated type (`MASK`,
   `MASK_HASH`, `MASK_NULL`, `MASK_NONE`, `MASK_DATE_SHOW_YEAR`, `CUSTOM`),
   a user with two roles and a member role. The others are generated from
   seeds: random tables and column types, roles, user membership, member
   roles, grants, row filters and masks (200 in CI, 25 by default).
2. **LakeSpace.** This tool plans each corpus snapshot. Its report must hold
   exactly one `member_role` entry per member role and nothing else. The
   `lakespace-policy` example `policy_decisions` loads the plan and answers.
3. **Ranger.** Ranger's own policy engine (`ranger-plugins-common` 2.8.0,
   the version and exclusions of the pinned FE) runs in a JVM
   (`engine/fixtures/ranger-oracle.sh`). It loads the snapshot's roles and
   policies with the pinned StarRocks service definition, which it checks
   against its SHA-256 and corrects as the Ranger bootstrap does. It asks
   what the patched FE asks in `active_role` mode: the user, no groups,
   exactly the active role, access `select`, on the table, each column, the
   row filter and each column's mask.
4. **Cases.** Every user under every role, held or not, about every table.
   Per case both sides answer: may the user activate the role (StarRocks:
   granted directly), table access, column access, the row filter, and each
   column's mask type and expression. Expressions are compared after
   normalizing case, quoting, qualifiers, casts of literals and columns, and
   parentheses.

The report (`policy-equivalence.json`, kept as a CI artifact) lists the
decision counts and each mismatch class with a case count and one example.
The check fails while any class exists. On 2026-12-01, with member roles
reported: 201 corpora, 8,965 cases, 3,078 activations, 1,850 table reads,
784 row filters and 1,518 masked columns, and no mismatch class.

Mask output is not compared here. The `lakespace-sql` planner tests check each
mask function against the service definition's transforms: `MASK_SHAPE`
maps letters and digits and casts back to the column's type (a number masks
to zero), and `MASK_YEAR` keeps a date a date. One output difference is
kept on purpose:

| Mask | Difference |
|---|---|
| `MASK_HASH` on text | LakeSpace's `MASK_HASH` is the canonical lower-case hex SHA-256 (64 characters). StarRocks' Ranger `MASK_HASH` is the upper-case hex of that hex text (128 characters). Both hide the value and keep equal values equal. On other types both read `NULL` (see the mask mapping above), and the check expects `NULL` there. |

Locally (a JDK 17 on the path; the first run downloads Maven and the Ranger
jars into `engine/.tools`):

```bash
cargo build -p lakespace-policy --example policy_decisions   # in engine/
LAKESPACE_RANGER_ORACLE=../engine/fixtures/ranger-oracle.sh \
    uv run pytest tests/policy_equivalence -m policy_equivalence   # in backend/
```

### Equivalence on a snapshot (W5 R4)

The same comparison runs on one reviewed snapshot before anything is applied,
with no StarRocks, no Ranger server and no metadata database. Its inputs are
the snapshot `migrate --snapshot` wrote and the table migration's column
inventory (the same file `apply` takes, described below). Build the
`policy_decisions` example and keep a JDK 17 on the path, as above. From the
repository's `backend` directory, run:

```sh
uv run python -m app.integrations.ranger.snapshot_equivalence \
  --snapshot snapshot.json --tables tables.json --report policy-equivalence.json
```

`--decisions` and `--oracle` name the two programs when they are not at
`engine/target/debug/examples/policy_decisions` and
`engine/fixtures/ranger-oracle.sh`; `--schema` is the LakeSpace schema of the
migrated tables, as for `migrate`.

- **Plan.** The snapshot is planned as `migrate --from-snapshot` plans it, with
  each column's LakeSpace type from the inventory.
- **Cases.** Every user in the snapshot under every role. A role the user holds
  directly is asked about every inventory table; a role the user does not hold
  is asked once, because activation must be refused and nothing else is
  compared without it. Large snapshots are split into corpora of 50,000 cases.
- **Report.** `policy-equivalence.json` (mode 0600; its examples quote filter
  and mask expressions) holds the snapshot's and the inventory's SHA-256, the
  migration's summary and reported entries, the decision counts, each mismatch
  class with a case count and one example, and `status`: `EQUIVALENT` or
  `MISMATCH`.
- **Exit status.** 0 with no mismatch class; 1 with mismatch classes; 2 for a
  refused snapshot, inventory or program, or a runner that fails or leaves a
  case unanswered (no report is written); 4 for role or object names that fold
  together, as for `migrate`.

R4 passes with exit status 0 on the production snapshot and its inventory.
An untranslated policy the migration reports shows up as decision mismatches
here, so each reported entry is decided before the run counts.

## Apply and verify committed grants

Run the migration on the isolated cutover copy after creating its schemas,
tables and views. Freeze catalog DDL, role assignments and other grant
writers for the run. Use the operator's metadata web configuration and a
TLS-verified libpq service with read access to the engine catalog columns
`object_id`, `kind`, `database_name`, `schema_name`, `object_name` and
`dropped_at`. The signed-in migration administrator supplies the actor name.

Use the reviewed Ranger snapshot and the table migration's column inventory.
The inventory is a JSON array with every live table and view in the copy,
including those with no grant. Each entry has the source `database`, `name`,
`kind` (`table` or `view`) and all its `columns`. Each column has its source
name and three type spellings. For example, an integer column has
`{"name":"quantity","starrocks":"INT","lakespace":"INT","arrow":"Int32"}`.
The source and target schemas must agree with the table migration. The
gate checks relation coverage against the live engine catalog.

Build the `policy_decisions` example as above. From the repository's
`backend` directory, run:

```sh
uv run python -m app.integrations.ranger.apply apply \
  --actor "$MIGRATION_ADMIN" --catalog-service "$CATALOG_SERVICE" \
  --snapshot snapshot.json --tables tables.json --report policy-equivalence.json \
  --decisions "$POLICY_DECISIONS_BIN"
```

The command holds untranslated entries except for the decided member-role
disposition. It creates missing roles and writes the privileges and the
plan's row access and masking policies, with their attachments, in one
actor-bound metadata transaction (POLICY_STORE.md, 0079). A policy or
attachment already stored exactly as planned is kept, so a second apply of
the same plan changes nothing; one stored differently refuses the whole
apply. Resolve each table, view and schema to its
live engine ID. Database and ALL grants retain their names. User-role
assignments come from the user import. If role creation must precede
that import, run the apply, import the users, then run `verify` with the
same arguments.

After commit, a new transaction reads the role graph, user memberships,
privileges and row access and masking policies together. The offline policy
engine evaluates those committed rows, policies included, loaded as the
gateway loads them; nothing is taken from the plan. The pinned Ranger oracle
evaluates the original snapshot for each user, role, relation and column.
The report includes every decision mismatch, the engine object ID, and the
deciding Ranger policy ID when one exists. Membership and implicit denial
can have no deciding policy. It also compares stored grants, including
write privileges and grant options, against the plan.

A zero exit status and a fresh `VERIFIED` report for the snapshot and
inventory digests pass this gate. A mismatch or missing prerequisite leaves
the gate closed. After interruption or a lost commit acknowledgement run
`verify` first. That command only reads the committed state. Serving
authority changes at the cutover documented in [POLICY_STORE.md](POLICY_STORE.md).
