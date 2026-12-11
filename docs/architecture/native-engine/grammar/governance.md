# Governance grammar

Target grammar from [ADR-002](../ADR-002-lakespace-sql-dialect.md). Notation and
names are in [README.md](README.md).

The root contract still applies to every statement here: the PostgreSQL
user store authenticates users, the policy store in `lakespace_meta`
([POLICY_STORE.md](../POLICY_STORE.md)) holds roles, privileges and row
access and masking policies, and the gateway decides from it (Ranger and
StarRocks were removed, owner decision 7 December 2026). Each session has
exactly one active role,
and `ACCOUNTADMIN` cannot be dropped, altered, renamed or have its privileges
revoked. Every governed action and every refusal produces a redacted audit
event.

## 1. Roles and users `[v1]`

```ebnf
create_role ::= CREATE [ OR REPLACE ] ROLE [ IF NOT EXISTS ] role_name property*
-- properties: COMMENT
create_user ::= CREATE [ OR REPLACE ] USER [ IF NOT EXISTS ] user_name property*
-- properties: DEFAULT_ROLE = role_name, MUST_CHANGE_PASSWORD = boolean,
--             DISABLED = boolean, COMMENT, and the user's defaults for the
--             session parameters TIMEZONE, QUERY_TAG, STATEMENT_TIMEOUT,
--             DATE_OUTPUT_FORMAT, TIMESTAMP_OUTPUT_FORMAT, BINARY_OUTPUT_FORMAT
user_action ::= SET property+ | UNSET list(property_key)
              | RESET PASSWORD                       -- issues a one-time credential flow
```

- Passwords are never written in SQL text. `RESET PASSWORD` starts LakeSpace's
  credential-entry flow and returns no secret.
- `DEFAULT_ROLE` is the role a new session starts with. A session with no
  valid default role fails closed.
- `CREATE OR REPLACE ROLE accountadmin`, `DROP ROLE accountadmin`,
  `ALTER ROLE accountadmin ...` and any `REVOKE ... FROM ROLE accountadmin`
  fail with `LAKESPACE_PERMISSION_DENIED` and the reason `protected role`.

## 2. Grants `[v1]`

```ebnf
grant_stmt  ::= GRANT privileges ON grant_target TO ROLE role_name [ WITH GRANT OPTION ]
              | GRANT ROLE role_name TO ( ROLE role_name | USER user_name )
              | GRANT OWNERSHIP ON grant_target TO ROLE role_name
                [ ( KEEP | DROP ) CURRENT GRANTS ]
revoke_stmt ::= REVOKE [ GRANT OPTION FOR ] privileges ON grant_target FROM ROLE role_name
              | REVOKE ROLE role_name FROM ( ROLE role_name | USER user_name )

privileges   ::= ALL | list(privilege)
privilege    ::= SELECT | INSERT | UPDATE | DELETE
               | USAGE | CREATE kind | MONITOR | OPERATE | APPLY | READ | WRITE
grant_target ::= kind object_name                 -- kind: ddl.md section 1
               | ALL show_kind IN ( DATABASE database_name | SCHEMA schema_name )
               | FUTURE show_kind IN ( DATABASE database_name | SCHEMA schema_name )
               | ACCOUNT
-- show_kind (ddl.md section 7) is the plural spelling, for example TABLES

show_grants  ::= SHOW GRANTS ( ON grant_target | TO ROLE role_name | TO USER user_name
                             | OF ROLE role_name )
show_effective_access ::= SHOW EFFECTIVE ACCESS TO ROLE role_name ON TABLE object_name
```

