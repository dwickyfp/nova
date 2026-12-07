---
title: Manage and monitor tasks
description: Find your tasks, run, resume or suspend them, read their run history and errors, and remove them.
---

## The Tasks page

Open **Tasks** in the sidebar, under **Develop**. Four figures at the top are
counted from the tasks you can see:

- **Active tasks**, with how many are paused.
- **Runs today**: runs started in the last 24 hours.
- **Success rate**: the share of runs in the last 30 days that succeeded.
- **Failed**: runs in the last 24 hours that failed.

The figures that compare show the change against the period before, for
example **+4.1%**. The **⋯** on **Active tasks** and **Failed** filters the list
to those tasks. Each row below is one task, or one
[task graph](/docs/tasks/task-graphs) named after its first task.

| Column | What it shows |
| --- | --- |
| **Task** | The task name. A scheduled task that is not started also shows **Paused**. Click the header to sort by name. |
| **Schedule** | The schedule in words, such as **Daily 06:00**, **Every 15 min**, **Hourly**, **Mondays 02:00**, **On new data** for a stream-triggered task, or **Not scheduled**. Other cron patterns read `Cron · 0 6 1 * *`. Hold the pointer over it for the exact schedule. |
| **Owner** | The role the task runs as. |
| **Last run** | The state of its last run: **Succeeded**, **Failed**, **Running**, **Pending**, or **Never run**. Hold the pointer over it for when it started. Click **Failed** to open **Run error**, with the message of each step that failed. |
| **Success** | The share of finished runs that succeeded. Cancelled runs are not counted. |
| **Avg time** | How long a successful run takes on average. |
| **Next run** | When the schedule starts it next, in the deployment time zone: a time today, **Tomorrow 06:00**, a weekday, or a date. A paused, manual or stream-triggered task shows **—**. |
| **Database** | The database and schema the task lives in. Shown on wide screens. |
| **Created** | When the task was created. Shown on wide screens. |
| **On** | A switch on scheduled and stream-triggered tasks. On means the schedule is started; turning it off stops new runs (a run in progress finishes). A manual task shows **Manual**. |

Type in **Search tasks** to filter by task name, database, schedule or owner
role, and use **All**, **Active**, **Paused** and **Failed** to filter by
state. **Owner** lists the owner roles of your tasks with how many tasks each
owns: tick one or more roles and choose **Apply**. **Schedule** filters to
**On a schedule**, **On new data** or **Not scheduled**, and **Last run** to
**Succeeded**, **Running**, **Failed** or **Never run**. The **×** on a filter
clears it. The foot of the list shows the page and **Rows per page**.

### The row menu

The **⋯** button at the end of a row opens its menu:

- **Retry failed run** appears when the last run failed and starts a new run.
- **Run now** starts a run now, the same as `EXECUTE TASK`.
- **View runs** and **Edit** open the task's detail page.
- **Duplicate** opens **New task** with a copy of each step's SQL and the name
  *task*`_copy`. Nothing is created until you choose **Create task**.
- **Change owner…** is available to administrators.
- **Pause** or **Resume** appears on scheduled and stream-triggered tasks and
  does the same as the **On** switch.
- **Delete task…** asks first, then drops every step of the task, children
  before their parents, as your active role. It cannot be undone. If your role
  may not drop a step, LakeSpace stops and names the steps it already dropped.

### Act on several tasks

Tick the box at the start of a row, or the box in the header for every task on
the page. A bar at the bottom shows how many are selected, with
**Select all** to include every task that matches the filters. **Run now**,
**Pause** and **Resume** act on each selected task you can run; a task your
active role cannot run is left out. **Change owner** is for administrators.
**Delete** asks first, then deletes each selected task as **Delete task…**
does. Each task is changed on its own, so one refusal does not stop the
others.

## A task's detail page

Click a row to open the task.

1. The top shows the task name and its state: **Active** or **Paused** for a
   scheduled task, **Runs on demand** for a manual one, or **Last run failed
   at** the time it stopped, with the number of runs. **Run now** (**Retry
   run** after a failed run) starts a run, like `EXECUTE TASK`. For
   a scheduled or stream-triggered task, the **Active** switch resumes or
   suspends it, like `ALTER TASK ... RESUME` and `SUSPEND`. These controls
   appear only when your active role may run the task.
2. The middle shows the schedule first, then each step as a box, with lines
   for the order they run in. A finalizer comes last, with a dashed border,
   because it runs once the other steps have finished. Each box shows the
   step's kind (SQL, Python or Finalizer) and its last state. The line at the
   top says which role the task runs as; after a failed run it says which step
   the run stopped at. Use **−**, **+** and **Fit** in the corner to zoom.
3. The page opens on the first step, or on the step that failed in the last
   run. Click another box to open that step on the right. **Query** (**Code** for a Python
   step) shows its code; **Open in editor** opens SQL in a new worksheet and
   **Copy SQL** copies it. **Settings** shows its schedule, time zone,
   condition, overlap rule and creator. **Runs** shows the last 30 runs as
   bars by length (failed runs in red), how many succeeded and failed, and the
   latest six with their day, time and length. Click a run to see what the step
   did in it: its error, its output and how long it took. After a failed run
   the error opens by itself, with **Ask Astro** to have Astro explain it and
   **Copy error**. Steps are changed with SQL, so the panel only reads them.
