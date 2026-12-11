---
title: Sign in and choose your role
description: Sign in to LakeSpace, set a new password when asked, and switch the role you work under.
---

## What happens when you sign in

LakeSpace checks your username and password, then starts a session under your
**default role**: the role your administrator chose for you when they created
your account. Everything you see and every query you run uses that role until
you switch to another one.

## Before you start

- You need a username and password from your LakeSpace administrator.
- Your account needs a default role. LakeSpace requires one for every user it
  creates.

## Sign in

1. Open LakeSpace in your browser. The **Sign in to LakeSpace** page appears.
2. Type your **Username** and **Password**.
3. Click **Sign in**.

After a successful sign-in, LakeSpace shows **Opening your workspace…** for a
moment before your workspace opens. If you opened a link to a specific
LakeSpace page, you continue to that page. The same message appears after a
required password change. With reduced motion enabled on your device, it is
shorter.

If the details are wrong, LakeSpace shows **Invalid username or password.**

## Set a new password when LakeSpace asks

LakeSpace asks for a new password in two cases:

- **Your administrator requires it.** After you sign in, the form says *Your
  administrator requires a new password before first use.* Type the new
  password in both fields and click **Change password**. LakeSpace signs
  you in with the new password.
- **The very first sign-in of a new LakeSpace installation.** The built-in
  administrator sees *First login detected. Please set a new admin password.*
  Fill in **New password** and **Confirm password** and click
  **Set password**. After this, the factory password no longer works.

Use 12 to 1024 characters, including a number. Both fields must match. You
can't reuse any of your last three passwords.

## Switch your role

If you have more than one role, you can change the one you work under at any
time.

1. Click your name at the bottom of the sidebar.
2. Under **Switch role**, point at the current role name. A list of your roles
   opens.
3. Type in **Search roles...** to filter a long list, then click a role.

LakeSpace reloads the page under the new role. The role name under your username
shows which role is active.

### If an administrator takes your role away

If an administrator removes the role you are working under, LakeSpace stops
using it at your next action. Queries, notebooks and LakeStudio need a role
again: choose one of your remaining roles under **Switch role**. A query that
was already running finishes. If you were working under another role, you
keep working without interruption.

### Switch your role from SQL

In a worksheet, run one of these statements on its own:

```sql
USE ROLE DOCS_QA_ACL_VIEWER;
```

```sql
SET ROLE DEFAULT;
```

LakeSpace answers with the role that is now active:

```text
CURRENT_ROLE()       SECURITY_CONTEXT_VERSION
DOCS_QA_ACL_VIEWER   2
```

`SET ROLE DEFAULT` goes back to your default role. The change applies to your
whole session, including later worksheets.

> **Note:** Run `USE ROLE` or `SET ROLE` by itself. If you put it in a script
> with other statements, LakeSpace refuses the whole run with *Run USE ROLE or SET
> ROLE on its own, then run the other statements.*

## Limits and errors

| Message | What it means |
| --- | --- |
| *Role is not granted to this user* | You do not have that role, or it was given to you after you signed in. Sign out and sign in again to pick up new roles. |
| *Choose a password that is not one of the last three for this account* | The new password is one you used recently. Choose a different one. |
| *Exactly one named role must be active* | `SET ROLE ALL` and `SET ROLE NONE` are not allowed. LakeSpace always works under exactly one role. |
| *Invalid username or password* | The username or password is wrong. Ask your administrator to reset your password. |
| *Sign-in is unavailable because the data engine is not responding* | Your password was not checked, so it may be right. Wait a moment and sign in again. If it keeps happening, tell your administrator. |

## Sign out

1. Click your name at the bottom of the sidebar.
2. Click **Sign out**, then confirm with **Sign out**.
