---
title: Queries
description: See the SQL running right now, search past queries, follow query volume and errors, and review Autopilot suggestions.
---

## What it is

The **Queries** page collects every view of SQL work in one place, in four
tabs:

| Tab | What it shows |
| --- | --- |
| **Running now** | Statements the engine is running at this moment. |
| **History** | Statements that already ran through Nova, newest first. |
| **Cost** | Query counts, errors, slow queries, and duration over time. |
| **Autopilot** | Workload changes Nova has noticed, and suggested improvements. |

## Before you start

Use an administrator role, such as `ACCOUNTADMIN`.

## Open the page

In the left menu, under **Operations** > **Monitoring**, click **Queries**.

## Running now

The table lists each connection's **User**, **Database**, **Command**,
**Query**, **State**, and **Time** (seconds). It refreshes every 5 seconds.

- Filter with **Search query, host, state...** and the **User** and
  **Database** filters.
- Click a row to see the **Full Query**, **Connection ID**, **Host**,
  **Query ID**, and **Current State**.

### Stop a query

1. In the query's row, click **Kill**.
2. Read the **Kill Query** confirmation, which shows the connection, user, and
   query.
3. Confirm with **Kill**.

Nova shows *Query killed successfully*. This cannot be undone; the person who
ran the query gets an error.

> **Note:** The list also shows the connections Nova itself uses for its own
> bookkeeping. Kill only queries you recognize.

## History

The table lists each statement's **Time**, **User**, **Database**, **SQL**,
**Status**, **Duration**, and **Rows**.

- Filter with **Search SQL...**, **Status** (**SUCCESS** or **ERROR**),
  **User**, and **Database**. **Clear filters** removes them.
- Scroll down to load older statements.
- Click a row for the **Full SQL Query**, the **Error Message**, the **Query
  ID**, **Schema**, **Session**, and **File ID** (the worksheet it came from).

**Ask Neva** opens the assistant, for example to explain why a query failed.

## Cost

The top of the tab shows **Total Queries**, **Success Rate**, **Error Count**,
**Slow Queries**, and **Active Connections**. The chart **Query Volume &
Duration Over Time** groups queries **By Hour** or **By Day**. Below it, a table
lists queries with **User**, **Database**, **SQL**, **Status**, **Duration**,
**CPU time**, and rows affected; click a row for the full SQL.

**CPU time** is the time the engine spent computing the query, added up over
all its parallel work, so it can be longer than **Duration**. It shows a dash
when the engine does not report it: on StarRocks, for queries run before CPU
time was recorded, and for other users' queries unless your active role is
`ACCOUNTADMIN`.

## Autopilot

**Query Autopilot** watches the workload for queries that became slower than
usual, and can test and apply improvements such as refreshing table statistics.

- **Operating mode** decides how much Autopilot may do: **Observe** (record
  only), **Governed**, or **Autonomous**. Higher-risk changes need approval in
  every mode.
- Each record can be opened to see the evidence, the proposed change, and the
  buttons to **Run sandbox experiment**, **Approve this version**, **Apply
  validated change**, or **Reject**.

For gateway experiments, enroll a separate execution user and role with
privileges confined to the sandbox database. LakeSpace checks this when you
enroll and when a job opens its sandbox session. If you change the enrollment
or grant the role access outside the sandbox, pending jobs lose that binding.
Source diagnostics continue to use the enrolled source role.

Autopilot needs enough history before it reports a slowdown: it compares
30-minute windows against up to 14 days of past runs.

Workload observations arrive asynchronously. If recording is unavailable, a
query can still succeed, but Autopilot may have gaps in its evidence. Query
success alone does not confirm that an observation was recorded.

On the LakeSpace engine, Autopilot analyzes a query under the role that ran it.
It records a query family only when the gateway can bind the source objects.
A replay sample also requires an enabled enrollment that maps every source
table to the sandbox. Sorting with ambiguous ties cannot establish ordered
result equivalence.

On the LakeSpace engine, Autopilot reads a query's plan, the measured numbers
of its past runs (rows scanned, rows returned, data read, peak memory and CPU
time) and the health of the tables it reads. A query that scans far more rows
than it returns is reported as an excessive scan. Query profiles, engine logs, resource-group
metrics and statistics metadata are not available there, so that evidence is
shown as unsupported.

Its LakeSpace suggestions are statements for the table's owner to review and
run:

- **Compact table files** when the table's health recommends compaction and a
  frequent query reads it: `ALTER TABLE orders OPTIMIZE`.
- **Cluster a table** on columns an administrator chooses when adding a
  suggestion: `ALTER TABLE orders CLUSTER BY (region)`.
- **Precompute a query as a dynamic table** when a frequent aggregate query
  would be faster read from stored results. Autopilot first tries it in the
  enrolled sandbox: it builds a temporary dynamic table there under the
  sandbox role, checks that reading it returns the same rows as the query,
  measures both, and removes it. The suggestion is a `CREATE DYNAMIC TABLE`
  statement over your query, with a one-hour target lag you can change.

Autopilot checks each suggestion under the owner's role before it lists it,
and it never runs one itself. A suggestion the role cannot run is marked
**Blocked** with the reason.

Autopilot never creates the dynamic table in production. Queries keep
reading the original tables until the table's owner runs the suggestion and
changes them to read the dynamic table, so **Apply validated change** is
refused for this suggestion with that reason.

Autopilot refuses asynchronous refresh changes, cloning from a saved view
definition, statistics collection, histograms, indexes, plan baselines and
resource-group changes on LakeSpace. Table maintenance refreshes statistics
there when a table's health asks for it.
