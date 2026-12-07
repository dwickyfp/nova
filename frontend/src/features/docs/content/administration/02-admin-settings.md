---
title: Admin settings
description: Look up and change the query engine's variables, such as the query timeout, for the whole engine.
---

## What it is

The query engine has hundreds of **variables**: named settings such as
`query_timeout` (how many seconds a query may run before it is stopped). The
**Admin Settings** page lists them and lets an administrator change them.

There are two scopes:

| Scope | Meaning |
| --- | --- |
| **Session** | The values your queries start with. |
| **Global** | The engine-wide values. Changing one affects every user's new queries. |

## Before you start

- Reading the lists works for any signed-in user.
- Changing a global variable needs a role the engine allows to change global
  settings, such as `ACCOUNTADMIN`.

## Find a variable

1. In the sidebar, under **Admin**, click **Admin Settings**.
2. Choose the **Session** or **Global** tab.
3. Type part of the name in **Search variables**, for example `timeout`.

Each row shows the **Variable**, the current **Value**, and the engine's
**Default** when the engine reports one. On the **Session** tab the columns
are **This session** and **Global**, so you can compare the two; a row whose
values differ shows **Session only**. When the engine reports a default and
the value differs from it, the row shows **Changed**. Click **Changed** above
the table to list only those variables; **All** lists every one. Each choice
shows how many variables it holds.

## Change a global variable

1. Find the variable on either tab.
2. Click the **...** button at the end of its row, then **Edit value**. The
   **Edit ...** window opens with the default under its name.
3. Type the new **Value**.
4. In **Apply to**, choose **Everyone**. The window warns that the change
   applies to every new session and is recorded in Audit.
5. Click **Save for everyone**. LakeSpace shows, for example, *query_timeout
   updated*.

To return a changed variable to the engine default, click **Reset to default**
in the window, or in the row's **...** menu. Leaving **Value** empty and saving
does the same.

The new value applies to queries that start after the change.

> **Warning:** A global change affects everyone using this LakeSpace. Note the old
> value before you change it.

## Limits and errors

- **Session changes do not carry over.** LakeSpace runs each statement on its own
  connection, so a value set on the **Session** tab does not reach
  your later queries, even though LakeSpace reports it as updated. Use this tab to
  look values up, and use the **Global** tab when you need a
  lasting change. In a worksheet, `SET query_timeout = ...` is refused for the
  same reason; see [Add, change, and delete rows](/docs/sql/changing-data#limits-and-errors).
- A name the engine does not know is refused, for example: *Unknown system
  variable 'no_such_variable_docsqa', the most similar variables are ...*.
- Many variables do not report a **Default**, so they show **—** there and
  never show **Changed** or **Reset to default**.
