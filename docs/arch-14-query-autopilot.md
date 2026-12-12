# Query Autopilot

Status: implementation under acceptance. The engineering report records verified
behavior and remaining delivery gates. Do not enable production applications
based on the offline detector scorecard alone.

Query Autopilot observes the existing QueryService execution boundary. HTTP,
Studio tools, and MySQL proxy workloads keep their authenticated connection,
active role, SQL frontend, guards, and audit path. Diagnostic, experiment, and
maintenance calls carry an execution purpose and cannot recursively become
workload observations.

## Execution identity and telemetry

A LakeSpace execution UUID links one bounded workload observation to its existing
LakeSpace audit UUIDs and optional engine query IDs. QueryRepository consumes or
drains the result before reading LAST_QUERY_ID on the same connection. It makes
that extra round trip only when something reads the id: a diagnostic, experiment
or maintenance run, a captured profile, or a workload observation this process
persists (collection enabled, the collector's flush loop running, and not a
private dataset query). Otherwise the engine id is not read, the audit row
carries none, and the session's own LAST_QUERY_ID() is left to the engine.
Missing correlation stays unavailable. The same session read uses the pinned engine's
CATALOG() and DATABASE() functions to capture the execution context. Unknown
engine catalog context cannot reuse a default-catalog enrollment. The proxy preserves the caller's LAST_QUERY_ID
semantics across instrumentation. Cancellation closes an interrupted connection;
collection never resubmits a user statement.

Total LakeSpace latency, engine round-trip latency, fetch time, returned rows, and
truncation are separate fields. Physical engine time requires a profile. A
bounded 2,048-item queue writes batches of at most 128 observations. Queue and
persistence failures increment process-local monitoring counters. They can lose
telemetry and cannot fail or repeat a workload query.

The central ANTLR frontend owns canonicalization, snapshot relation mapping,
read-only replay eligibility, order proofs, and supported MV shapes. Literal
values, comments, whitespace, and local aliases normalize without erasing join,
predicate, grouping, ordering, window, positional-reference, or limit structure.
Unsupported statements remain unclassified and cannot generate executable
structural changes.

Fingerprint version 2 keeps relation and output aliases in separate namespaces.
Relation aliases normalize only as qualified references. Output aliases normalize
in the outer ORDER BY; possible input-column names in WHERE, GROUP BY, HAVING or
window expressions retain their spelling. This prevents distinct predicates from
collapsing into a family. Ambiguous alias resolution still belongs to the normal
binder at execution, and canonical text is never executable SQL. Versioned family
IDs keep earlier observations separate.

A shared query shape is distinct from its performance cohort. A cohort includes
principal, named active role, security-context version, catalog/database,
available policy revision, and query settings. Native observations without a
named active role remain visible but cannot enroll for replay. Two people with
the same role never share a cohort.

The available policy revision is the LakeSpace policy store's revision
(`lakespace_meta.policy_store_revision()`); there is no Ranger mode since the W5
cutover. Enrollment and each proof record the current revision; delegated
connections and statements recheck it, and a change between proof and apply
refuses the apply as `policy_revision_changed`. Changed or newly available revisions
invalidate the old scope; a metadata outage blocks delegated work. Observation
collection remains best effort and cannot interrupt user queries.

## Persistence and scheduling

PostgreSQL tables `lakespace_meta.query_autopilot_*` hold families,
observations, rollups, baselines, evidence, incidents, opportunities,
experiments, actions, outcomes, policies, enrollments, and jobs. The one-shot
metadata migrator creates them; the application does not create tables at
startup. The existing scheduler persists aggregation and cleanup jobs;
the existing lakespace-worker consumes durable intents. Redis provides renewable
leases for jobs, candidates, objects, and sandbox databases.

An interrupted non-idempotent action is reconciled against engine state and its
persisted acknowledgement. Unknown outcomes block submission. Compensation also
persists intent before execution and checks exact object ownership. A retry
inspects that intent instead of repeating an uncertain DROP. Completed
verification measurements persist before the candidate's terminal transition so
a crash cannot discard a measured outcome.

Observations default to seven days, encrypted replay/profile/log payloads to
24 hours, and rollups/baselines to 90 days. Managed artifact storage holds
bounded encrypted payloads; metadata stores opaque references and provenance.
References are hidden from API responses. Decision, approval, experiment and
outcome records survive automatic cleanup. Expired evidence referenced by those
records retains its provenance; unreferenced evidence metadata can expire after
the history period. Completed periodic housekeeping jobs expire separately.

