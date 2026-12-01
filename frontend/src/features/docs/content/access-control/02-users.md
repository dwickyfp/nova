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
| **User** | The username, with how the user signs in underneath. |
| **Default role** | See the note under *Limits*. |
| **Other roles** | The roles the user holds, with **+N** when there are more. |
| **Last sign-in** | When the user last signed in. |
| **Status** | **Active**, or **Protected** for accounts LakeSpace will not let you change, such as the built-in administrator. |

Use **Search name or role** to filter the list. Choose **Standard** or
**Protected** to show only those users, and click **Default role** to show the
users of chosen default roles. Click a user's name to open the detail page.
The **...** menu at the end of a row holds the actions below. **Export** saves
the listed users as a CSV file.

## Create a user

1. Click **Create user**. The **Create user** panel opens.
2. Type the **Login name**. Leave **Host** as `%` unless the user may sign in
   only from one address.
3. Type the **Password** and type it again in **Confirm**.
4. Choose the **Default role**.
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
> *Assign roles through Ranger after creating the account*. Use the three
> statements above.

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

Or in SQL:

```sql
REVOKE DOCS_QA_ACL_VIEWER FROM USER docs_qa_acl_user;
```

## Reset a password

1. Open the **...** menu and click **Reset password**, or open the user and
   click **Reset password** at the top right.
2. Click **Reset password**.
3. Copy the **New password** that appears. It is shown only once.
4. Click **Close**.

The old password stops working at once. The generated password does not force
a change by itself; run the `REQUIRE PASSWORD CHANGE` statement above if you
want the person to choose their own.

## See one user's details

Click a user's name. The detail page shows:

- **Profile**: **Login name**, **Host**, **Default role**, **Sign-in**, **Last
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

## Limits and errors

- **The Default role column and field can show "None"** even
  when the user has a default role. The user still signs in under the default
  role you chose. To check it, ask the person to look at the role under their
  name in the account menu right after signing in.
- **There is no disable or lock switch.** **Status** shows **Active** for every
  user who is not protected.
  To stop someone signing in, delete the user. To stop them seeing data,
  revoke their roles.
- **Protected users** (such as the built-in administrator) cannot be reset,
  changed, or deleted from this page. Their actions are turned off.
- **Create user** without a **Default role** is refused with a message that
  exactly one explicit default role is required.
- A role you grant to someone who is already signed in reaches them after
  they sign in again.
