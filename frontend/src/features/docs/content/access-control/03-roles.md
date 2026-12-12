---
title: Roles
description: Create, review, and delete roles, and see which people and permissions each role has.
---

## What a role is

A **role** is a named group of people who need the same data, such as
`SALES_JAKARTA` or `FINANCE`. You give data to the role once, then give the role
to each person who needs it. People work under one role at a time. See
[Access control concepts](/docs/access-control/concepts).

## Before you start

Your active role must be able to manage security, such as `ACCOUNTADMIN`.

## The Roles page

In the sidebar, under **Governance**, click **Roles**. Each role is a row
with:

| Part | Meaning |
| --- | --- |
| Name and note | The role name, with a short note on what it is. |
| **Type** | **Protected** for `ACCOUNTADMIN`, **Built-in** for roles that come with the engine, or **Custom** for roles your team created. |
| **Members**, **Privileges**, **Nested** | How many users have it, how many permissions it has, and how many roles it includes. |
| Status | **Built-in**, **In use** when someone has it, or **Unused**. |

Filter with **Search roles**, or choose **Custom** or **Built-in**. **Ask
Astro** opens the assistant with a question about roles.

## Create a role

1. Click **Create role**.
2. Type the **Name**, for example `ANALYST_READONLY`: uppercase letters,
   numbers, and underscores.
3. Choose **Empty role**, or choose **Inherit from a role** and select the role to nest. The new role then holds every privilege of the role it inherits. **Copy privileges from a role** is not available yet.
4. Click **Create role**.

You can also create a role with a description on the **Data Access** page
(**Roles** tab, **Create a role**), or in SQL:

```sql
CREATE ROLE DOCS_QA_ACL_VIEWER;
CREATE ROLE IF NOT EXISTS DOCS_QA_ACL_LEAD COMMENT = 'Leads the ACL review';
```

- In SQL, the role name is stored in lowercase. It starts with a letter or
  an underscore, then uses letters, digits, underscores or `$`, at most 128
  characters. `ALL`, `NONE` and `DEFAULT` cannot name a role.
- `IF NOT EXISTS` reports that nothing was created when the role exists;
  without it, a role that exists is an error.
- `COMMENT` is the only option. `CREATE OR REPLACE ROLE` is not available.
- Only a security administrator role, such as `ACCOUNTADMIN` or
  `SECURITYADMIN`, creates or drops roles in SQL.

A new role has no data. Give it data next: see
[Data access](/docs/access-control/data-access).

## See what a role has

Click a role's name, or **Open** in its **...** menu. The detail page shows the
role's type and member count under its name, and three tabs:

- **Privileges**: every permission, with its **Object**, **Kind**,
  **Privilege**, **Catalog**, and whether it **Can grant** it on. Search with
  **Search objects**, choose an object kind, or choose **Can grant** or
  **Cannot grant**. **Add privilege** lets the role use a table: choose the
  **Database**, the **Table**, and the **Privileges**, then click **Add
  privilege**. **Revoke privilege** in a row's **...** menu takes one away.
- **Members**: the users who have the role, whether they use it as their
  **Default role** or **Can switch to** it, their **Host**, and their last
  sign-in. **Add members** gives the role to more users; **Remove from role**
  in a row's **...** menu takes it away.
- **Nested roles**: the roles nested in this one and the roles it is granted
  to, with a diagram of the chain. **Nest a role** nests another role in this
  one. **Nested by** shows who recorded each grant and when. A dash means there is no
  recorded grant. A role holds every permission of the roles nested in it.