## Evidence and deterministic decisions

Evidence is read through the caller's governed SQL path and distinguishes
unavailable, expired, unsupported, and unauthorized. The StarRocks-era sources
(ANALYZE PROFILE, EXPLAIN COSTS, resource-group metrics and BE logs) were removed
with StarRocks.

On the LakeSpace gateway (`gateway_evidence.py`) the plan is `EXPLAIN <sample>`
(the `logical_plan` row, summarized as operators, depth and scanned tables),
the profile is the statement's query-history record from
`DESCRIBE QUERY '<engine query id>'` (rows scanned, rows produced, bytes
read, peak memory, CPU time; never the text; rows scanned against rows
produced feed the scan amplification detector), and table evidence is the enrolled table's row of
`SHOW TABLE HEALTH IN SCHEMA d.s`. A gateway result carries its query ID, so
every sampled execution can be read back. `ANALYZE PROFILE`, logs,
resource-group metrics and statistics metadata have no gateway statement; they
are recorded as unsupported without sending SQL. Enrichment runs in the
Autopilot service session acting as the enrollment's owner
(`autopilot:<job_id>`), or in the caller's session for a request.

Gateway recommendations are LakeSpace statements the owner runs and Autopilot
never applies (`RECOMMEND_ONLY`): `TABLE_OPTIMIZE` (`ALTER TABLE t OPTIMIZE`
[`STRATEGY = SORT`]), proposed by the `table_compaction` detector when the
table's health recommends compaction for a family with at least 20
executions, and `SORT_KEY` (`ALTER TABLE t CLUSTER BY (...)`). A proposal
queues a `recommend` job in which the gateway analyzes the statement in the
owner-acting service session; a refusal blocks the candidate with its reason.
A saved candidate is analyzed in the caller's session. Kinds that only the
removed StarRocks engine served (statistics, histograms, indexes, resource
groups, plan baselines, plan advisor, refresh-policy changes) are refused
before any SQL is written, because the gateway has no statement for them.

A `MATERIALIZED_VIEW` candidate becomes a dynamic table on the gateway
(`dynamic_tables.py`). Its owner recommendation is
`CREATE DYNAMIC TABLE <schema>.lakespace_ap_* TARGET_LAG = 1 HOUR AS <query>`,
analyzed in the owner-acting session before the experiment, which binds its
digest. The experiment creates a `lakespace_ap_*` dynamic table over the mapped
replay in the sandbox session of the enrollment's execution principal and role,
refreshes it, waits for its first publication in `SHOW DYNAMIC TABLES`, and
compares the base replay with a read of the dynamic table (rows as a set,
since a stored table has no order). The sandbox tables' `SHOW TABLE HEALTH`
rows are the snapshot check. The table is dropped through the verified sandbox
cleanup. Production apply is refused, because the gateway has no transparent
rewrite onto a dynamic table; the owner runs the recommendation and points the
queries at it. A transparent rewrite is a post-cutover item. Local log fixtures require an operator configuration keyed by the
exact cohort; paths do not enter responses. Log diagnoses require an explicit
engine error on a line naming the exact query UUID. Nearby timestamps alone do
not prove a cause.

On the earlier StarRocks engine, the pinned profile adapter read FE admission
pending time separately from pipeline waits and retained exact row counters when
the engine printed both a rounded and complete value. Counter pairs come from the same execution. A
resource snapshot without a matching query ID cannot establish contention.

Mergeable logarithmic latency distributions retain counts. Percentiles are
recomputed from merged bins. The rolling 30-minute window compares with 14 days
of history, subject to 100 historical samples in three complete windows and 20
current samples. P99 requires 100 samples. Regression requires a sustained P95
increase of at least 50%, at least 100 ms, and a value outside historical
variation. Matched weekday/hour comparison requires four weeks of support.
It matches the hour across both fixed half-hour history windows, so a rolling
window between those boundaries can use the seasonal history. Aggregation also
ages recently active cohorts without new observations; a completed rollup cannot
leave an old frequency finding in the current family summary indefinitely.