- `SHOW EFFECTIVE ACCESS` (W5, on the policy store) answers what a role may
  do with one table, from the same checks that authorize a statement and
  govern a scan. One row per finding, as `kind`, `name` and `expression`:
  `privilege` with a table privilege the role holds (granted to it or a role
  it inherits, or through ownership); `read` with how a scan reads the table
  as the role (`policy`, `owner`, `grant` or `refused`); `row_filter` when
  its rows are filtered; and `mask` with each masked column. As for `SHOW
  GRANTS TO ROLE`, an administrator role or a role that holds the role may
  ask; only an administrator role reads the filter's and the masks'
  expressions, and anyone else reads `NULL` there. A view is
  `LAKESPACE_OBJECT_NOT_FOUND`. The LakeSpace app shows a role's access
  (Access Control's Verify Access) from this answer.

- A privilege that does not apply to the target kind (table below) is
  `LAKESPACE_INVALID_PROPERTY`.
- `ROLE` is always written after `TO` and `FROM`; the grantee kind is never
  implied.
- `ALL ... IN` and `FUTURE ... IN` are recorded in the policy store by name
  (scope `all` or `future`). Both therefore cover existing **and** future
  objects in the scope. The documentation states this difference from
  per-object grants, which are recorded on the object's ID.
- `GRANT` and `REVOKE` change the policy store as the signed-in user and its
  active role; the store decides who may, and the next statement sees the
  change.
- `GRANT ROLE r TO ROLE p` makes `p` inherit `r`'s privileges; `GRANT ROLE
  r TO USER u` lets `u` use `r`. Only an administrator role
  (`ACCOUNTADMIN`, `SECURITYADMIN`, `USER_ADMIN`, `SECURITY_ADMIN`) runs
  them, as in the app's role administration. A grant that would make a role
  inherit itself is `LAKESPACE_FEATURE_UNSUPPORTED`; an unknown role or user
  is `LAKESPACE_OBJECT_NOT_FOUND`. The roles around `ACCOUNTADMIN` never
  change in SQL (`GRANT ROLE accountadmin TO ROLE ...`, `GRANT ROLE ... TO
  ROLE accountadmin` and their revokes), and `ACCOUNTADMIN` is never
  revoked from a user: `LAKESPACE_PERMISSION_DENIED`, `protected role`.
  Only `ACCOUNTADMIN` grants `ACCOUNTADMIN` to a user or changes the roles
  of a user who holds it. Revoking a user's default role is
  `LAKESPACE_DEPENDENT_OBJECTS`. Granting what is already granted, or
  revoking what is not, changes nothing ([POLICY_STORE.md](../POLICY_STORE.md),
  0136).
- `GRANT OWNERSHIP` keeps the object's current grants unless `DROP CURRENT
  GRANTS` is written, which removes every privilege granted on that object
  in the same store transaction as the transfer. Grants recorded by name
  (`ALL ... IN`, `FUTURE ... IN`) are not on the object and stay. A database
  or account connection is not transferred yet
  (`LAKESPACE_FEATURE_UNSUPPORTED`).
- There is no `USE SECONDARY ROLES`; privileges never combine across roles in
  one statement.
- An object's owner (the role holding `OWNERSHIP` on it, granted or recorded
  when it created the object) holds every privilege of the object's kind on
  that object, as in Snowflake: the role that creates a table reads it
  without a `SELECT` grant. Ownership covers the object only; the owner still
  needs `USAGE` on its database and schema, and row access and masking
  policies apply to the owner as to any role.

Privileges per kind:

| Kind | Privileges |
|---|---|
| `DATABASE`, `SCHEMA` | `USAGE`, `CREATE <kind>`, `MONITOR` |
| `TABLE` | `SELECT`, `INSERT`, `UPDATE`, `DELETE` |
| `VIEW`, `DYNAMIC TABLE`, `STREAM`, `SEMANTIC VIEW` | `SELECT` |
| `STAGE` | `READ`, `WRITE`, `USAGE` |
| `TASK`, `PIPE`, `DYNAMIC TABLE` | `OPERATE`, `MONITOR` |
| `CONNECTION`, `MODEL` | `USAGE` |
| `FUNCTION` | `USAGE`: the role may call and see the SQL function ([ddl.md section 10](ddl.md#10-sql-function-v1)) |
| `ROW ACCESS POLICY`, `MASKING POLICY` | `APPLY` |
| `USER` | `IMPERSONATE`: the role may act as that user, which the task worker does to run a task as its owner ([IDENTITY_ASSERTION.md](../IDENTITY_ASSERTION.md)). It is granted in the policy store (metadata 0070, [POLICY_STORE.md](../POLICY_STORE.md)), not in a governance script: a script that grants `IMPERSONATE`, `ALL` or `OWNERSHIP` on a user is refused |
| `ACCOUNT` | `CREATE DATABASE`, `CREATE ROLE`, `CREATE USER`, `CREATE CONNECTION`, `MONITOR` |

## 3. Row access policy `[v1]`

```ebnf
create_row_access_policy ::= CREATE [ OR REPLACE ] ROW ACCESS POLICY [ IF NOT EXISTS ] object_name
                             ON '(' list(identifier data_type) ')'
                             property*
                             AS role_case
-- properties: COMMENT

role_case     ::= CASE role_branch+ ELSE branch_expr END
role_branch   ::= WHEN role_test THEN branch_expr
role_test     ::= CURRENT_ROLE '(' ')' '=' role_name
                | CURRENT_ROLE '(' ')' IN '(' list(role_name) ')'
branch_expr   ::= expr                 -- restricted, see below

attach_row_access ::= ALTER TABLE object_name ADD ROW ACCESS POLICY object_name
                      ON '(' list(column_name) ')'
detach_row_access ::= ALTER TABLE object_name DROP ROW ACCESS POLICY object_name
```

Decision Q5: a policy body is one top-level `CASE` whose branches test only
`CURRENT_ROLE()`. The policy store keeps the statement; the gateway's
LakeSpace policy engine compiles each branch against the table and applies it
in the planner.

- Each `WHEN` branch is compiled to a row filter for the named roles: the
  branch expression rewritten over the attached columns. `TRUE` means no
  filter; `FALSE` means no rows.
- `ELSE` applies to every role that no branch names.
- A branch also applies to every role that inherits a role it names,
  directly or over several levels, so a role never reads more through
  inheritance than the role it inherits from. When several branches apply to
  the active role, row filters combine with `AND`; a mask uses the branch that
  reveals least (`NULL`, a constant, `MASK_SHAPE`, `MASK_YEAR`, `MASK_HASH`,
  another expression of the argument, the argument itself), the earlier on a
  tie. ELSE applies when no branch names the active role or a role it
  inherits.
- A role named in two branches is a compile error (which branch applies
  would otherwise depend silently on the branch order).
- A branch expression may use the policy arguments, literals, comparison and
  boolean operators, `IN` lists, `IS NULL`, `BETWEEN`, `LIKE` and the
  deterministic scalar functions on the policy allowlist. It may not use
  subqueries, table references, UDFs, `CURRENT_USER()`, other context
  functions, or session parameters.
- Anything else, including `IS_ROLE_IN_SESSION`, mapping tables, nested `CASE`
  on roles or a body that is not a `CASE`, fails with
  `LAKESPACE_FEATURE_UNSUPPORTED` and a hint naming the allowed form.
- Roles are identifiers, bound and checked at `CREATE` against the policy
  store's roles. A missing role is `LAKESPACE_OBJECT_NOT_FOUND`, and nothing
  is stored.
- One row access policy per table.
- A policy stays on the columns it was attached to. Applies to row access
  and masking policies:
  - `ALTER TABLE ... RENAME COLUMN`, `DROP COLUMN` or `ALTER COLUMN ... SET
    DATA TYPE` on an attached column fails with `LAKESPACE_DEPENDENT_OBJECTS`.
    Detach the policy first. Other column changes (`NOT NULL`, `DEFAULT`,
    `COMMENT`, setting or unsetting the masking policy) are not affected.
  - A time-travel read (`AT` or `BEFORE`) of a snapshot that predates an
    attached column is refused with `LAKESPACE_PERMISSION_DENIED`.
  - The LakeSpace policy engine records each attached column with its Iceberg
    field ID. If another writer changes the table so that the name no longer
    holds that column, reads of the table fail with
    `LAKESPACE_PERMISSION_DENIED`. A table without field IDs is matched by name.
  - A policy never applies to a different column that took the attached
    column's name.
  - A table re-created or undropped under a policed table's name has new
    field IDs. Reads of it are refused until the policy is attached to it
    again.
  - Policies following a renamed column is a later extension.
- Moved from v1.x to v1 on 7 December 2026 (W5 R2): a session runs these
  statements against the policy store, which keeps them for the gateway
  ([POLICY_STORE.md](../POLICY_STORE.md), 0079). There, policies and tables
  are named in full and keyed by name, so a table re-created under a
  policed table's name keeps its policies: the gateway compiles them against
  the new table's columns, and a table whose policy no longer compiles (for
  example a dropped attached column) is refused to every role until the
  policy is detached or fixed. `CREATE OR REPLACE` of a stored policy
  changes its body in one store transaction while its attachments stay
  (0120), so a table is never unfiltered and a column never unmasked in
  between. A replacement that reads a different number of columns than an
  attachment binds is refused until the policy is detached.

## 4. Masking policy `[v1]`

```ebnf
create_masking_policy ::= CREATE [ OR REPLACE ] MASKING POLICY [ IF NOT EXISTS ] object_name
                          ON '(' identifier data_type ')'
                          property*
                          AS role_case
-- properties: COMMENT

attach_mask ::= ALTER TABLE object_name ALTER COLUMN column_name SET MASKING POLICY object_name
detach_mask ::= ALTER TABLE object_name ALTER COLUMN column_name UNSET MASKING POLICY
```

The result type is the argument type. Each branch is one of these LakeSpace
masking expressions, from the most to the least revealing:

| Branch expression | The role reads |
|---|---|
| the argument itself | the value |
| another expression over `arg` that passes the policy function allowlist | that expression's value |
| `MASK_HASH(arg)` | the hex SHA-256 of the value's text ([ADR-002](../ADR-002-lakespace-sql-dialect.md)) |
| `MASK_YEAR(arg)` | the first instant of the value's year |
| `MASK_SHAPE(arg)` | the value with letters as `X`/`x` and digits as `0` |
| a constant | the constant |
| `NULL` | `NULL` |

The same restrictions as row access policies apply. The column type must match
the policy argument type exactly; there is no implicit cast (a `VARCHAR`
argument fits a `VARCHAR(n)` column). Attaching a mask to a column of another
type is `LAKESPACE_TYPE_MISMATCH`, and nothing is attached.

## 5. Tags `[P2]`

```ebnf
create_tag ::= CREATE [ OR REPLACE ] TAG [ IF NOT EXISTS ] object_name property*
-- properties: ALLOWED_VALUES = ( list(string_literal) ), COMMENT
set_tags   ::= ALTER kind object_name SET TAGS '=' '(' list(object_name '=' string_literal) ')'
unset_tags ::= ALTER kind object_name UNSET TAGS '(' list(object_name) ')'
tag_mask   ::= ALTER TAG object_name SET MASKING POLICY object_name
```

Decision Q6: tags and tag-based masking arrive in phase 2, together with the
Ranger tag service and tag synchronization. In v1 and v1.x the parser
recognizes these forms and the `TAGS` property, and the validator rejects
them with `LAKESPACE_FEATURE_UNSUPPORTED`.

## 6. Secure view `[P2]`

`CREATE SECURE VIEW` is reserved (grammar in [ddl.md](ddl.md)). It needs its
own engine design: the definition is hidden from non-owners, and the
optimizer must not move user predicates or functions across the view
boundary.