In **Add privilege**, choose **Table**, **Database** or **Catalog** to grant access to one named object. **Stage** and **Semantic view** show why individual grants are unavailable. Only security administrators can grant privileges. The **Members can grant this to others** switch is disabled. On the LakeSpace engine the form offers more object types; see [Roles on the LakeSpace engine](#roles-on-the-lakespace-engine).

`ACCOUNTADMIN` and built-in roles cannot be changed here. The built-in roles
`ai_search` and `syntax_analysis` belong to LakeSpace's own AI Search and SQL
analysis services.

**Ask Astro** opens the assistant to explain the role's access.

In SQL, list the permissions granted to a role with:

```sql
SHOW GRANTS TO ROLE DOCS_QA_ACL_VIEWER;
```

Each row is one privilege granted to the role, with the object it is on.

List roles with `SHOW ROLES`:

```sql
SHOW ROLES;
SHOW ROLES LIKE 'docs_qa%';
```

Each row has the role's `name`, its `comment`, `built_in` (true for roles
that come with LakeSpace, such as `ACCOUNTADMIN`) and `inherits`, the roles
nested in it. A security administrator role sees every role. Anyone else
sees the roles they have and the roles nested in those, as on the **Roles**
page.

## Give a role to people

Give roles from the **Users** page (**Grant role**), or in SQL. See
[Users](/docs/access-control/users).

```sql
GRANT ROLE DOCS_QA_ACL_VIEWER TO USER docs_qa_acl_user;
```

The person can switch to the role at once, also in a session they already
have open: with `USE ROLE DOCS_QA_ACL_VIEWER;` or from the role menu. To take
it away:

```sql
REVOKE ROLE DOCS_QA_ACL_VIEWER FROM USER docs_qa_acl_user;
```

You cannot take away a person's default role this way. Give them another
default role first.

A person who is signed in to LakeSpace when you take a role away in SQL
loses it within a few seconds, at their next action, as when you take it
away on the **Users** page: if they were working under that role, they
choose another of their roles before they continue. A query already running
finishes.

## Nest a role in another role

A role nested in another passes on all its permissions. Use **Nest a role**
on the role's **Nested roles** tab, or SQL:

```sql
GRANT ROLE DOCS_QA_ACL_VIEWER TO ROLE DOCS_QA_ACL_LEAD;
REVOKE ROLE DOCS_QA_ACL_VIEWER FROM ROLE DOCS_QA_ACL_LEAD;
```

People working under `DOCS_QA_ACL_LEAD` can read what `DOCS_QA_ACL_VIEWER`
can from their next query, and lose it from their next query after the
revoke. Anyone signed in with `DOCS_QA_ACL_LEAD`, or with a role that
includes it, has their open sessions updated within a few seconds, as when
you take a role away from a person.

Only a security administrator role, such as `ACCOUNTADMIN` or
`SECURITYADMIN`, gives or takes away roles in SQL. LakeSpace refuses a
nesting that would make a loop, and roles around `ACCOUNTADMIN` cannot be
nested or un-nested. Only `ACCOUNTADMIN` can give `ACCOUNTADMIN` to a
person.

## Delete a role

1. In the role's **...** menu, click **Drop role**.
2. Confirm with **Drop role**.

Deleting a role removes it from everyone who had it. This cannot be undone.
Built-in and protected roles have no **...** menu, so they cannot be dropped.

In SQL, the worksheet asks you to confirm before it runs:

```sql
DROP ROLE DOCS_QA_ACL_VIEWER;
DROP ROLE IF EXISTS DOCS_QA_ACL_OLD;
```

- `IF EXISTS` reports that nothing was dropped when there is no such role.
- A role that a user still has is not dropped: the message says it is
  still granted to a user. Take it away from every user first with
  `REVOKE ROLE ... FROM USER ...`.
- A role that owns an object is not dropped. Transfer the object to another
  role first with `GRANT OWNERSHIP`.
- `CASCADE` and `RESTRICT` are not available on `DROP ROLE`.

## The protected ACCOUNTADMIN role

LakeSpace refuses every attempt to change `ACCOUNTADMIN`, whether from the console
or from SQL. These were run in a worksheet as an administrator:

```sql
DROP ROLE ACCOUNTADMIN;
-- ACCOUNTADMIN role cannot be dropped
```

