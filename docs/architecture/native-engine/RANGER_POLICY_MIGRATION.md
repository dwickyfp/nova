# Ranger → Nova policy migration

- Decision: [ADR-003](ADR-003-access-protocol-platform.md) D1.6.
- Target syntax: [governance grammar](grammar/governance.md) sections 1 to 4.
- Code: `backend/app/integrations/ranger/migration.py` (translation) and
  `backend/app/integrations/ranger/migrate.py` (command).
- Tests: `backend/tests/unit/test_ranger_policy_migration.py`.

This is cutover tooling for roadmap wave W5. Ranger and the patched FE govern
the product until then. Nothing here is active product behavior. The tool
applies nothing: it writes a SQL plan and a report.

## What it does

It reads the roles and policies of Nova's Ranger service and writes them in
the Nova dialect:

| Ranger | Nova |
|---|---|
| Role with users and member roles | `CREATE ROLE IF NOT EXISTS`, `GRANT ROLE … TO USER`, `GRANT ROLE … TO ROLE`. `ACCOUNTADMIN` is built in and is never created. |
| Access policy on a table or view | `GRANT SELECT/INSERT/UPDATE/DELETE ON TABLE …`, `GRANT SELECT ON VIEW …` |
| Access policy with table `*` | `GRANT … ON ALL TABLES IN SCHEMA …` (covers future tables, as Ranger's wildcard does) |
| `create table` / `create view` on a database | `GRANT CREATE TABLE / CREATE VIEW ON SCHEMA …` |
| Row-filter policy on one table | `CREATE ROW ACCESS POLICY` with a `CASE` on `CURRENT_ROLE()` and `ELSE TRUE`, then `ALTER TABLE … ADD ROW ACCESS POLICY` |
| Data-mask policy on one column | `CREATE MASKING POLICY` with a `CASE` on `CURRENT_ROLE()` and `ELSE val`, then `ALTER TABLE … ALTER COLUMN … SET MASKING POLICY` |

Mask types map as in the grammar: `MASK_NONE` to the value, `MASK_NULL` to
`NULL`, `MASK` to `MASK_SHAPE`, `MASK_HASH` to `MASK_HASH`,
`MASK_DATE_SHOW_YEAR` to `MASK_YEAR`. A `CUSTOM` mask becomes its expression,
with `{col}` replaced by the argument.

Each role with object grants in a database also gets `USAGE` on that database
and its schema, because Ranger table access implies seeing the database. The
plan's notes say so.

## Exact or reported

A policy is translated whole or reported whole, never approximated. The report
lists every reason found, with the policy name and id, the item and a
reason code:

| Area | Reason codes |
|---|---|
| Policy settings | `disabled`, `validity_schedule`, `policy_condition`, `deny_all_else`, `security_zone`, `unknown_policy_type` |
| Deny and exceptions | `deny_item`, `deny_exception`, `allow_exception` |
| Grantees and items | `user_grantee`, `group_grantee`, `no_role`, `item_condition`, `delegate_admin`, `not_allowed_access`, `no_access`, `no_items` |
| Roles | `group_member`, `role_admin` |
| Resources | `external_catalog`, `excludes`, `empty_resource`, `partial_wildcard`, `all_databases`, `column_level_access`, `not_one_object`, `no_nova_equivalent`, `unmapped_access` |
| Row filters and masks | `several_policies`, `column_type_unknown`, `no_column`, `unmapped_mask_type`, `other_column` |
| Expressions | `user_attribute`, `function_call`, `unsupported_expression`, `qualified_name`, `comment_in_expression`, `escaped_string`, `empty_expression`, `unreadable_expression` |

An expression is accepted only in the form the grammar allows. It may use
column names, string and number literals, comparisons, `AND`/`OR`/`NOT`,
`IN` lists, `IS NULL`, `BETWEEN` and `LIKE`. The policy function allowlist
does not exist yet, so every function call is reported.

Nova's own role-scope row filters read Ranger user attributes
(`GET_USER_ATTR_Q`). They are reported as `user_attribute`, because the
ADR-002 policy form has no user attributes. Moving them needs an owner
decision: extend the policy form, or express scopes another way.

## Semantics it relies on

- In a row-filter or mask policy, Ranger applies the first item that names
  the principal's role. A role named again later is unreachable, and the plan
  notes it. A principal that no item names is neither filtered nor masked,
  hence `ELSE TRUE` and `ELSE val`.
- Nova sessions have exactly one active role. `CURRENT_ROLE()` is that role,
  the same role the patched FE evaluates in Ranger.
- Allow items in access policies add up, so each becomes its own grant.

These are checked against Ranger by the equivalence run (ADR-003 D1.7), not
by this tool.

## Inputs that need decisions

- **Namespace.** The default maps `default_catalog.<database>.<table>` to
  `<database>.PUBLIC.<table>`. `--schema` changes the schema name. The table
  migration (ADR-003 D4) must use the same layout.
- **Column types.** Row access and masking policies need Nova argument types.
  `--column-types` takes a JSON object from `database.table.column` to the
  Nova type that the table migration assigns. Without it, those policies are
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
- `report.json`: the summary, notes and reported policies, and under
  `source` the Ranger service and when it was read.

## Snapshots

`--snapshot FILE` also writes what was read from Ranger to `FILE`: the roles
and policies exactly as Ranger returned them, the service name and the time
of the read, in a JSON file with `"format": "nova-ranger-snapshot"` and
`"version": 1`. `--from-snapshot FILE` makes the plan from such a file
instead of reading Ranger, so the plan can be made again offline, reviewed
against the same input, and the equivalence run (ADR-003 D1.7) can compare
Nova with Ranger on the roles and policies the plan came from. Either way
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
fold to the same Nova name; no plan is written (see "Loading the plan into the
policy engine"). Nothing is applied: the plan is
applied through the Nova gateway when the policy engine exists (W3).

## Loading the plan into the policy engine

The `nova-policy` crate (`engine/crates/nova-policy`) loads the plan as it is
written. `Governance::load` reads the statements in order, and
`NovaPolicy::compile` compiles each row access and masking policy through the
Nova planner. The result is the planner's `PolicyProvider`. The crate's tests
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

Role names are folded to lowercase (decided 2026-12-01; ADR-002 Q1 stores
unquoted names in lowercase, and there is no case-preserving form):

- The tool writes every role name in lowercase. Ranger's `ANALYST` becomes
  `analyst`, and so do the names in role grants, object grants and policy
  `CASE` branches. User names are written as Ranger has them.
- The app folds the active role the same way where it signs the identity
  assertion (`open_nova_session`), so a session asserts `analyst`. The policy
  engine still compares names exactly.
- Two Ranger roles that differ only in case would become one Nova role. The
  tool refuses them before it writes a plan, with exit status 4 and an error
  that lists each set, for example `analyst: ANALYST, Analyst`. Rename them
  in Ranger and run the tool again. The check covers roles, member roles and
  the roles that policy items name.

## Equivalence run (ADR-003 D1.7)

`backend/tests/integration/test_policy_equivalence.py` compares the policy
engine with Ranger on a corpus it builds for one run, in the CI L3 job (the
real engine with the patched FE and Ranger):

1. Roles, users and three tables in StarRocks, and in Ranger: table grants,
   a grant on every table of the database, two row filters (one with a role
   named twice) and masks of every translated type (`MASK`, `MASK_HASH`,
   `MASK_NULL`, `MASK_NONE`, `MASK_DATE_SHOW_YEAR`, `CUSTOM`). One role
   inherits another, and one user holds two roles.
2. This tool reads Ranger and writes a snapshot. The corpus's roles and
   policies are kept and planned from that snapshot.
3. The tables are exported to Parquet as root.
4. Each case of the matrix (user, role, table, statement) runs twice: on
   StarRocks as the user with `SET ROLE`, and under the policy engine through
   the `nova-policy` example `policy_eval`. Every role is tried with every
   user, so roles a user does not hold are covered. The statements are
   `SELECT *`, `count(*)`, each column alone, filters on masked columns and an
   aggregate.
5. The outcomes (role refused, statement refused, error, rows) and the rows,
   in any order, are compared. Each difference falls into a mismatch class:
   a different outcome per table, a different row count, or different values
   per column and mask type.

The report (`policy-equivalence.json`, kept with the job's artifacts) lists
each class with a case count and one example, and the plan that was used.
The test fails while any class exists, except the differences kept on
purpose, which the report lists with their reason:

| Class | Reason |
|---|---|
| `MASK_HASH` values | Nova's `MASK_HASH` is the canonical lower-case hex SHA-256 (64 characters). StarRocks' Ranger `MASK_HASH` is the upper-case hex of that hex text (128 characters). Both hide the value and keep equal values equal. |

Locally, with a stack that has Ranger:

```bash
cargo build -p nova-policy --example policy_eval   # in engine/
uv run pytest tests/integration/test_policy_equivalence.py -m engine
```
