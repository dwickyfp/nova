# Group 12 · Operations

## Monitoring authorization

The active `OPS_ADMIN` role can inspect cross-user query activity and request
termination. The security audit and user administration retain their own role
checks. Termination records the requesting principal, active role, session,
security-context version, target and outcome. On StarRocks, inspection and
termination use the caller's session. On the gateway, the query inspector checks
the caller's active role.

Migration `0095_operations_query_history.sql` permits cross-user reads of query
audit events and provides a projection of assistant usage counters. The
projection excludes conversation content. Its integration test checks that an
operator can read another person's counts and query event, cannot read their
message body or security event, and loses cross-user access as an analyst.

The real PG17 gate is **pending CI** by owner decision. The existing CI PG17
job collects `tests/integration/test_metadata_operations_monitoring.py`.
The owner controls when this branch is pushed. CI must pass before merge.
On 6 December 2026 the local migration-manifest, monitoring RBAC and gateway
checks passed 104 tests. The changed monitoring files passed Ruff.

A fresh-bootstrap repeat reproduced by group 10 originally failed with SQLSTATE
42501 while creating the counter function. Migration 0095 now sets the flag
inside the function after validating the caller, following migration 0081.
A temporary, native PostgreSQL 17.7 process with verified TLS and a fresh
database passed all three checks: bootstrap as the real migrator, cross-user
counter and security-event visibility, and group 10's stage-estimate
regression. The fixture stopped after the tests. The existing Docker services
were untouched. The branch's CI PG17 job still gates merge.
[Local bootstrap test output](../../../../.lakespace-audit/shots/12-operations/pg17-bootstrap.log)

## Operational alert rules

Migration 0097 stores operational alert revisions and the previous definition.
Create, change, delete and restore use the requesting user's active role.
Concurrent edits require the expected revision. The audit entry and revision
commit together. Security and access signals are outside the operational
signal allowlist. The production health page evaluates resource, query and
compaction-job thresholds and offers a deleted-rule restore action.

The local unit and manifest run passed 119 tests. The PG17 create, change,
delete, restore and audit assertions for 0097 are pending the branch CI job.

Frame 54a has one accepted delivery difference. The Notify field keeps
**OPS_ADMIN role · email** in the frame position and explains that email is
unavailable. Firing rules appear in the existing in-app feed while OPS_ADMIN
is active. Email delivery awaits an owner-configured channel, as it does for
News. The preview uses observed minutes from the past seven days. Missing
samples interrupt an alert interval.

### Task creation under an assigned role

The wizard previews the selected role while the current role stays active. Creating a task under a different assigned role opens a confirmation. Cancel keeps the draft and active role. Confirmation switches the session first. The governed create request carries the resulting role and security-context version. The backend checks that identity and the live grant before executing the statement.

The focused browser run passed three cases covering the assigned-role list, cancellation, refusal to switch and the request identity after a successful switch. Five backend wizard tests passed, including grant revocation and a stale role or version.

