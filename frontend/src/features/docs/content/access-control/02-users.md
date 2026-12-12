---
title: Users
description: Create LakeSpace users, give them roles, reset their passwords, and remove them.
---

## What a user is

A **user** is one person's sign-in: a username and a password. A user gets data
only through the roles you give them. Every user needs a **default role**, the
role they start with when they sign in.

## Before you start

- Your active role must be able to manage security, such as `ACCOUNTADMIN`.
- Create the role you want to give the user first. See
  [Roles](/docs/access-control/roles).

## Open the Users page

In the sidebar, under **Governance**, click **Users**. The page lists
every user with:

| Column | Meaning |
| --- | --- |
| **User** | The login name and display name, when set. |
| **Default role** | See the note under *Limits*. |
| **Other roles** | The roles the user holds, with **+N** when there are more. |
| **Last sign-in** | When the user last signed in. |
| **Status** | **Active**, or **Protected** for accounts LakeSpace will not let you change, such as the built-in administrator. |

Use **Search name or role** to filter the list. Choose **Active**, **Locked**, or **Service** to filter by account state or type, and click **Default role** to show the
users of chosen default roles. Click a user's name to open the detail page.
The **...** menu at the end of a row holds the actions below. **Export** saves
the selected users as a CSV file, or the filtered list when none are selected.

## Create a user

1. Click **Create user**. The **Create user** panel opens.
2. Enter the **Login name** and **Display name**.
3. Type the **Password** and type it again in **Confirm**.
4. Choose the **Default role** and any **Other roles**. Leave **Ask for a new password at first sign-in** on to prompt for a change in Console. Turn on **Studio News** to show morning stories for the default role.
5. Click **Create user**.

LakeSpace creates the account, gives it the default role, and makes that role the
one the user starts with. Give the user their password through a safe channel.

> **Tip:** To make the person choose their own password at first sign-in, run
> this in a worksheet after you create the user:
>
> ```sql
> ALTER USER docs_qa_acl_user2 REQUIRE PASSWORD CHANGE;
> ```
>
> LakeSpace answers with `must_change_password` = `true`. At the next sign-in the
> user is asked for a new password before they can continue. To cancel the
> requirement, run `ALTER USER docs_qa_acl_user2 REQUIRE PASSWORD CHANGE OFF;`.

### Create a user with SQL

You can do the same in a worksheet. Create the account, give it a role, then
make that role the default:

```sql
CREATE USER docs_qa_acl_user4 IDENTIFIED BY '<a strong password>';
GRANT DOCS_QA_ACL_ANALYST TO USER docs_qa_acl_user4;
SET DEFAULT ROLE DOCS_QA_ACL_ANALYST TO docs_qa_acl_user4;
```

> **Note:** `CREATE USER ... DEFAULT ROLE ...` in one statement is refused with
> *Assign roles in Access Control after creating the account*. Use the three
> statements above.

### Users with SQL on the LakeSpace engine

On the LakeSpace engine, user statements name the default role in the same
statement and never carry a password. Set the first password on the Users
page; until then the user cannot sign in.

```sql
CREATE USER docs_qa_acl_user5 DEFAULT_ROLE = DOCS_QA_ACL_ANALYST;
ALTER USER docs_qa_acl_user5 SET MUST_CHANGE_PASSWORD = FALSE;
ALTER USER docs_qa_acl_user5 SET DISABLED = TRUE;
DROP USER IF EXISTS docs_qa_acl_user5;
```

- `CREATE USER` needs `DEFAULT_ROLE`. A new user must choose their own
  password at first sign-in unless you set `MUST_CHANGE_PASSWORD = FALSE`.
- `ALTER USER ... SET` takes `DEFAULT_ROLE`, `MUST_CHANGE_PASSWORD` and
  `DISABLED`. `DISABLED = TRUE` locks the account; `FALSE` unlocks it.
- To set or reset a password, rename a user or clear a setting, use the Users
  page. These statements are refused in a worksheet.
- The same rules apply as on the Users page: only a role that may manage users
  can run them, and each change is recorded in the audit log.

## Give a user another role