```sql
ALTER ROLE ACCOUNTADMIN SET COMMENT = 'x';
-- ACCOUNTADMIN role cannot be altered
```

```sql
REVOKE ACCOUNTADMIN FROM USER docs_qa_acl_user;
-- ACCOUNTADMIN membership cannot be revoked here
```

Each refusal is recorded in the [audit trail](/docs/access-control/audit).

## Transfer object ownership

On the LakeSpace engine, the current owner or an administrator can transfer a
schema, table, view, stream, task, dynamic table, stage, pipe or function to a
role. The new role takes ownership, and existing grants stay in effect. Tasks,
pipes and dynamic tables keep their execution user. That user must be able to
activate the new role for scheduled work to run.

```sql
GRANT OWNERSHIP ON TABLE sales.public.orders TO ROLE DOCS_QA_ACL_LEAD;
```

To remove every permission granted on the object at the same time, add
`DROP CURRENT GRANTS`. Roles that had a permission on that object lose it
from their next query. Permissions given on all or future objects of a
schema or database are not on the object, so they stay.

```sql
GRANT OWNERSHIP ON TABLE sales.public.orders TO ROLE DOCS_QA_ACL_LEAD
  DROP CURRENT GRANTS;
```

Database and account-connection transfers are unavailable.

## Roles on the LakeSpace engine

When your workspace runs on the LakeSpace engine, you create, delete and fill
roles on this page the same way, with these differences:

- Role names are shown in lowercase, as LakeSpace stores them.
- Putting a role inside another role is refused when it would make a loop.
  The inner role's permissions pass to the outer role.
- A role that a user still has, or that owns an object, cannot be deleted.
  Take it away from its users and transfer what it owns first.
- Privileges on this page are the same ones `GRANT` and `REVOKE` give in a
  worksheet, and a change runs as you, under your active role.
- **Add privilege** offers LakeSpace's own objects. Choose an **Object type**:
  **Table**, **View**, **Dynamic table**, **Stream**, **Stage**, **Task**,
  **Pipe**, **Model**, **Schema** or **Database**. Then choose the **Database**, the
  **Schema** and the object, and the **Privileges** that kind has. A table or
  view is picked from a list; for other objects, type the name. **Runs** shows
  each `GRANT` the form will run, one for each privilege.
- For tables, views, streams, stages, tasks, pipes and models, **Applies to** also
  offers **All** and **Future** objects of that kind. Choose a schema, or
  **Every schema in the database**. All and Future both cover every object of
  that kind there, including ones created later. A scope only gives the
  privilege it names; altering or dropping an object still needs its owner.
- **Members can grant this to others** adds `WITH GRANT OPTION`, so members
  can grant the same privilege on that object.
- In the **Privileges** list, **Object** is the database, schema and name
  (`sales.public.orders`), with `.*` for an All or Future scope, and **Kind**
  says which, such as **All tables** or **Future stages**.
- A model takes one privilege, **USAGE**: members can see the model and
  predict with it, but only the person who trained it can change or delete
  it. For one model, the **Schema** is optional (**Any schema**), and you
  type the model's name, or its ID when two people have a model with that
  name in the database. See [ML Models](/docs/ai-ml/ml-models#share-a-model-with-a-role).
  A privilege on one model is not a `GRANT` you can run in a worksheet;
  give it here.
- An administrator role can change any privilege. The owner of an object, or
  a role that holds a privilege with grant option, can grant that privilege
  on that one object. Only an administrator role can change privileges on the
  account, a database, or `ALL` and `FUTURE` scopes.
- A privilege on an object that has been deleted is no longer listed.

## Limits

- **Renaming a role is not supported.** `ALTER ROLE ... RENAME TO ...` is a
  syntax error. Create a role with the new name, give it the same data and
  people, then delete the old one.
- A role you create is ready to use at once, but data you give it takes a few
  seconds to apply.


The **Description** in **Create role** appears in the roles list.

The Members tab shows who granted each membership and when a successful query last used the role. Select members to copy their account identities.
