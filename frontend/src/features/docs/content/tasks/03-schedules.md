---
title: Schedules
description: Run a task every few minutes, every hour, or at set times of day, and start or stop its schedule.
---

## What a schedule is

A **schedule** tells LakeSpace when to run a task by itself. There are two kinds:

- an **interval**, such as every 5 minutes or every day;
- a **cron** schedule, such as "every day at 03:00" or "weekdays at 07:30",
  in a time zone you choose.

A task with a schedule still starts **suspended**. Nothing runs until you
resume it.

## Before you start

- [Prepare the task examples](/docs/tasks/example-tables) and select
  `lake.task_demo` in the worksheet.
- A scheduled run runs as the user who created the task, under the task's
  owner role. LakeSpace checks both again before every run.

## Run every few minutes, hours or days

Use `SCHEDULE = EVERY <number> <unit>`. The unit is `SECONDS`, `MINUTES`,
`HOURS` or `DAYS` (the singular, such as `1 HOUR`, works too). The shortest
interval is 10 seconds.

```sql
CREATE TASK every_minute_log
  SCHEDULE = EVERY 1 MINUTE
AS INSERT INTO order_log SELECT CURRENT_TIMESTAMP, COUNT(*), SUM(amount) FROM orders;
```

```sql
CREATE TASK hourly_log
  SCHEDULE = EVERY 1 HOUR
AS INSERT INTO order_log SELECT CURRENT_TIMESTAMP, COUNT(*), SUM(amount) FROM orders;
```

```sql
CREATE TASK daily_log
  SCHEDULE = EVERY 1 DAY
AS INSERT INTO order_log SELECT CURRENT_TIMESTAMP, COUNT(*), SUM(amount) FROM orders;
```

An interval counts from the moment the task is resumed.

## Run at set times (cron)

Use `SCHEDULE = CRON '<minute> <hour> <day of month> <month> <day of week>'`,
then optionally `TIMEZONE '<zone>'`. The time zone is a name such as
`Asia/Jakarta`, `Europe/London` or `UTC`. Without one, the schedule uses UTC.

Every day at 03:00 Jakarta time:

```sql
CREATE TASK nightly_log
  SCHEDULE = CRON '0 3 * * *' TIMEZONE 'Asia/Jakarta'
AS INSERT INTO order_log SELECT CURRENT_TIMESTAMP, COUNT(*), SUM(amount) FROM orders;
```

Every day at 06:00 UTC:

```sql
CREATE TASK utc_log
  SCHEDULE = CRON '0 6 * * *'
AS INSERT INTO order_log SELECT CURRENT_TIMESTAMP, COUNT(*), SUM(amount) FROM orders;
```

Weekdays (Monday to Friday) at 07:30 London time:

```sql
CREATE TASK weekday_log
  SCHEDULE = CRON '30 7 * * 1-5' TIMEZONE 'Europe/London'
AS INSERT INTO order_log SELECT CURRENT_TIMESTAMP, COUNT(*), SUM(amount) FROM orders;
```

Every 15 minutes:

```sql
CREATE TASK quarter_hour_log
  SCHEDULE = CRON '*/15 * * * *'
AS INSERT INTO order_log SELECT CURRENT_TIMESTAMP, COUNT(*), SUM(amount) FROM orders;
```

When clocks move forward, a time that does not exist that day runs at the end
of the gap. When clocks move back, a time that happens twice runs once, the
first time.

### Cron fields

| Field | Allowed values | Example |
| --- | --- | --- |
| Minute | 0-59 | `30` |
| Hour | 0-23 | `7` |
| Day of month | 1-31 | `1` (first of the month) |
| Month | 1-12 | `*` (every month) |
| Day of week | 0-6, Sunday is 0 | `1-5` (Monday to Friday) |

`*` means "every", `*/15` means "every 15th", and `1-5` is a range.

## Start and stop a schedule

1. Resume the task so its schedule starts:

   ```sql
   ALTER TASK hourly_log RESUME;
   ```

2. Check its state at any time with `SHOW TASKS` (the `state` column is
   `STARTED` or `SUSPENDED`, and `next_run_at` says when it runs next) or on
   the **Tasks** page.
3. Stop the schedule:

   ```sql
   ALTER TASK hourly_log SUSPEND;
   ```

   A run that is already going finishes; no new ones start.

On the **Tasks** page, the **On** switch on a scheduled task's row does the
same, and so do **Pause** and **Resume** in the row's **⋯** menu.

Change a schedule without creating the task again:

```sql
ALTER TASK hourly_log SET SCHEDULE = EVERY 2 HOURS;
```

If LakeSpace was down when runs were due, it runs the task once when it is
back, then continues at the next scheduled time. Missed runs are not repeated
one by one.

## When a run is still going at the next start time

The **overlap** setting decides what happens when a task is due while its
previous run has not finished. Set it with `OVERLAP`:

| Setting | What happens |
| --- | --- |
| `SKIP` (default) | The new run is not started. The task runs again at the next start time after the current run ends. |
| `QUEUE` | The new run waits and starts when the current run ends. |
| `ALLOW` | The new run starts at once, next to the current one. |

```sql
CREATE TASK queued_log
  SCHEDULE = EVERY 5 MINUTES
  OVERLAP = QUEUE
AS INSERT INTO step_log SELECT 'queue', CURRENT_TIMESTAMP;
```

## Retries and time limits

`RETRIES` repeats a run that failed for a temporary reason, before it wrote
anything, up to the number you give (0 to 10; the default is 0). `TIMEOUT`
stops a run that takes longer than the time you give.

```sql
CREATE TASK careful_log
  SCHEDULE = EVERY 1 HOUR
  RETRIES = 2
  TIMEOUT = 10 MINUTES
  COMMENT = 'Hourly order count'
AS INSERT INTO order_log SELECT CURRENT_TIMESTAMP, COUNT(*), SUM(amount) FROM orders;
```

## Limits and errors

| Message | What it means |
| --- | --- |
| `SCHEDULE = EVERY takes at least 10 seconds` | Use an interval of 10 seconds or more. |
| `the cron hour field takes 0 to 23, not 99` | A cron field is out of range (here the hour). |
| `a cron expression has five fields: minute hour day-of-month month day-of-week` | Write exactly five fields between the quotes. Put the time zone after `TIMEZONE`, not inside the quotes. |
| `'Mars/Base' is not an IANA time zone` | The time zone name is not known. Use a name such as `Asia/Jakarta` or `UTC`. |
| `OVERLAP is SKIP, QUEUE or ALLOW` | Use one of the three settings. |
| `a child task (AFTER) has no schedule` | Only the first task of a [task graph](/docs/tasks/task-graphs) has a schedule. Remove `SCHEDULE` from the task that runs `AFTER` another. |
