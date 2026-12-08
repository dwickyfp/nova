---
title: What are tasks?
description: Understand what a LakeSpace task is, how it starts, and whose permissions it runs with.
---

## What a task is

A **task** is a piece of saved work that LakeSpace runs for you: one or more SQL
statements. You write it once with `CREATE TASK`, and
LakeSpace runs it again whenever it should, without you opening a worksheet.

Typical uses:

- refresh a summary table every night;
- copy new orders into a history table every hour;
- run three steps in a fixed order (load, clean, publish);
- process the rows that changed in a table as soon as they change (with a
  [stream](/docs/tasks/streams)).

## How a task starts

A task starts in one of three ways:

| Start | What it means | How you set it up |
| --- | --- | --- |
| On a schedule | It runs at fixed times, such as every hour or every night at 03:00. | Add a `SCHEDULE`. See [Schedules](/docs/tasks/schedules). |
| On stream data | It runs when a table it watches has new changes. | Add `WHEN STREAM <stream> HAS DATA`. See [Run a task when data changes](/docs/tasks/stream-triggered-tasks). |
| After another task | It runs when the task before it in a [graph](/docs/tasks/task-graphs) succeeds. | Add `AFTER <task>`. |

Every task can also be run by hand at any time, whatever its schedule: use
**Run now** in the row's **⋯** menu on the Tasks page, or `EXECUTE TASK`.

> **Note:** A new task is created **suspended**. Its schedule or stream
> condition does nothing until you resume it with `ALTER TASK name RESUME` or
> the **On** switch on the Tasks page. Manual runs work while a task is
> suspended.

## Whose permissions a task uses

A task belongs to the role that was active when you created it (its **owner
role**).

- A **scheduled or stream-triggered run** runs as the user who created the
  task, under the owner role, so it can never read or write more than that
  role can. LakeSpace checks the user and the role again before every run.
- A **manual run** runs as you, the person who chose **Run now** or typed
  `EXECUTE TASK`, under your active role. It needs `OPERATE` on the task,
  which the owner role has, and each statement uses your own permissions.

## Where to see tasks

Open **Tasks** in the sidebar, under **Develop**. The page lists every
task you can see, with how many times it ran, how many runs succeeded or
failed, its schedule, and when it last ran. Open a task to see its steps as a
diagram and its run history. See
[Manage and monitor tasks](/docs/tasks/manage-and-monitor-tasks).

## What's next

- [Create a task](/docs/tasks/create-a-task)
- [Schedules](/docs/tasks/schedules)
- [Multi-statement tasks](/docs/tasks/multi-statement-and-python-tasks)
- [Task graphs](/docs/tasks/task-graphs)
- [Streams](/docs/tasks/streams)
