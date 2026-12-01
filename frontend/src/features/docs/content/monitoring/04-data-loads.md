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
| **Status** | **Finished**, **Loading**, or **Cancelled**. |
| **Progress** | How far the load got, as a bar and a percentage. |
| **Rows** | Rows written to the table, shortened (for example `30.8M`). Point at it for the exact number. |
| **Duration** | How long it took, or **In progress**. |

When a load on the page reported an error, a red note below the list names it
and shows the error.

## Find a load

1. Type in **Search label or table**.
2. Choose **Loading**, **Finished**, or **Cancelled** to show one state; **All**
   shows every load. Click **Database** or **Type**, choose one, then **Apply**.
   **Clear filters** removes them.
3. Click a row to open the load beside the list. It shows the error, if the
   load stopped, then its **Target**, **Status**, **Created**, **Started**,
   **Committed**, **Finished**, **Duration**, **Progress**, **Rows scanned**,
   and **Rows loaded**. **Copy load label** copies its label.