4. **Open all runs** opens the **Run history** panel at the bottom. It lists
   runs, newest first, with
   **Started**, **Finished**, **State**, **Trigger** (`manual`, `schedule` or
   `stream`) and **Duration**. Drag its top edge to make it taller, or click the
   arrow to fold it away.
5. Click a run to see each step: its name, state, attempt, start and finish
   times, and duration. It also shows who the run ran as (for example
   `Executed as nova_admin · ACCOUNTADMIN`), the **Error** of a failed step, and
   the **Output** of a multi-statement or Python step.

The **Tasks** list refreshes by itself while a run is pending or running.

## Manage tasks with SQL

List the tasks in the current database, or in a named one:

```sql
SHOW TASKS;
SHOW TASKS IN DOCS_QA_TASK.default;
```

Each row has the task's `name`, `database_name`, `schema_name`, `state`
(`STARTED` or `SUSPENDED`), `schedule_kind`, `schedule`, `when`, `language`,
`owner_role`, `last_run_state` and `created_at`.

See everything about one task:

```sql
DESCRIBE TASK log_orders;
```

The result is a list of properties: state, schedule, time zone, condition,
language, owner role, who created it and when, overlap policy, graph, last run,
and the task's code (`definition`). For a stream-triggered task it also shows
each stream's position, for example `offset 3, head 5 (has data)`.

Run, start and stop:

```sql
EXECUTE TASK log_orders;
ALTER TASK log_orders RESUME;
ALTER TASK log_orders SUSPEND;
```

Remove a task:

```sql
DROP TASK log_orders;
DROP TASK IF EXISTS log_orders;
```

`DROP TASK` asks you to confirm. The task's run history is kept.

## Run states

| State | Meaning |
| --- | --- |
| `pending` | The run is waiting to start, for example behind a running run with overlap policy `queue`. |
| `running` | The run is in progress. |
| `success` | Every step succeeded or was skipped. |
| `failed` | A step failed, or a step's outcome could not be confirmed (see below). Steps after it did not run. |

A single step can also be `skipped`: its `WHEN` condition was false, or a step
before it failed.

An `abandoned` step means its outcome is unknown. This can happen when a worker
stops reporting progress, a connection breaks during submission, or a native
task's result cannot be confirmed before the observation deadline. LakeSpace never
repeats an abandoned step. While the step could still be making changes, its run
stays `running`: LakeSpace does not start the steps after it or its finalizer, and
does not start an overlapping run.

LakeSpace then settles the run by itself:

- If LakeSpace can read the native task's result, the step takes that result
  (`success` or `failed`) and the run continues as usual.
- Otherwise, once the step can no longer be making changes, the run ends
  `failed`. By default that is about 70 minutes after the step stopped
  reporting for a Python task (its time limit plus 10 minutes), and about 4
  hours for other tasks. The step stays `abandoned` with the message
  `This step stopped reporting progress (...), so its outcome is unknown.`
  Check whether its changes were applied before you run the task again.

## Failures and retries

LakeSpace does **not** retry a failed run by itself. Read the error, fix the cause,
and run the task again (or wait for its next scheduled start).

Common errors:

| Error | What to do |
| --- | --- |
| `Run has no execution identity; start a new manual run or configure the owner role's scheduled execution account` | A scheduled or stream-triggered run has no scheduling account for its owner role. Ask an administrator to set one up. Manual runs still work. |
| `This task already has an active run` | The previous run has not finished and the overlap policy is `skip`. Wait for it, or use `OVERLAP_POLICY = queue`. |
| `Statement 2 of 3 failed: ... (statement 1 ran and is kept)` | A statement in a multi-statement task failed. Earlier statements were not undone. |
| `Task ... has a run in progress; drop it after the run ends` | `DROP TASK` waits for the current run to end. |
| `Task ... has a run whose step outcome is not confirmed yet; LakeSpace ends that run by 2026-11-13 10:42 UTC. Drop the task after that` | A step of the current run is `abandoned` and could still be making changes. Run `DROP TASK` again after the time shown. |
| `Tasks clean_a, clean_b, notify_done run after or finalize load_raw; drop them first` | Drop the tasks that depend on this one first. |

## Who can see and run a task

The **Tasks** page, `SHOW TASKS` and `DESCRIBE TASK` show the tasks owned by
your **active role**. To see, run, resume, suspend or drop a task owned by
another of your roles, switch to that role first.


## Change the owner of a graph

An active task administrator opens the task’s actions, chooses **Change owner…**, enters the target role and selects **Suspend and start transfer**. A pending transfer suspends scheduling and prevents new runs. An existing run keeps its original identity and must settle before acceptance.

A person with the target role activates it, opens **Pending ownership transfers** on **Tasks**, reviews the definitions and selects **Accept ownership**. The graph stays suspended. Its new owner can resume it explicitly. An active task administrator can choose **Cancel transfer** before acceptance. Cancellation leaves the original owner and the suspended schedule in place.
