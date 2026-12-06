---
title: Data Loads
description: Follow load jobs into LakeSpace tables, see their progress, and find out why a load failed.
---

## What it is

A **load** is a job that writes rows into a table, for example an `INSERT`, a
file copied from a stage, or rows written by a task or stream. The **Data
Loads** page lists recent load jobs and their result.

## Before you start

Use an administrator role, such as `ACCOUNTADMIN`.

## Open the page

In the sidebar, under **Monitor**, click **Data Loads**.

## Read the list

Each row is one load:

| Column | Meaning |
| --- | --- |
| **Label** | The load's unique name. |
| **Target** | The database and table the rows went to. |
| **Type** | How the rows came in, such as `INSERT`. |
| **Status** | **Finished**, **Loading**, or **Failed**. |
| **Progress** | How far the load got, as a bar and a percentage. |
| **Rows** | Rows written to the table. Counts of a million or more are shortened (for example `30.8M`); point at one for the exact number. |
| **Duration** | How long it took. For a load that is still running, the time since it started. |

When a load on the page failed, its row is highlighted and a red note below
the list says where it stopped and shows the error. **Retry load** queues it
again when it can be retried (see below). **Fix with Astro** opens Astro with
the error so it can explain the cause and propose a fix for you to review.

## Find a load

1. Type in **Search label or table**.
2. Choose **Loading**, **Finished**, or **Failed** to show one state; **All**
   shows every load. Each choice shows how many loads are in that state.
3. Click a row to open the load beside the list. It shows the error, if the
   load stopped, then its **Target**, **Status**, **Created**, **Started**,
   **Committed**, **Finished**, **Duration**, **Progress**, **Rows scanned**,
   and **Rows loaded**. **Copy load label** copies its label.


## Recover a failed load

Open the failed load to inspect the reported error. Load history omits rejected cell values. Inspect the source file using a role with access to it.

For a reported column-width error, **Widen column** creates a personal worksheet containing a proposed alteration. Review the type, width, nullability and defaults before executing it with your active role.

**Retry load** appears for a failed file tracked by a managed pipe when the pipe’s owner role is active. It queues that file through the pipe’s normal retry checks.