1. In the user's row, open the **...** menu and click **Grant role**, or open
   the user and click **Grant role** at the top right.
2. Tick one or more roles. **Search roles** narrows a long list.
3. Click **Grant role** (or **Grant 2 roles** when you ticked more than one).

Or in SQL:

```sql
GRANT DOCS_QA_ACL_VIEWER TO USER docs_qa_acl_user;
```

The person sees the new role after they sign out and sign in again.

## Take a role away

1. Open the **...** menu and click **Revoke role**.
2. In **Role to revoke**, choose one of the user's roles.
3. Click **Revoke role**.

On the user's detail page, open the **...** menu on a role row and click
**Revoke role**. The confirmation names the role and the user's default role.

The change reaches people who are already signed in at their next action. If
they were working under the role you took away, they choose another of their
roles before they continue; a query already running finishes. Taking a role
away from another role, or deleting a role that other roles include, reaches
everyone who holds those roles the same way. A SQL client already connected
with a password keeps its role until it reconnects.

Or in SQL:

```sql
REVOKE DOCS_QA_ACL_VIEWER FROM USER docs_qa_acl_user;
```

## Reset a password

1. Open the **...** menu and click **Reset password**, or open the user and
   click **Reset password** at the top right.
2. Enter the **New password** and **Confirm password**. Use at least 12 characters including a number. The new password can't be one of the user's last three passwords; if it is, LakeSpace says *Choose a password that is not one of the last three for this account*.
3. Leave **Ask … to choose a new one at next Console sign-in** on to prompt the person to choose their own password.
4. Click **Reset password**. Their new password replaces the old one. The reset signs them out of Console, LakeStudio and notebooks. Running queries finish.

## See one user's details

Click a user's name. The detail page shows:

- **Profile**: **Login name**, **Display name**, **Default role**, **Sign-in**, **Last
  sign-in**, and **Studio News** (a switch that shows or hides the News page in
  LakeStudio for this user).
- **Roles**: every role the user has, with **Default** marking the default
  role. With more than ten roles, filter them with **Search roles** or choose
  **Default** or **Other**.

**Reset password** and **Grant role** at the top right work as described
above. Protected users show neither. Use the **Refresh** button to reload the
page, and the back button to return to **Users**.

## Delete a user

1. Open the **...** menu and click **Delete user**.
2. Read the confirmation and click **Delete**.

LakeSpace takes away the user's roles, then removes the account. This cannot be
undone.

In SQL, `DROP USER docs_qa_acl_user4;` asks you to confirm before it runs,
because it cannot be undone.

## On the LakeSpace engine

When your workspace runs on the LakeSpace engine, this page works the same way,
with these differences:

- Role names are shown in lowercase, as LakeSpace stores them.
- A new user, and a user whose password you reset, must choose a new password
  the next time they sign in.
- A user has exactly one default role. LakeSpace also gives the user that role if
  you did not grant it.
- Connection limits, a default catalog or database, and session properties are
  not available. A request that sets them is refused.
- If someone else changed the same user while you were editing, the change is
  refused. Refresh the page and try again.
- The last enabled user with `ACCOUNTADMIN` cannot be deleted.

## Limits and errors

- **The Default role column and field can show "None"** even
  when the user has a default role. The user still signs in under the default
  role you chose. To check it, ask the person to look at the role under their
  name in the account menu right after signing in.
- **Lock user** and **Unlock user** are disabled while StarRocks authenticates
  users. After the W5 authentication cutover, administrators can use the row
  menu or the user's **Danger zone** to stop or allow new sign-ins.
- **Protected users** (such as the built-in administrator) cannot be reset,
  changed, or deleted from this page. Their actions are turned off.
- **Create user** without a **Default role** is refused with a message that
  exactly one explicit default role is required.
- A role you grant to someone who is already signed in reaches them after
  they sign in again.

**Grant roles** shows role descriptions and member counts when available. To change the default after granting, turn on **Make … the default role**. The revoke dialog shows the recorded date and administrator for the selected account and host.

The profile shows the account’s recorded creation date. Recent activity groups successful queries by day and database and shows recorded sign-ins and dashboard views. Activity stays empty when the account’s creation or login identity is ambiguous.
