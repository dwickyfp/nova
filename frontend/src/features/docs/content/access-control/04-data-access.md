---
title: Data access
description: Let a role use a table, show each person only their rows, hide sensitive columns, and check what someone really gets.
---

## What it is

The **Data Access** page decides who can see which data. You work in up to
three steps:

1. **Let a role use a table.** Without this, the role cannot see the table at
   all.
2. **Show a person only some rows**, such as only the cities they look after.
3. **Hide a sensitive column**, such as email addresses.

LakeSpace turns each step into a rule (a *policy*) that its query engine enforces
on every query.

## Before you start

- Your active role must be able to manage security, such as `ACCOUNTADMIN`.
- The role, the users, and the table must already exist. See
  [Roles](/docs/access-control/roles) and [Users](/docs/access-control/users).

## The page at a glance

In the sidebar, under **Governance**, click **Data Access**. The page has
four tabs:

| Tab | What it is for |
| --- | --- |
| **Rules** | The three steps above, as cards, and every rule LakeSpace has written, for review. |
| **Check access** | What one person really gets from one table under one role. |
| **History** | Every access change, made on this page or in SQL: who changed it, which rule or role, and what changed. |
| **Roles** | Every role with its description and number of **People**, plus **Create a role**. |

Next to the page title, a status shows **Enforcing** when the policy store is healthy (or
the problem), how many changes are still **syncing** to the gateway, and
how many are **out of sync**.

To start a rule, click its card on the **Rules** tab, or click **New rule** at
the top. The **New rule** window has three steps: **Kind**, **Target and
roles**, and **Review**. **New rule** starts at **Kind**: choose the kind and
click **Next**. A card skips straight to **Target and roles**. Fill in the
fields, click **Review** to read the rule back, then save it. **Back** returns
to the step before.

## Step 1: Let a role use a table

1. On the **Rules** tab, click **Let a role use a table**.
2. Choose the **Role**, then the **Database**, the **Schema** and the
   **Table**. Tables are listed once you pick a schema; picking another
   database or schema clears the fields after it.
3. In **Allowed to**, choose what the role may do: **Read**, **Add rows**,
   **Change rows**, **Delete rows**. **Read** is selected for you.
4. Click **Review**, check the summary, then click **Give access**. LakeSpace
   shows *Permission saved*.

Wait a few seconds, then people working under that role can query the table.

You can do the same in a worksheet:

```sql
GRANT SELECT ON TABLE DOCS_QA_ACL.orders TO ROLE DOCS_QA_ACL_VIEWER;
```

Before the grant, a person working under the role gets an *Access denied*
error for the table.

## Step 2: Show a person only some rows

A row limit shows one person, under one role, only the rows whose column value
is in their list.

To narrow a whole role, open **Show only some rows**, enter a **Rule name**,
choose the **Database**, **Schema** and **Table** and the role, and enter a column with an integer list in **Rows
to show**. The named condition applies alongside the existing per-person
scope. A member needs to satisfy both. Use **Add a role** to select one target per save. The confirmation names the role and says when the gateway picks the rule up. **Preview rows** shows matching rows
and counts within your current access when you can activate the selected role.

To set a person’s scope values:

1. On the **Rules** tab, click **Show only some rows**. Select **Set per-person scope values**, then choose the **Person**
   and the **Role** they work under.
2. Choose the **Database**, **Schema** and **Table**.
3. In **Limit by**, choose what to limit by, for example `city`. **Matching
   column** fills in with the same column; change it if the table names it
   differently.
4. In **Allowed values**, type the values, separated by commas, for example
   `Jakarta, Bandung`. A row matching any of them is shown.
5. Click **Review**, then **Limit rows**. The confirmation names the role and says when the gateway picks the rule up.

Saving again for the same person, role, and table replaces their values.

**Example.** The table `DOCS_QA_ACL.customers` has three customers in Jakarta,
Bandung, and Surabaya. After a row limit of `Jakarta, Bandung` for
`docs_qa_acl_user` under `DOCS_QA_ACL_ANALYST`, that person runs:

```sql
SELECT * FROM DOCS_QA_ACL.customers ORDER BY id;
```

```text
id  name  city     email
1   Ana   Jakarta  xxx@xxxxxxx.xxx
2   Budi  Bandung  xxxx@xxxxxxx.xxx
```

The Surabaya row is not shown. (The email column is hidden by step 3.)

