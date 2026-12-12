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
| **History** | Statements that already ran through LakeSpace, newest first. |
| **Cost** | Query counts, errors, slow queries, and duration over time. |
| **Autopilot** | Suggested changes from recent queries, and the workload behind them. |

## Before you start

Select `OPS_ADMIN` to inspect activity across users and stop a running query. Audit records the person who requested the stop and their active role.

## Open the page

In the sidebar, under **Monitor**, click **Queries**.

## Running now

A strip at the top counts queries **Running**, those **Slower than 30 s**, and
open **Connections**. The table lists each connection's **User**, **Database**,
**Query**, **State** (**Running**, **Slow**, or the engine's command), and
**Time**. It refreshes every 5 seconds.

- Filter with **Search SQL** and the **User** and **Database** filters (choose
  one or more, then **Apply**).
- Click a row to open its details: **User**, **Database**, **State**,
  **Command**, **Host**, **Connection**, and the full **SQL**. **Copy SQL**
  copies the statement, and **Stop query** stops it.

### Stop a query

1. In the query's row, click **Stop** (or **Stop query** in its details).
2. Read the confirmation. It names the user, the database, how long the query
   has run, and the start of its SQL. For a query that only reads data, it
   says nothing needs to be undone. Stopping is recorded in Audit as you, with
   your active role.
3. Confirm with **Stop query**.

LakeSpace shows *Query stopped*. This cannot be undone; the person who ran the
query gets an error.

> **Note:** The list also shows the connections LakeSpace itself uses for its own
> bookkeeping. Stop only queries you recognize.

## History

The table lists each statement's **Started**, **User**, **Database**,
**Query**, **Status** (**Finished** or **Failed**), **Duration**, and **Rows**.

- Filter with **Search SQL or query ID**, **Status**, **User**, and
  **Database**. **Status** takes **Finished**, **Failed** or both.
- **Export** downloads the filtered history as a CSV file, newest first, up to
  500 statements.
- **View all** under a table's **Top queries** in Database Explorer opens this
  tab with a **Table** filter: only statements that name that table. Remove the
  filter to see every statement.
- Move between pages at the bottom of the table.
- Click a row to open its details: the error for a failed query, **User**,
  **Database**, **Schema**, **Started**, **Rows**, **Session**, **File** (the
  worksheet it came from), and the full **SQL**.
- The **...** menu on a row offers **View details**, **Copy SQL**, and **Copy
  query ID**.

**Ask Astro**, at the top of the page, opens the assistant on the open tab,
for example to explain why a query failed.

## Cost

The top of the tab shows **Queries**, **Success rate**, **Failed**, **Slow
queries**, and **Connections**. The chart **Queries by hour** (or **Queries by
day**, using the **Hour** and **Day** switch) counts queries over time, and
**Slowest periods** ranks the periods with the longest average duration.

Below them, **Query costs** lists queries with **Query**, **User**,
**Database**, **Duration**, **CPU time**, **Rows**, **Started**, and
**Status**. Filter by **User** or **Database**, sort by **Duration**, **Rows**,
or **Started**, and click a row for its details and full SQL.

**CPU time** is the time the engine spent computing the query, added up over
all its parallel work, so it can be longer than **Duration**. It shows a dash
when the engine does not report it: for a query the engine no longer lists,
and for other users' queries unless your active role is `ACCOUNTADMIN`.

## Autopilot

**Query Autopilot** studies the queries of the last 7 days (the policy sets
the number of days), notices queries that became slower than usual, and
suggests changes such as refreshing table statistics. Nothing is applied until
someone with the right role reviews and applies it.

### Suggestions

The tab opens on **Suggestions**. Each card names the change and the tables it
touches, the database and the user and role whose queries it would help, and
its status, for example **Not tested yet**, **Needs review**, **Blocked** (with
the reason under **Why**) or **Ready to apply**.

Under that the card shows the query the suggestion would speed up, in its
normalized form (values such as dates and amounts are left out), when
Autopilot recorded one. Then come three figures, all measured from the
query's runs:

- **Runs · 14 d**: how many times the query ran successfully over the last 14
  days Autopilot compares against. For a query that runs on a weekly pattern
  it reads **Runs · same hour, weekly**.
- **Median time**: the middle run time of those runs.
- **Measured gain**, when a sandbox experiment measured one, for example
  **42% faster**. Otherwise **Last run** shows when the query last ran.

A suggestion whose query Autopilot has no figures for yet shows **Tables
affected**, the **Evidence** Autopilot collected and the date it was
**Proposed** instead. Autopilot does not show CPU time, storage or data
scanned on the cards: it does not record them per query.

- Switch between **Open**, **Applied** and **Dismissed** to see suggestions
  waiting for a decision, changes that were applied with their result (for
  example **Faster after the change** or **No improvement**), and suggestions
  someone dismissed. Each shows how many it holds, counted over all
  suggestions, and the **Autopilot** tab at the top of the page counts the
  open ones.
- Click **Review change** (or **View details** under Applied and Dismissed) to
  see the evidence, the proposed change and the measured experiment. **Back to
  suggestions** returns to the cards.
- With `ACCOUNTADMIN` active, the details have **Run sandbox experiment**,
  **Approve this version**, **Apply validated change** and **Dismiss**.
  **Apply validated change** asks you to confirm with **Apply change**.
- **Dismiss** is also on each open card. It asks you to confirm with **Dismiss
  suggestion**. A dismissed suggestion moves to **Dismissed** and can't be
  reopened; nothing changes in your data. Both actions are recorded in Audit as
  you and your active role.
- With `ACCOUNTADMIN` active, an open card also has **Send to** followed by
  the user it runs as, for example **Send to priya**, when that is someone
  else. Use it for a change only that person can make, such as rewriting their
  query. Confirm with **Send to priya**: the suggestion appears in their
  notifications, and the card shows **Sent to priya**. A suggestion is sent
  once. The send is recorded in Audit as you and your active role; nothing
  changes in your data.
- If a suggestion changed after you opened it, LakeSpace says so and does
  nothing. Close the dialog and review it again.

### Workload

Below the suggestions, **Workload** shows the operating mode, the policy
version and whether collection is on, with views of **Overview**,
**Families**, **Regressions**, **Experiments** and **Activity**. Refresh
reloads the tab, and with `ACCOUNTADMIN` active, **Policies** sets:

- **Operating mode**, which decides how much Autopilot may do: **Observe**
  (record only), **Governed**, or **Autonomous**. Higher-risk changes need
  approval in every mode.
- **Collect workload observations**, which pauses or resumes recording.

For gateway experiments, enroll a separate execution user and role with
privileges confined to the sandbox database. LakeSpace checks this when you
enroll and when a job opens its sandbox session. If you change the enrollment
or grant the role access outside the sandbox, pending jobs lose that binding.
Source diagnostics continue to use the enrolled source role. Each statement
of a sandbox experiment stops after 15 minutes. LakeSpace has no resource
groups, so **Snapshot enrollment** does not ask for one.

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