**08a accepted deviation.** The second schedule option, **When a file arrives**, stays visible and disabled. It explains that watching a stage folder requires pipe support for stream triggers. The owner deferred activation until gateway pipes and streams serve after the W5 cutover (#560). The pipe worker's `OwnerEngine.insert` submits a labelled insert directly to StarRocks. The stream capture planner refuses labelled inserts, and its source verifier blocks streams after an unjournaled write. Creating a stream on a pipe's destination table alone would therefore fail to deliver the promised trigger.

Three focused browser tests passed after the disabled stage-folder choice landed, including its reason and its disabled radio control. Two earlier cold browser attempts timed out before test collection. The focused wizard and semantic trace backend run passed 12 tests.

**Accepted task-list visibility difference.** The active ANALYST sees only ANALYST-owned graphs in 08a and 08b. Frames 08c–08e use the active ACCOUNTADMIN task administrator to inspect cross-owner graphs. Run and schedule mutations still require the graph owner’s role. The fixture returns the same role-scoped results as the list API. The percentages include the visible role and background differences.

**Migration review (55a).** Three visible differences were accepted. The source-writable switch stays on and disabled. Other writers remain active, so verification checks the source again after import and reports count or numeric digest differences. The operator must also acknowledge the reviewed omissions and target backup, then type the confirmation phrase before starting the job.

**Migration cancellation (55b).** Migration 0102 serializes a user's cancellation against the worker starting the next database. A queued copy stops immediately. A running copy finishes its current database and verifies it before skipping the rest. The job status retains completed results. The submitting principal can reconnect under the submitting role, and an active ACCOUNTADMIN can cancel another user's migration. Cancellation is audited with principal, role and job ID. The focused data-mover suite passed 34 tests, the worker and schema run passed 27, and the focused migration browser run before the cancellation UI change passed 14. PG17 validation is pending CI.

**62a accepted difference.** New passwords use 12 to 1024 characters, including a number. Existing passwords keep working until changed. Profile omits the last-three-passwords check because the current authority cannot enforce it. Password history belongs to the PG user store at W5.

### Tasks list (08, 08c–08e), Round 11

The list response now carries everything the figures and columns need in one call. `run_counts` adds `avg_duration_ms` (successful runs only) and day and 30-day windows (`runs_day`, `runs_prev_day`, `failed_day`, `failed_prev_day`, `success_30d`, `finished_30d` and the previous 30 days). Each graph adds `next_run_at`, computed only for started cron and interval roots and never in the past. The figures show their trend against the previous window. Columns are Task, Schedule, Owner, Last run, Success, Avg time, Next run and On. A failed **Last run** badge opens the run error. The row menu gains **Duplicate** and **Delete task…**.

`POST /task-orchestration/graphs/{id}/drop` deletes a graph through the governed SQL path as the caller. It checks visibility (404) and the active role, then drops children and finalizers before their parents with `confirm_destructive`. It stops at the first refusal and names what was already dropped (409). An unconfirmed or empty statement result counts as a refusal. 57 focused backend tests and 24 browser tests pass. The real-PG17 tally test (`test_run_tallies_carry_average_time_and_day_and_month_windows`) is skipped locally and needs CI.

Recorded 08 deviations: ACCOUNTADMIN in 08c–08e (needed for Change owner); **Running** for the frame's Retrying; **On new data** for On new file; a manual task shows **Manual** instead of a switch; 219 active with no draft state; the Failed caption reads **Last 24 hours** for Since 06:00; the pager shows **Showing 1–12** and page size 12. The dark 08c frame also shows the menu row selected.

### Monitor pages, Round 11

- **54 and P10.** Firing rules lead, most severe first; the rest keep the API order. The readiness audit lists findings in the order the audit reports them, as callouts with the detail text and a screen-reader status. The verdict badge is gone. The caption reads *Read only. Checked N min ago.* because the audit runs on request; the frame's *Checked every hour* would be false. The review-gates note appears only when a Review finding exists. P10 lists rules without data right after the firing ones, as drawn. Recorded: **Deleted rules** and **Create rule** stay for rule managers; the frame's *Alert rules 9* over five rows and the phone's *all enabled* note have no rule-enable state behind them, so the build shows *N firing*.
- **52 and 52a.** The state filter shows all-time counts from `/monitoring/loads/stats`, and a load the engine marks CANCELLED reads **Failed**. Rows under a million are written in full, a running load counts its elapsed time, and durations read `1m 03s`. The latest failed load is highlighted and its card says where it stopped, with **Retry load** (when the pipe can retry it) and **Fix with Astro**. The **Database** and **Type** filters were removed because the frame has none. The drawer puts **Retry load** in its footer and **Fix with Astro** beside **Widen column**. Still open in 52a: the **Rejected rows** and **Log** tabs, **Source**, **Started by** and the rejected cell value. These need load columns (`USER`, `FILTERED_ROWS`, the rejected-record path) read from the pinned engine. That cannot be verified without engine testing, and the cell value stays unavailable under the earlier decision. The frame's **Today** label is not shown because the list is not scoped to a day.
- **50b.** The export dialog header puts the tile beside the title, the selects fill the two columns, and the note uses the info tone. Recorded: the note reads *Based on N activities* because the row count is not known before export.
- **51b open.** The frame's Cost tab is a different page: CPU-time KPIs, CPU time by day, by role and the most expensive query shapes. The build shows the query-cost list. The CPU aggregates need audit-log columns from the engine that have not been verified locally.
- **51a (Round 12).** Durations read like the frame (`184 ms`, `30.0 s`, `2m 03s`), the Running count is always fetched and the Autopilot tab count comes from open opportunities. Still open: the Role column and the Stopped and Refused statuses need the W5 gateway query history columns; Export and the two-value Status chip are not built.
- **P11 and P11b** use Group 08's `thread-trace-view` (capture at 388×764 inside the device). Recorded by that worker: five steps instead of nine, *38 rows read*, no narration section, phone icons and the back chevron.

### Round 12 partials

- **Accepted deviations, 51b and 52a (coordinator decision, 6 December 2026).** The Cost tab and the load detail show only the columns the active engine provides. There is no CPU-time cost, and the load detail has no Rejected rows or Log tabs, Source or Started by. No values are invented. W5 follow-up: gateway query history columns.
- **09a, 09b and 09c.** The task graph draws the schedule as a trigger node above the first step, places a finalizer after the last step and top-aligns a graph that fits at 100%. The default selection is the failed step, else the first step. The step inspector shows the last 30 runs as bars (failed in red), lists six with day, time and length, and opens **Open all runs** on request. A failed last run shows a red note naming the step that stopped, **Retry run**, and **Ask Astro** and **Copy error** on the failed step. The `/docs` task pages describe this. All 100 task-orchestration browser tests pass.
- **51e.** The stop dialog names how long the query has run and says that a read-only query needs nothing undone, otherwise that its results are lost. The frame's optional note to the user is not built because there is no channel that delivers it.
- **53a.** The node drawer shows CPU, memory and tablets from `SHOW BACKENDS`, collapses the raw engine fields under **Everything the engine reported**, drops the Role row and adds **Open alert rules**. The 7-day disk chart, the disk warning callout and the largest tables need history the engine does not keep. The Tablets and Log tabs are not built.

### Round 13: remaining partials (6 December 2026)

- **51a.**
  - The Status filter takes Finished, Failed or both. The API filters on one status, so both means no status filter.
  - **Export** downloads the filtered history as CSV, newest first, up to the 500 rows one request returns. Formula characters are neutralised, and a toast says when the export is cut.
  - **Ask Astro** moved to the Queries page header, as in the frame. The toolbar keeps it only on the standalone history page.
  - Measured 3.78 / 6.55 %.
  - It is now an accepted deviation: the Role column and the Stopped/Refused statuses wait for the W5 gateway query history columns.
  - Tests: `query-history-nove.test.tsx` covers one and two statuses and the CSV.
  - The `/docs` Queries page is updated.
- **51e and 53a.** Accepted deviations: no delivery channel for a note to the user, and no disk history in the engine.

### Frontend suite isolation (Round 11, item 2)

Browser-mode files share one page per worker. `src/test-utils/browser-isolation.ts` now resets storage, IndexedDB and caches, CDP media emulation, held keys and the viewport (414 × 896) between files. Tests that assumed a desktop width set their own viewport. The Health and AI usage pages render only one tree (phone or desktop) instead of hiding a duplicate with CSS. Earlier parallel failures that remained after these fixes coincided with memory exhaustion on this 8-core, 16 GB machine (swap 8 GB, load about 13, another Chrome at 230% CPU). With the leaks fixed, the full suite passed with the default workers on 6 December: 305 files, 2,450 tests, no failures, 656 s. `maxWorkers` is unchanged.

Full-viewport desktop comparisons count pixels with a maximum RGB channel difference above 24/255. Phone comparisons use the app viewport inside the reference device. These measurements are interim.

| Frame | Light capture | Dark capture |
| --- | --- | --- |
| 08a | [4.34%](../../../../.lakespace-audit/shots/12-operations/08a-light.png) | [6.27%](../../../../.lakespace-audit/shots/12-operations/08a-dark.png) |
| 08b | [4.35%](../../../../.lakespace-audit/shots/12-operations/08b-light.png) | [5.29%](../../../../.lakespace-audit/shots/12-operations/08b-dark.png) |
| 08c | [4.49%](../../../../.lakespace-audit/shots/12-operations/08c-light.png) | [7.39%](../../../../.lakespace-audit/shots/12-operations/08c-dark.png) |
| 08d | [4.84%](../../../../.lakespace-audit/shots/12-operations/08d-light.png) | [5.39%](../../../../.lakespace-audit/shots/12-operations/08d-dark.png) |
| 08e | [4.81%](../../../../.lakespace-audit/shots/12-operations/08e-light.png) | [7.13%](../../../../.lakespace-audit/shots/12-operations/08e-dark.png) |
| 09a | [2.66%](../../../../.lakespace-audit/shots/12-operations/09a-light.png) | [2.74%](../../../../.lakespace-audit/shots/12-operations/09a-dark.png) |
| 09b | [2.12%](../../../../.lakespace-audit/shots/12-operations/09b-light.png) | [2.24%](../../../../.lakespace-audit/shots/12-operations/09b-dark.png) |
| 09c | [2.93%](../../../../.lakespace-audit/shots/12-operations/09c-light.png) | [3.76%](../../../../.lakespace-audit/shots/12-operations/09c-dark.png) |
| 50 | [3.67%](../../../../.lakespace-audit/shots/12-operations/50-light.png) | [3.79%](../../../../.lakespace-audit/shots/12-operations/50-dark.png) |
| 50a | [3.84%](../../../../.lakespace-audit/shots/12-operations/50a-light.png) | [3.93%](../../../../.lakespace-audit/shots/12-operations/50a-dark.png) |
| 50b | [4.40%](../../../../.lakespace-audit/shots/12-operations/50b-light.png) | [4.55%](../../../../.lakespace-audit/shots/12-operations/50b-dark.png) |
| 51 | [2.00%](../../../../.lakespace-audit/shots/12-operations/51-light.png) | [2.34%](../../../../.lakespace-audit/shots/12-operations/51-dark.png) |
| 51a | [3.78%](../../../../.lakespace-audit/shots/12-operations/51a-light.png) | [6.55%](../../../../.lakespace-audit/shots/12-operations/51a-dark.png) |
| 51b | [7.01%](../../../../.lakespace-audit/shots/12-operations/51b-light.png) | [7.22%](../../../../.lakespace-audit/shots/12-operations/51b-dark.png) |
| 51c | [4.24%](../../../../.lakespace-audit/shots/12-operations/51c-light.png) | [4.63%](../../../../.lakespace-audit/shots/12-operations/51c-dark.png) |
| 51d | [2.77%](../../../../.lakespace-audit/shots/12-operations/51d-light.png) | [4.47%](../../../../.lakespace-audit/shots/12-operations/51d-dark.png) |
| 51e | [5.93%](../../../../.lakespace-audit/shots/12-operations/51e-light.png) | [4.32%](../../../../.lakespace-audit/shots/12-operations/51e-dark.png) |
| 52 | [2.12%](../../../../.lakespace-audit/shots/12-operations/52-light.png) | [3.07%](../../../../.lakespace-audit/shots/12-operations/52-dark.png) |
| 52a | [3.55%](../../../../.lakespace-audit/shots/12-operations/52a-light.png) | [5.94%](../../../../.lakespace-audit/shots/12-operations/52a-dark.png) |
| 53 | [2.62%](../../../../.lakespace-audit/shots/12-operations/53-light.png) | [2.80%](../../../../.lakespace-audit/shots/12-operations/53-dark.png) |
| 53a | [3.40%](../../../../.lakespace-audit/shots/12-operations/53a-light.png) | [5.29%](../../../../.lakespace-audit/shots/12-operations/53a-dark.png) |
| 54 | [2.27%](../../../../.lakespace-audit/shots/12-operations/54-light.png) | [3.93%](../../../../.lakespace-audit/shots/12-operations/54-dark.png) |
| 54a | [4.38%](../../../../.lakespace-audit/shots/12-operations/54a-light.png) | [3.99%](../../../../.lakespace-audit/shots/12-operations/54a-dark.png) |
| 55 | [2.28%](../../../../.lakespace-audit/shots/12-operations/55-light.png) | [2.48%](../../../../.lakespace-audit/shots/12-operations/55-dark.png) |
| P10 | [4.41%](../../../../.lakespace-audit/shots/12-operations/P10-light.png) | [4.38%](../../../../.lakespace-audit/shots/12-operations/P10-dark.png) |
| P10b | [4.72%](../../../../.lakespace-audit/shots/12-operations/P10b-light.png) | [4.68%](../../../../.lakespace-audit/shots/12-operations/P10b-dark.png) |
| P11 | [4.13%](../../../../.lakespace-audit/shots/12-operations/P11-light.png) | [4.07%](../../../../.lakespace-audit/shots/12-operations/P11-dark.png) |
| P11b | [3.49%](../../../../.lakespace-audit/shots/12-operations/P11b-light.png) | [3.51%](../../../../.lakespace-audit/shots/12-operations/P11b-dark.png) |