> **Warning:** Once a table has a row limit for a role, **everyone** working
> under that role sees only their own allowed rows. A member of the role who has
> no values set sees **no rows at all**. Set values for every person in the
> role.

## Step 3: Hide a sensitive column

1. On the **Rules** tab, click **Hide a sensitive column**. Choose the
   **Role**, **Database**, **Schema**, **Table**, and **Column**.
2. In **Show values as**, choose how the column appears:

   | Choice | What people see |
   | --- | --- |
   | **Show as xxxx** | Letters become `x` or `X` and digits become `0`, so the shape stays: `ana@example.com` becomes `xxx@xxxxxxx.xxx`. |
   | **Replace with a hash** | A long code of letters and digits. The same value always gives the same code, so people can still count or match values without seeing them. |
   | **Show as empty** | An empty value (`NULL`). |

3. Click **Review**, then **Hide column**. LakeSpace shows *Column mask saved*.

People under the role still see the column, but not its real values.
Administrators and other roles are not affected.

## Review the rules

The **Rules** tab lists every rule with its **Rule** name, **Kind** (**Allow**,
**Row filter**, or **Mask**), what it **Applies to**, and its **Roles**. Choose
**Allow**, **Row filters**, or **Masks** above the list to show one kind, and
search with **Search rules**. Click a rule to read its details beside the
list, including the **Database**, **Schema** and **Table** it applies to. Rules are read-only here; change one by writing a new rule or with SQL.

## Check what a person really gets

1. Open the **Check access** tab.
2. Choose **Role** to check one of your roles, or **User** to select a person.
   Choose the role, then the **Database**, **Schema** and **Table**.
3. Click **Check**.

The result says whether the role can read the table, with how many row
filters and masks apply. **Rules that apply, in order** lists each rule with
its **Kind** and **Effect**. The **What ROLE gets** panel shows:

| Rule | Example result |
| --- | --- |
| **Allowed to** | Read |
| **Rows shown** | `city IN ('Bandung','Jakarta')` |
| **Hidden columns** | `email (show as xxxx)` |

For a role you can activate, **What ROLE sees** shows up to three rows of
that table from your own session with current filters and masks applied.
**Preview rows** in **Show only some rows** reads the same table. Checking another
person or a role you cannot activate shows the policy effects only.

Open a mask in **Rules** and select **Preview** to compare synthetic examples.
Both tables use sample values.

## See what changed

Open the **History** tab. It lists the access changes of the **Last 30 days**;
pick another period in the date filter. Each row shows **When**, **Changed
by**, the **Rule** or role, the kind of **Change** (**Created**, **Changed**,
or **Removed**), and **What changed** in words. **View** opens the full record
on the [Audit](/docs/access-control/audit) page. Search with **Search rules or
people**, or narrow the list with **Changed by**.

The list covers grants and revokes, roles and who holds them, row filters and
masks, whether they were made on this page, in a worksheet, or from another
SQL client. A change made on this page is listed once, in the page's words. A
change made in SQL is named from the record LakeSpace keeps of it, for example
*Granted SELECT on a table to analyst*.

History reads the [Audit](/docs/access-control/audit) record, so it needs a
role that may read Audit, such as `SECURITYADMIN` or `ACCOUNTADMIN`. Under
another role the tab says *Your role cannot read the history*.

## Take access away

In a worksheet:

```sql
REVOKE SELECT ON TABLE DOCS_QA_ACL.orders FROM ROLE DOCS_QA_ACL_VIEWER;
```

After a few seconds, people under the role get *Access denied* again. The rule
disappears from `SHOW GRANTS FOR ROLE DOCS_QA_ACL_VIEWER;`.

## Limits and errors

- **No remove button for row limits and hidden columns.** The console has no
  way to delete these two kinds of rule yet. To change a row limit, save new
  values; to change how a column is hidden, save the column again with another
  **Show values as** choice.
- **Changes take a few seconds.** Watch the **syncing** count at the top of the
  page.
- Values in **Allowed values** cannot contain commas, because the comma
  separates values.
- Roles that cannot manage security get *The active role is not authorized to
  administer access control*.

For a named column mask, choose **For roles**, **Show values as** and **Except roles** in the rule inspector. Only the active role participates. Exceptions narrow this rule alone. Another matching rule can still mask the same column. Choose **Save changes** to apply the edit.
