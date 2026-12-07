---
title: Cluster Monitor
description: Check that the query engine's nodes and LakeSpace's background services are up and answering.
---

## What it is

LakeSpace's query engine runs on two kinds of machines, called **nodes**:

- **Frontends** receive SQL, plan it, and keep the catalog of databases and
  tables.
- **Backends** store the data and do the heavy work of each query.

LakeSpace also runs background services of its own. The **Cluster Monitor** shows
engine nodes and live health signals from LakeSpace's services.

## Before you start

Use an administrator role, such as `ACCOUNTADMIN`.

## Open the page

In the sidebar, under **Monitor**, click **Cluster
Monitor**. The page refreshes itself every 15 seconds; **Refresh** updates it at
once.

## What the page shows

| Section | What it tells you |
| --- | --- |
| Service cards | **Session store** answers a connection check; **Scheduler** has a current leadership lease; **Workers** have a recent heartbeat. Each card shows **Healthy**, **Unhealthy**, or **Unknown** with a short note. |
| **Query health** | Counters since the engine's frontend last started: **Success rate** (with the number of successful queries out of the total), **Failed**, **Slow**, **Connections**, and latency (**Average**, **p95**, **p99**). |
| **Frontends** and **Backends** | Each node's **Host** and port, **Role**, **Heartbeat**, and **State**. |

When a node is down, the page title shows how many.

Click a node to open it beside the list. A backend shows its **Disk**,
**CPU**, and **Memory** use and its number of **Tablets**; every node shows its
**State**, when it has been **Up since**, its last **Heartbeat**, its
**Storage** and **Version**. Expand **Everything the engine reported** to see
every field the engine returned for it. **Copy host** copies its address, and
**Open alert rules** opens Production Health.

You can see the same node lists in a worksheet:

```sql
SHOW FRONTENDS;
SHOW BACKENDS;
```

## What to do when something is down

- A node whose **State** is not **Alive**, or whose **Heartbeat** is old, is
  not answering. Queries that need it fail until it is back.
- An unhealthy **Scheduler** has no current leadership lease. Unhealthy
  **Workers** have no recent heartbeat. **Unknown** means LakeSpace could not read
  that signal; it does not confirm that the process stopped. These indicators
  do not prove that a particular task completed. Check its run history and
  [Production Health](/docs/monitoring/production-health) for the alert rules.
