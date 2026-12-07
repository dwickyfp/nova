---
title: Migrate databases from another cluster
description: Understand the Migration page, which copies databases from another StarRocks cluster into LakeSpace, and what it needs before it can run.
---

## What it is

**Migration** copies databases from another StarRocks cluster (the
**source**) into LakeSpace. The page, **Migrate databases**, walks through four
steps listed on its left. Click a finished step to go back to it.

1. **Source connection**: where the source cluster is and how to sign in.
2. **Choose databases**: which databases to copy.
3. **Review and run**: the plan for each database, access checks, and the
   confirmation.
4. **Job status**: progress of the queued job.

## Before you start

- You need a role that may create databases and tables in LakeSpace.
- The source cluster must be reachable from LakeSpace on its SQL port (usually
  `9030`), with an account that can read the databases to copy.
- For a password-protected account, your administrator must first store the
  password as a **credential reference** (a named secret). You never type the
  password on this page.
- Copying table **data** (not only table definitions) also needs the
  cluster sync utility installed by your administrator, and a transfer stage
  that both clusters can use. The **Source connection** step shows
  **Sync utility available** or **Sync utility not configured**.

## Steps

1. In the sidebar, under **Admin**, click **Migration**.
2. Under **New connection**, fill in **Connection name**, **IP or
   hostname**, **SQL port**, **Username**, and, if needed, **Credential
   reference**.
3. Click **Test connection**. When it succeeds, click **Save source and list
   databases**. Next time, pick it under **Saved connection** and click
   **List databases**.
4. Under **Choose databases**, tick the databases to copy. **Filter by name**
   narrows the list; **Select shown** and **Clear selection** help with long
   lists. Click the review button, which reads, for example, **Review 2
   selected databases**.
5. Under **Review and run**, the **What will be copied** table shows, for each
   database, the plan steps, what is lossy, skipped or blocked, and the
   preflight access check (**Preflight passed** or not). Open **View target
   statements** under a database to read the statements it will run. Under
   **Options**, choose whether to **Include table data**. Other writers can
   still update the source during the copy. Verification compares row counts
   and, where available, numeric digests. Check the job results for differences.
6. Read every plan. Tick **I reviewed every plan and any omissions. A
   restorable backup exists for the target cluster.**, type the confirmation
   phrase shown, and click **Queue migration job**.
7. Follow progress under **Job status**: the job card shows how many databases
   finished, and the table lists each database's status, steps, and rows
   moved. Click **Refresh job status** to update it. **Cancel migration** stops
   a queued job immediately. A running job finishes and verifies its current
   database, then skips the rest. Completed changes stay on the target.
   You can cancel after signing back in under the role that submitted the job.
   An account administrator can also cancel it. Open `/migration?job=<job ID>`
   to return to the job.

## Limits and errors

- `Could not test this connection. Check the address, account, credential
  reference, and worker, then try again.` means LakeSpace could not reach or sign
  in to the source.
- Database names that need quoted identifiers (for example with spaces) are
  listed under **Some database names cannot be migrated yet** and are skipped.
- All selected databases must pass preflight before the job can start.
- Without the sync utility, table data is not copied.