The twelve detectors, root-cause rankings, priority contributions, correctness,
risk classification, and transitions are deterministic. Historical outcomes
adjust expected gain transparently. A DeepSeek judge receives a reduced
projection for independent evaluation and has no action or approval tools.
Rubric version 2 scores detection, evidence, diagnosis, recommendations,
risk/approval safety, experiment validity, outcome interpretation and explanation.
Only closed detector/action/verdict vocabulary, query-verified operator row pairs,
bounded numeric resource samples and trial/outcome summaries enter its context.
Before/after plan operators and finite estimates survive redaction through a
closed operator vocabulary; table names, attributes, SQL and hashes are omitted.
Redaction preserves detector identity through repeated projections. Closed
experiment failure reasons distinguish missing acceptance from timing verdicts.
Each review has a 90-second total limit and one provider attempt;
timeouts and provider errors remain failed reviews.

Governed MV acceptance binds the family/cohort, original scoped principal,
security-context version, policy revision, snapshot and replay shape. Unavailable,
expired, unauthorized, unsupported or mismatched proof produces its own explicit
INCONCLUSIVE reason. Engine rewrite and freshness checks run after that proof
passes; measured rewrite alone cannot authorize a governed candidate.
The proof also binds the dedicated replay scope and the actual partition IDs and
visible versions. When no acceptance reference is enrolled, the worker can
collect a proof on that registered snapshot through the original workload
principal and role. It compares supported source/snapshot security effects,
runs three warm-ups and 30 measurements per rewrite phase, and requires full
typed equivalence, exact MV scan binding and unchanged freshness. Unsupported
principal/group/conditional policies block this comparison. The effect preview
does not replace the gateway's authorization by itself.
The enrolled policy acceptance proof (`policy_acceptance` evidence from the
`gateway_acceptance` source) also enters the candidate's evidence digest and
availability checks. Replacing, modifying or expiring that proof invalidates
approval/application eligibility without relying only on an enrollment version.

## Experiments and actions

Enrollment names an existing snapshot database on the same cluster, a table
mapping, snapshot provenance, a dedicated execution identity and role, a
resource group, result/time/memory budgets, and an independent control family.
Autopilot does not clone production or grant privileges. Source access is
revalidated during replay. Opt-in encrypted SQL samples expire after at most
24 hours; unsupported, volatile, or credential-bearing statements cannot replay.

Experiments run three warm-ups and at least 30 measured repetitions per phase.
The same parameters and partition-version state must remain stable. Full typed
results preserve multiplicity and deterministic ordering. Truncation, ambiguous
ordering, comparison budgets, authorization changes, or snapshot changes make
the trial inconclusive. Plans, variance, resource samples, and the independent
control accompany measured latency.
Application rechecks that same partition-version state under the dedicated
enrolled identity. Missing snapshot evidence or a changed snapshot blocks
application before maintenance begins. Setup grants use the access-control
service's explicit database, table and materialized-view resource scopes;
select remains a column resource, while creation and maintenance use their
engine-defined resource levels.

> The resource-group and refresh-policy trials below were designed for the
> StarRocks engine. The LakeSpace gateway has no resource groups and no
> materialized-view refresh policies, so those candidate kinds are refused
> before any SQL is written (see above).

Resource-group trials create a disposable group and select it explicitly on the
replay connection. The engine-required classifier matches only `0.0.0.0/32`,
which cannot be a TCP client's source address. The trial copies inspectable CPU,
memory, concurrency and large-query limits from the enrolled sandbox group;
proposed limits cannot exceed that budget. Unavailable CPU limits, exclusive CPU
reservations and alternate warehouses block the trial. Durable ownership and
cleanup checks include the engine group ID, properties and classifiers, so a
replaced or externally modified group is not dropped. The original group is
not altered. Trials require the enrolled sandbox baseline to have the same
inspectable limits as the target production group. Otherwise the trial blocks
rather than attributing a gain to a different baseline. The experiment binds both
engine group identities, properties and classifiers; changing either group
invalidates application before an action intent or DDL. Production resource-group
changes still require exact approval.

Refresh-policy trials clone the exact owned MV's supported query and schedule
onto registered snapshot tables, alter only the disposable clone, and bind the
original engine identity and definition to the experiment. Changed ownership
invalidates application. A redundant refresh reported as SKIPPED is ready only
when the pinned FE confirms a valid rewrite, zero errors, freshness at or after
the last successful refresh, and compatible base-table versions. Missing fields
leave freshness unproven. Refresh trials retain the same scoped policy
acceptance gate as MV creation.

GOVERNED is the initial mode. Bounded enrolled basic statistics maintenance can
be AUTO after a passing trial. Explicitly enrolled native feedback follows the
same constraints. Histograms, MVs, refresh policies, plan baselines, resource
groups and supported additional indexes require approval. Partition, sort key,
bucketing and application SQL changes are recommendations. Destructive data or
schema operations, security-policy changes and ACCOUNTADMIN modifications are
prohibited. OBSERVE stops execution; AUTONOMOUS retains the action risk matrix.

