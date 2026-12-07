---
title: Production Health
description: See which health alerts are firing and how the engine scores on a production readiness audit.
---

## What it is

**Production Health** checks the LakeSpace engine against two lists:

- **Alert rules**: live checks that fire when something is wrong now, for
  example *LakeSpace gateway is not serving* or *P95 query latency high*.
- **Readiness audit**: a read-only review of how the engine is set up, for
  example whether it answers and whether its recovery has been proven.

## Before you start

Use an administrator role, such as `ACCOUNTADMIN`.

## Open the page

In the sidebar, under **Monitor**, click **Production
Health**. The alerts refresh every 30 seconds; **Refresh** updates the page at
once.

## Read the alerts

The status next to the page title sums up the engine, for example **Healthy**
or **Degraded**. Below it, a strip counts **Critical** and **Warnings** that
are firing, checks with **No data**, and all **Rules**.

Each row under **Alert rules** shows the **Rule**, the **Signal** it measures,
the **Threshold** it is compared with, the value **Now**, and its **State**:
**OK**, **Warning** or **Critical** when it fires, or **No data** when the
check could not be measured. Point at a rule for its description.

The built-in rules are:

- **LakeSpace gateway is not serving** (critical): the engine does not answer,
  so no query can run.
- **Query error rate high** (warning): more than 10% of statements have failed
  since the engine started.
- **P95 query latency high** (warning): the 95th-percentile time until a
  result is ready exceeds 5 seconds.

The error rate and latency need the engine's metrics, which only
`ACCOUNTADMIN` can read; under another role those rules show **No data**.

## Read the readiness audit

Each finding under **Readiness audit** is a coloured note with a name, a
sentence explaining it, its status (**Pass**, **Needs change**, **Blocked**, or
**Review**) and its category (such as membership, monitoring or backup). The
overall verdict, such as **Production ready** or **Needs change**, sits to the
right of the heading. **Review** findings are things LakeSpace cannot prove from
inside the engine, such as backup restore; check them separately.

**Gateway serving** shows whether the engine answers, and **Gateway metrics**
whether its metrics can be read, which takes `ACCOUNTADMIN`. **Gateway
replicas** and **Off-host recovery** are always **Review**: this release runs
the engine on one host, and recovery from an off-host copy has to be proven
with a restore drill.

## Limits

The page only reads. It does not change the engine. When the engine does not
answer, the page says so.

## Manage operational alert rules

With `OPS_ADMIN` active, choose **Create rule** or select an existing rule by
name. Choose a signal, **Query latency (p95, ms)** or **Query error ratio**
(from 0 to 1), set the threshold and severity, then choose **Save rule**.
Missing observations appear as **Unknown**.

Choose **Delete rule** in the editor to remove a rule. Under **Deleted rules**,
choose **Restore rule** to reinstate its most recent definition. Each change
records the acting user and role. Security and access rules are managed separately.

**For at least** sets how long the threshold must remain crossed. The preview
uses the past seven days of observations, which LakeSpace records every minute
from the engine's metrics. Gaps interrupt the interval, including minutes when
the engine did not answer.
Firing rules appear in the notification bell while `OPS_ADMIN` is active.
**OPS_ADMIN role · email** is unavailable until an email channel is configured.