Approval binds the candidate version, targets, evidence digest, experiment
result, enrollment version, and policy version. A new experiment increments the
candidate version. Changed evidence or expired approval cannot authorize apply.
The experiment also records the digest of the production action statements.
Apply recompiles from the bound sample; a different definition, including a
compiler change between deployments, clears approval and blocks maintenance.
MV acceptance additionally requires actual rewrite, freshness, equivalence and
an exact, unexpired `policy_acceptance` record for the gateway's row access and
masking policies. MV definitions retain unprojected grouping keys so row access
policies can evaluate filters;
the workload projection stays unchanged. Rewrites that change result metadata
fail typed comparison even when cell values match.

Post-apply verification waits for a complete 30-minute window with target and
control samples after SQL completes and the object is ready. The action records
both intent start and application completion. The before window ends at intent
start; execution during application is excluded from latency, plans and profiles.
A missing or ambiguous completion timestamp blocks verification rather than
guessing a window boundary. SUCCESS requires matching production plans/resource evidence,
the configured P95 gain, and a decrease in mean latency exceeding a sampling
uncertainty margin. That margin uses 1.96 standard errors and an upper bound
on sample variance from each histogram bucket's interval. It estimates variation
in the observed workload; it does not establish causality. An apparent percentile
gain unsupported by that comparison stays INCONCLUSIVE. Outcomes retain the
comparison, controls and explicit observational provenance.
MV success additionally requires a current exact MV scan, a ready object and
the unchanged owned-object binding. A candidate name mentioned elsewhere in
EXPLAIN cannot establish a rewrite.

Statistics refresh has no claimed rollback. MV/index/plan-baseline compensation requires an
Autopilot-owned object with an unchanged engine identity and definition.
Sandbox cleanup persists its intent and verifies absence after removal. Crash
recovery revalidates enrollment, original access and ownership; unknown creation
or DROP outcomes never trigger an unverified retry.

## API and monitoring

`/api/v1/query-autopilot` exposes overview, bounded collection/detail reads,
policy and enrollment configuration, and candidate mutations. Administrative
monitoring roles can read across users. Policy, enrollment, approval and apply
require active ACCOUNTADMIN; the engine must still authorize target access.
Mutation requests include candidate version and an idempotency key and return
a durable operation ID.

Suggestion reads (`GET /opportunities`, `GET /opportunities/{id}`) accept a
repeated `state` filter (candidate states) and carry, per suggestion, a
`family` summary from its family record (`digest([family_id, cohort_id])`:
canonical text exactly as `/families` returns it, the baseline run count,
median and p95 of successful runs, the baseline window and last observation),
`experiment_result` (status and measured improvement, only when the bound
experiment measured one) and `sent`. The overview adds `opportunity_states`,
counts per state, so a client groups suggestions without reading every page.
The gateway's workload classification (`AnalyzeAutopilotQuery`) returns the
family id, the tables and `canonical`: the query the family id hashes, with
aliases made canonical and every literal replaced by a typed placeholder
(`?number`, `?string`, `?boolean`, `?null`), so no value the caller wrote is
stored. Families recorded before this field have no canonical text. No record holds per-query CPU time, storage or scanned bytes, and the API
does not derive them.

`POST /opportunities/{id}/send` (active ACCOUNTADMIN, candidate version and
idempotency key) sends an open suggestion to the principal it runs as. Metadata
0138 (`query_autopilot_handoffs`) records it once per suggestion: the insert
names the suggestion and version only, a trigger fills the recipient from the
suggestion's scope and the sender's stamp, forced RLS admits inserts by an
active ACCOUNTADMIN and reads by the recipient or an ACCOUNTADMIN, and the
send is audited in the same transaction (`SEND_TO_OWNER`). The recipient's
notification feed derives an `autopilot` item from it.

`/monitoring/autopilot` provides Overview, Families, Regressions, Opportunities,
Experiments and Activity. Query cache keys include the current principal, role,
and security-context version. The detail view distinguishes measured outcomes
from estimates, exposes evidence availability and priority contributions, and
shows structured before/after plan changes and stale approval reasons.

See [the runbook](30-query-autopilot.md) and
[the engineering report](reports/query-autopilot-engineering.md) for commands
and acceptance limitations.
