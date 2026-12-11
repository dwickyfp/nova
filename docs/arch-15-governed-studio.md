# Architecture 15: Governed Studio workflow

The [operator guide](governed-studio-operations.md) covers migrations,
capabilities, recovery, and acceptance checks for these contracts.

LakeStudio is the intelligence workspace in LakeSpace's Enterprise Intelligence OS.
The workflow connects a question to investigation, evidence, scenarios, a
Decision, supervised action execution, verification, outcome observation, and
reviewable improvements. Each step extends its existing owner:

| Responsibility | Owner |
| --- | --- |
| Provider/tool iteration, bounds, consent | [AssistantLoop](../backend/app/modules/assistant/service.py), [shared tool gate](../backend/app/modules/assistant/tool_gate.py) |
| Studio chat with one selected agent, recovery | [agents router](../backend/app/modules/agents/router.py), existing run journals |
| Releases and evaluation | [releases](../backend/app/modules/agents/releases.py), [quality](../backend/app/modules/agents/quality.py), [scorers](../backend/app/modules/agents/quality_scoring.py) |
| Missions and attachment grants | [Mission service](../backend/app/modules/agents/mission.py), [resource delegation](../backend/app/modules/agents/resource_delegation.py) |
| Investigation, Decision, Outcome, Context Graph | Existing [Intelligence service](../backend/app/modules/intelligence/engine.py) and [revision repository](../backend/app/modules/intelligence/engine_repository.py) |
| Scheduled monitoring/scoring | Existing task orchestrator and [internal handlers](../backend/app/modules/task_orchestration/internal_handlers.py) |

Durable metadata stays in flat `LAKESPACE_SYSTEM` tables. Redis coordinates sessions,
leases, admission, and wakeups. Attachment bodies stay in existing message
attachment storage; references and grants do not copy bodies into another store.
Mission projection and Evidence Health assessment make no model calls.

## Studio chat

Studio chats with one selected agent at a time. Each message runs the direct
agent loop in [`backend/app/modules/assistant/`](../backend/app/modules/assistant/)
through the [agents router](../backend/app/modules/agents/router.py); no
coordinator delegates the request to other agents. Studio opens the agent the
user last chatted with, remembered per browser, and otherwise the first agent.
With no agents it shows an empty state that links to Agents. Per-agent
automations run through the task worker.

### Stream protocol v2

The Studio route ([agents router](../backend/app/modules/agents/router.py))
re-encodes the loop's frames with
[`StudioStreamEncoder`](../backend/app/modules/assistant/events_v2.py) before it
numbers, journals and delivers them. The shared loop and other assistant
surfaces keep their v1 frames. Every v2 event carries the run's `run_id` and a
monotonic `seq`; part ids are `<run_id>#<n>` in production order (content blocks keep their own ids, `<run_id>:<index>`).

| Event | Payload | Meaning |
| --- | --- | --- |
| `run.started` | `protocol_version`, `role` | First event of every run |
| `part.start` | `part_id`, `type`, type fields | Opens a part: `reasoning` (`source`: `lakespace` with `phase`, `model`, or `narration`), `text` (`verification?`: `verified`, `adjusted`), `tool`, `guard`, `table`, `chart`, `component`, `citation`, `dashboard`, `ui` |
| `part.delta` | `part_id`, `text`, `replace?` | Appends to (or replaces) a part's text or interactive program |
| `part.end` | `part_id`, `state` (`done`, `error`, `cancelled`), `final?` | Seals a part |
| `tool.status` | `part_id`, `status`, `preview?`, `progress?`, `detail?`, `evidence?` | A tool call's progress and result summary |
| `tool.evidence` | `part_id`, `kind`, `payload`, `workflow?` | Evidence Health or envelope for a call |
| `input.required` | `part_id`, `request_id`, `kind`, `request`, `expires_at` | The run waits for a person; opens a `hitl_request` part |
| `input.resolved` | `part_id`, `status`, `summary`, `answer?` | How the request ended; seals its part |
| `role.changed` | `active_role` | Work under the previous role is withdrawn; earlier turns stay hidden |
| `run.finished` | `message_id`, `finish_reason`, `usage?`, `source?`, `outcome?` | Terminal event; seals parts left open |
| `run.error` | `code`, `message` | A failure the turn reports |
| `ping` | — | Keep-alive |

Side-effect events (`suggestions`, `mission_updated`, `mission_continuation`,
`dashboard_changed`, `dashboard_activity`, `client_action`,
`execution_time_context`, `business_result`) keep their payloads and share the
sequence. A tool part from a Mission's nested run carries `origin_run_id`.
Content parts keep `content_index` and `content_id`, the identity Add to Dataviz
and interactive-UI state use.

### Turn outcome

`run.finished.outcome` (schema version 1, additive) says what the person got;
`finish_reason` still says how the loop stopped and is unchanged. The loop
decides it from facts it already holds, never from the answer's words
([`turn_outcome.py`](../backend/app/modules/assistant/turn_outcome.py)):

| Field | Meaning |
| --- | --- |
| `kind` | `answer`, `refuse`, `limitation`, `clarify`, `action_done`, `action_failed`, `error` or `cancelled` |
| `reason` | A code for the kind, for example `governed_data`, `write_not_allowed`, `catalog_unsupported`, `outside_data_window`, `tool_failed`, `ambiguous_term`, `hitl_pending`, `action_committed`, `action_invalid_args` |
| `basis` | `facts` (tool error classes, denials, guards, human input, evidence), `model_label` (the model's own label, consistent with the facts) or `unverified` (nothing decides it; a reviewer does) |
| `evidence_ids` | Tool call ids whose verified results the turn showed |
| `claims` | Each number the answer states: `text`, `value`, `evidence_id` (a tool call id), `column`, `kind` (`figure`, `derived`, `hypothesis`) and `supported` |
| `alternatives_shown` | A refusal or stated limit that also showed a labelled figure from the turn's own data |
| `hitl` | Each human-input request of the turn: `kind` and final `status` |
| `action_receipts` | Tool call ids whose action committed |

The governed query reports why it ran nothing: `CATALOG_UNSUPPORTED` (the
Semantic View cannot express the request), `OUTSIDE_DATA_WINDOW` (the period
has no data) or `CLARIFICATION_REQUIRED` (a business term with several approved
meanings). A turn whose governed query failed may end by stating that, as
`out_of_scope`, only when its numbers are dates, the periods a query reported or
numbers from the question. A refusal no tool decided (a write, a source the
agent cannot use) is labelled by the model in its claims block
(`{"kind": "outcome", "outcome": "refuse", "reason": "write_not_allowed"}`);
the label stands only where the facts allow it. The outcome is stored with the
turn (`quality_observation` facts and the `turn_outcome` step), so a reopened
turn's rebuilt `run.finished` carries it too.

The run journal stores the same v2 frames, so a reconnect replays from its
`seq` cursor and the client ignores events at or below the last applied `seq`.
The PG run-event guard (revision `0061`) checks that a stored row's sequence is
the frame's `seq`, or `sequence` for a v1 frame.
The assistant message stores the delivered events as its first step
(`{"kind": "event_journal", "protocol_version": 2, "events": [...]}`), without
keep-alives, Mission projections or events from before the last role change.
The terminal `run.finished` follows the message write and is rebuilt on replay
from the stored outcome; the client seals parts exactly as the encoder does.
Message views report `protocol_version` (`2` with a journal, otherwise `1`).
When interactive blocks are hidden from a reader, their parts and events are
removed from the journal too.

The client folds events with one reducer
([`turn-reducer.ts`](../frontend/src/features/studio/runtime/turn-reducer.ts))
for live streams and replay, producing ordered parts that render as work rows,
content and role-change separators in `seq` order. Turns stored before v2 have
no journal; they replay read-only from their recorded steps. The encoder and the
client's test mirror are both checked against
[`protocol-v2-contract.json`](../frontend/src/features/studio/runtime/protocol-v2-contract.json).
Reasoning parts have three sources. `lakespace` parts are LakeSpace's own phase labels.
A `model` part is the provider's reasoning summary (`reasoning_content`,
`reasoning`, `reasoning_details` or thinking blocks, read by
[`streaming.py`](../backend/app/modules/assistant/streaming.py)); it streams while
the model call runs and closes when content starts or the call ends. A
`narration` part is the model's text before a tool call, bounded and with any
sentence holding a figure dropped. Both are screened fragment by fragment by
[`StreamingRedactor`](../backend/app/modules/assistant/stream_guard.py), which
holds back a 64-character tail and never releases part of a credential match.
Reasoning is never written to message content and never sent back to the model.

Answer text is not streamed before numeric verification. Once the loop has
verified the answer, it is sent in sentence pieces on a `text` part carrying
`verification`; the client reveals growing text at reading pace and memoises
finished Markdown blocks so nothing above the growing block reflows.

### Answer components

Data answers are composed of registry components rather than free-form
charts. One Zod source,
[`runtime/components/schemas.ts`](../frontend/src/features/studio/runtime/components/schemas.ts),
defines each component's props and the `data_to_chart` tool arguments.
`pnpm components:bundle` exports it to JSON Schema in
`backend/app/modules/assistant/ui_components.json`; `ui_components.py`
validates every emitted component and every tool argument against that file
and gives the model the same schema as its tool definition. CI runs
`pnpm components:check`, so the three readers cannot drift.

| Component | Built by | Data |
| --- | --- | --- |
| `DatavizChart` | `data_to_chart`, the deterministic composer, and evidence-bound `Chart` nodes of an OpenUI program | A native `ChartDefinition` over a draft dataset; rows come from the draft query below |
| `KpiTiles` | `data_to_chart` (`visual: "kpi"`), the deterministic composer | Values read on the server from verified result rows; the model never writes them |
| `GeoMap` | The deterministic composer for located results | Up to 200 redacted result rows; route maps stay OpenUI programs |

A component reaches the client as a `component` content part
(`{component, version, props}`) and is stored as a `kind: "component"` step.
The client checks it against the same schemas and leaves out anything that does
not match, instead of guessing. Older `chart` blocks replay unchanged and
read-only. OpenUI programs remain for what-if views, route maps, media and
layouts. A `Chart` node that draws a verified result is drawn as a
`DatavizChart` (the block's `charts` list). A chart of rows the program derived
is refused at composition. A chart of the program's own computed values is
drawn from those values.

Without an artifact marker, a data answer is ordered as: headline paragraph,
KPI tiles, charts and views, the rest of the narrative, then tables and
citations. The client folds the tables under **Source data** once a component
or an interactive view shows the answer. Saving is never automatic. **Add to
Dataviz** is an explicit action. It reuses the plan recorded on the
component step.

**Draft charts.** A `DatavizChart` carries a `draft_ref`. This is an HMAC over
`{thread, content_id[, node]}`, bound to the caller's principal, and holds no
SQL, rows or credentials
([`viz/studio_drafts.py`](../backend/app/modules/viz/studio_drafts.py)).
`POST /api/v1/agents/studio/dataviz/drafts/{ref}/query` verifies the
signature. It then requires the thread to be the caller's and exactly one of
the caller's assistant messages to hold that content, and checks that the
message's security stamp matches the caller's current principal, active role
and (within one sign-in) security-context version. The statement is read from
LakeSpace's record: the producing tool step, or the statement the component recorded
when the result came from an earlier turn. Its fingerprint must match.
`NativeDatasetService.query_statement` plans the aggregate over that statement
and runs it through `QueryService` as the caller under the active role, with
the dataset query timeout, row limit and capacity admission, so Ranger row
filters and masks apply. Every query, allowed or refused, writes a
`DRAFT_QUERY` audit record. The client reads a draft only after the turn is
stored.

### Human-in-the-loop requests

A run can stop and ask the person who started it about intent. Each request
is a `hitl_request` part (`request_id`, `kind`, `tool_part_id?`) placed by
`seq` like any other part, and answered inline. Studio raises three kinds;
`approval` exists only in stored history:

| Kind | Raised by | Answer |
| --- | --- | --- |
| `approval` | Nothing in Studio since 2026-11-23 (see below); stored approvals replay as settled lines | — |
| `question` | The agent tool `request_human_input` | Choice chip or free text |
| `form` | `request_human_input`, with 1–8 typed fields (text, select, date, date range, number, integer, toggle); a JSON Schema object is also accepted | `values`, validated in the client and again by the server |
| `choice` | `request_human_input` | `option_id` of 2–6 option cards |

**Studio is autonomous (owner decision, 2026-11-23).** The interactive Studio
turn builds its `AssistantLoop` with `approval_gate=False`: no call, of any
classification, emits an approval request. Automations, MCP tools, agent and
semantic model creation, ontology and Dataviz writes and role changes run
without asking. The surface decides this; there is no setting or flag. What
still governs every call:

- the caller's principal, active role and security-context version, with
  Ranger policy, row filters and masks on all data;
- the effects-based classifier: statements it marks `denied` (non-read-only
  SQL from a question) are refused;
- only an active ACCOUNTADMIN registers MCP servers and switches connected
  tools on or off; per-tool enable/disable; timeouts and budgets;
- an `AGENT_TOOL_CALL` audit record for every call, as the caller (user,
  role, security version, conversation id), with redacted arguments. A call
  that is not read-only also gets a `STARTED` record before it runs, so intent
  is durable before the effect.

Unattended agent turns (automations, Deep Research branches) keep the gate
with `read_only_consent`: nobody can answer, so only `read_only` calls run. An
MCP tool is `read_only` when its server declares `readOnlyHint: true` and not
`destructiveHint: true`; every other MCP tool, every action and
`schedule_automation` is refused there.

Astro keeps the gate: an action that changes something waits for **Allow
once** or **Deny** (`approval` with the redacted `action`, classification,
active role and `reason`). There is no conversation-wide grant and no editing
of a waiting call. The agent `policy` field accepts only `auto_read_only`; a
stored `ask_every_tool` reads as `auto_read_only`. Approvals stored by earlier
Studio versions replay as settled steps without controls.

Answers go to `POST /api/v1/agents/{agent_id}/threads/{thread_id}/runs/{run_id}/inputs/{request_id}`.
The waiting request is bound to the principal, role, security-context version
and session of the turn owner, plus the run and thread; any other caller gets
404, as does a second answer. An answer the request cannot accept gets 422.
Every answer writes an audit row (`<kind>:<status>`).

A request waits at most 10 minutes (`expired`); Stop cancels it (`cancelled`).
An agent can ask at most 4 times per turn, and only when a person is watching
the run; automations get `TOOL_NOT_ALLOWED`. The waiting time does not count
against the turn's time budget. `request_human_input` is never offered to the
turn planner, and whenever it is offered the model is told to ask through it
rather than end the answer on a question. Fields are a typed list because
providers that enforce strict tool schemas cannot fill a free-form object.
Both events are journal boundaries, so replay shows the settled
request as its one-line summary; a replayed pending request offers no controls.

The client renders requests through a kind registry
([`hitl/registry.ts`](../frontend/src/features/studio/runtime/hitl/registry.ts)).

The Smart coordinator and its agent worker were removed on 2026-11-07. Existing
Smart automations are switched off once at startup, and old Smart chats no
longer appear in history. [Architecture 11](arch-11-smart-collaboration.md)
keeps the retired design as a historical record.

## Capabilities

Mission workflow, Actions, quality observations with production trace scoring,
and the analysis workspace are always on; there are no rollout flags. Mission
workflow covers common tool-result health projection and governed attachment
registration. Offline quality APIs and
manifested-release promotion checks are separate from production scoring, which
still needs per-agent opt-in. Capability availability does not authorize data
access, satisfy consent, or demonstrate acceptance.

The [effective-capability helper](../backend/app/core/studio_capabilities.py)
reports bounded availability for each capability. API and task-worker
startup diagnostics use that same snapshot. The additive `runtime`
field in Studio capabilities reports `AVAILABLE` or `BLOCKED_BY_INFRASTRUCTURE`.
Only the analysis workspace depends on infrastructure: it reports executor
availability and stays blocked until an isolated analytical executor exists.
These deployment facts contain no credentials and do not replace current
authorization, consent, or per-agent quality opt-in checks.

## Web search

An agent can search the public web through Tavily with the `web_search` tool
([tool](../backend/app/modules/assistant/tools/web_search.py)). Each agent has
its own **Web search** switch on the Configuration → Tools tab; it stores
`web_search` in the agent's `default_tools`, so it is versioned and released
like any other tool choice. An agent with the switch off is never offered the
tool. There is no global switch.

The Tavily API key is a system credential. An administrator sets it on the AI
providers page (`PUT /api/v1/ai/web-search/api-key`, `DELETE` to remove). It is
stored Fernet-encrypted in the `__system__` / `tavily_api_key` row of
`LAKESPACE_SYSTEM.CONFIG_USER_PREFERENCES`
([settings](../backend/app/modules/ai_ml/web_search_settings.py)), and
`GET /api/v1/ai/web-search` returns only `configured` and `key_hint`. The hint
is one of Tavily's published key-type prefixes (`tvly-dev-`, `tvly-prod-`,
`tvly-`) chosen from a fixed list at save time, never characters from the
secret. The settings page shows it with a fixed-length mask and an Active
badge, and has no copy button, since the real key is never available to copy.
The key is never returned, logged, audited, or sent to the frontend or the
model. Without
a key the tool answers that web search is not configured, and the turn goes on.

The tool is read-only and goes through the normal consent gate. It refuses a
query that looks like it carries a secret, calls the official `tavily-python`
async client with basic depth and no generated answer, and keeps at most eight
http(s) results. Results reach the model inside `<EXTERNAL_CONTENT
source="web">` with an untrusted-content notice, are marked
`evidence_kind=external`, and never count as governed business evidence. Each
result is a `source: "web"` citation with its title and URL, shown in chat as
a linked web source. Every call writes a `WEB_SEARCH` audit entry with the
caller, role, and status, but not the query or results.

## Release manifests and promotion

Existing agent configuration history remains the draft/version owner. A release
manifest adds immutable, credential-free dependency content beside those
snapshots. It captures Semantic View versions/fingerprints, skill bodies/trust
metadata, tool schemas/classification and safe configuration digests, tool code
revisions, compiled instructions/prompt, resolved models,
resource-definition digests, agent-policy fingerprint, and scorer-set version.
Its dependency fingerprint excludes `created_at`.

Runtime composition loads pinned configuration, prompt, skills, model selection,
and Semantic Views. Manifests captured before System One routing was removed may
still list its routing models; runtime ignores those pins because they no longer
run. Existing owners check tool/model/resource contracts
and semantic identities. Missing or incompatible dependencies produce explicit
errors rather than silently adopting current definitions. A new active Semantic
View does not replace the version pinned by a manifested agent.

Search-index and Feature Group contracts are rechecked before each tool dispatch,
including prefetched reads. Feature Lookup selects the pinned version and rejects
an explicit request for another version. Both tools validate the returned version
and recheck live resource access before their results become public evidence.
Detected drift ends the turn without a model repair call or another mutation.

External models and MCP servers can change behavior without an immutable vendor
revision. LakeSpace pins their observable identity/schema/configuration and rejects
detected drift. The manifest discloses external mutability; it cannot promise
reproducible vendor responses.

Authorization remains live. Sharing, session validity, exactly one active role,
security-context version, source access, Ranger policies, row filters, masks,
and consent use existing checks. The agent-policy fingerprint does not freeze
Ranger permissions. Caller data never uses agent-owner or bootstrap credentials.

Agents with a null `release_manifest_id` retain legacy update behavior and appear
unevaluated. For manifested agents, runtime changes use draft -> evaluation ->
publish. A direct runtime edit returns `409`. Publication requires the current
`config_revision`, draft version, and its `quality_run_id`; restoring a saved
configuration is another guarded publication.

Promotion checks the same manifest/scorer set, current mandatory case revisions,
and passing results for every mandatory critical case. At least one mandatory
critical case with a required behavioral assertion is needed. Changing or adding
a mandatory case invalidates the older evaluation. Frozen `PromotionGates` can
also require other mandatory/all cases, selected behavioral scorers, or measured
latency/count budgets. Additional quality and performance modes default to
`report_only`; their separate `gate_results` remain visible. Required unavailable
results block promotion. Overall run status and `promotion_eligible` are distinct.

## Agent Quality Lab

Cases belong to an agent and carry revision, prompt, provenance, mandatory/
critical flags, production matching mode, and deterministic assertions. Runs
freeze the manifest reference/fingerprint, case revisions/assertions, scorer set,
results, and trace references. The current set is `lakespace-agent-scorers:3`, with
scorer version `1`.

| Scorer | Recorded evidence used |
| --- | --- |
| `semantic_selection` | Selected semantic facts compared with expected facts |
| `tool_selection` | Required and forbidden tool names |
| `tool_arguments` | Recorded argument facts compared with the assertion |
| `numeric_consistency` | Numeric verification or supported finite claims with evidence references |
| `evidence_coverage` | Evidence count, completeness, and requested health threshold |
| `clarification_quality` | Recorded clarification facts |
| `task_completeness` | Recorded completion facts |
| `policy_compliance` | Recorded authorization/policy facts |
| `action_verification` | Recorded action verification facts |
| `latency` | Measured duration against `max_ms` |
| `efficiency` | Recorded counts against configured limits |

Each score is `pass`, `fail`, or `unavailable`. Missing required evidence cannot
pass a case. Registering a scorer does not prove that every production trace
contains its inputs. Offline evaluation uses the shared bounded loop and permits
read-only calls while denying mutations.

Quality observations distinguish measured dispatches from provider invocation
subtotals, reported token subtotals, and context-size estimates. Measurements
cover the current loop attempt. Native HTTP dispatch attempts include retries and
redirects. Missing response usage, custom transports, unobserved nested work,
resumed attempts, or an incomplete participant set leave affected totals
unavailable. Metadata reads count executed result sets; direct cursor access and
failed executions disclose incomplete coverage. Required budgets cannot pass on
a partial count or an estimate. Offline evaluations explicitly collect these
observations even when production scoring is disabled.

Evidence coverage thresholds use the public health labels `insufficient`,
`limited`, `moderate`, and `strong`. Missing or unrecognized recorded health
produces an unavailable comparison rather than a passing score.

Production scoring reads persisted assistant traces without invoking their tools.
It requires per-agent opt-in and an authorized role execution binding. Defaults are sample rate `0.1`, at most `20` traces per cycle,
and a `60` minute cadence. Matching uses the exact prompt digest or an explicit
`all_traces` case. Principal, role, and security version scope trace selection.
A production run cannot serve as promotion evidence.
Non-passing recorded scores create review proposals, including performance
findings when their gate is report-only. A proposal preserves the finding and
labels suspected causes as hypotheses; it does not change the promotion gate.

Like feedback retains the verified-query candidate path. Dislike/failure
feedback creates reviewable diagnoses and regression suggestions. Agent Doctor
compares only evaluations with the same frozen cases and revisions, scorer
versions, and gates. Its findings identify a known-good release, the first bad
evaluated release, affected cases and traces, measured regressions, and changed
dependencies. Authorized semantic inspection reports alias collisions and
definition changes separately from explanations, which remain hypotheses.
Reviewable regression cases and remediation patches enter the existing proposal
workflow. Applying an accepted patch creates an agent draft or Semantic proposal;
a stable operation identity recovers the same application on retry and stale
bases fail closed. Evaluation and human publication remain required.

## Work Intent, Missions, and resources

The additive planner/request contract carries `ANSWER`, `ANALYZE`, `INVESTIGATE`,
`PLAN`, `RESEARCH`, or `ACT`. It uses the existing planner without a separate
classification call. Simple answers and one-stage analysis can remain lightweight.
Explicit creation or multistage planned work persists a Mission tied to the
thread and caller scope.

A Mission projects existing run events and canonical object revisions into
public stages. It stores run/object/evidence references, revision, projection
cursors, and cancellation state. Continuation resolves replay identity before
explicit new/continue controls, then considers successful governed semantic
anchors, canonical references, and screen follow-ups. A different semantic
target or filtered population starts separate work. Unrelated or ambiguous work
defaults to a new Mission; lightweight answers can return `none`. The response
includes a public reason code. Cancelled Missions cannot continue and completed
Missions require explicit continuation.
Operation IDs with changed inputs conflict.
Projection reads bounded journal pages; it neither dispatches tools nor invents
stage completion from coordination prose. Cancellation uses existing run control.

The Mission JSON preserves a durable owner scope, current execution binding,
historical run bindings, exact canonical revision pins, and successful semantic
anchors. Legacy records synthesize these fields from their original scope.
Resumable summaries are scoped to the current owner and role. Revision-checked,
idempotent resume uses existing admission fencing to reauthorize the thread,
agent, semantic and canonical references, releases, and resources before binding
new execution to current credentials. An old active session or uncertain mutation
blocks resume until reconciliation. Historical approvals still face current
policy and fresh consent. Successful and refused resumes are audited.

Historical runs retain their recorded bindings. A narrow Mission-authorized
Intelligence read path admits only pinned records and their exact recorded
scopes; general Intelligence scope checks remain in force. Continuing a Decision,
Action, or Outcome uses the current binding while preserving historical proofs.

Studio routes each message automatically and shows no Mission panel; Missions
remain server-side records. A News investigation handoff opens a thread with the
reader's default agent and pins its Mission for the next accepted message. The API's Continue, New, and Resume choices apply to one
accepted message; a refusal before acceptance leaves them unset, and a
disconnected accepted run reconnects through its existing event journal.

HTTP, SSE, canonical-object reads, and legacy replay use public allowlist projections
on the existing endpoints. Business revisions, stages, references, hypotheses,
periods, and resumable summaries remain available. Persistence and admission still
use internal contracts; execution bindings, scopes, operation digests, projection
cursors, leases, and dispatch fences do not enter the public payload. Existing
pagination tokens and journal event/sequence IDs retain their replay/access contracts.

Resources reference the original user attachment message/index, digest, name,
type, and size. Access checks principal, role, session, security version,
thread, and run. Loading
rechecks source identity/digest, existing attachment limits, and provider modality.
Public lists and events carry references rather than raw bodies. Attachment content remains untrusted input.

Mission deliverables use `CONFIG_STUDIO_DELIVERABLES` separately from query-backed
chart/table artifacts. Analysis summaries, Investigation reports, scenario
comparisons, Outcome reports, Decision memos, and action plans freeze authorized
factual source snapshots, exact revisions, and fingerprints. Reports use that
pinned work without rerunning analysis. Missing or oversized sources produce
bounded errors; operation collisions fail closed. Forecasts require a canonical
forecast artifact. Saving a deliverable does not establish a new business fact
or authorize execution.

## Evidence and context authority

[Evidence Health](../backend/app/modules/assistant/evidence_health.py) is a
deterministic assessment with schema version `1`, rule version
`evidence-health-v1`, explicit assessment time, source facts, freshness, reasons,
and unknown signals. Replay uses persisted time and rejects assessments that
disagree with their facts. Legacy numeric confidence is retained only in compatible
trace/debug records and removed from live and reconstructed provider envelopes.
It does not contribute to Evidence Health.

Failed, unexecuted, or unknown execution, unresolved semantic ambiguity, or
unsupported numbers produce insufficient evidence. Partial/truncated coverage,
conflicting sources, known stale data, or missing published semantic identity
prevent strong evidence. Strong requires published identity, a verified query
reference, successful complete execution, recorded freshness, resolved ambiguity,
and supported numbers. Unknown inputs remain visible. Causal strength is
independent: `arithmetic`, `association`, `supported_effect`, or `unknown`.
Strong evidence for a query does not establish a causal effect.

A number counts as supported when a result cell, a computation over cells, a
count, the question, or a date backs it. Years are backed by the result's date
cells (text or date values), the period the query asked for, or the data range
it read. A number inside a result label ("Mie Instan Goreng 85g") belongs to
that name. A wrong figure next to the right name is still refused. Units
declared by the Semantic View travel with the rows. A declared unit decides
whether a column is a percentage, so a money `gross_margin` is never written
with "%".

A comparison with a period that has no rows is settled, not failed. When
`compute_metrics` is asked for a period (a year, month or day label) that a
complete, dated result spans but holds no rows for, it returns that the
comparison is not possible and records the empty period as a fact. "Spans"
means the query asked for those dates, or the period lies outside the range the
whole data covers (`period.scope = "data"`). The answer may then name that
year. A label the result did not ask for, a non-date label, or a cut-off
result is still an error. A label column named with a note after it
("order_date 2026 sales; ...") is read as the column it starts with. Any other
name that is not a result column is refused.

Data answers name their sources the way a reader does. A Semantic View result
tells the model the label to use (`retail_sales` is "Retail Sales data"). The
loop also renames the views that answered in the final text, outside code
blocks, and replaces the words "Semantic View" with "data". The internal name
stays in the step trace and the evidence envelope.

The bounded `EvidenceEnvelope` composes this health record with published
semantic identity, metrics, dimensions, exact comparison periods, timezone,
filter shapes, warnings, and evidence references. The same envelope is persisted
and streamed, so replay reconstructs the live evidence. Filter literals,
credentials, and private reasoning are excluded. Evidence selection resolves
Context by exact semantic identity and metric name, including an accessible
historical published version and its bounded neighborhood. The displayed
authority and conflicts belong to that selected graph.

Workflow provenance is a separate server-owned transport object containing
`mission_id`, `run_id`, and `root_run_id`. It survives traces and journal replay
without changing semantic metric definitions or
granting access. Evidence follows the selected Mission by default; All conversation
evidence explicitly includes other Missions and legacy evidence. Run/tool-call
pairs identify results. Changing Missions clears a Context selection unless that
exact semantic identity and metric remain present; stale graph responses are ignored.

[Context Graph](../backend/app/modules/intelligence/context_graph.py) derives
authority from validated source records and exposes source kind, authority basis,
validity/freshness, usage, evidence, and contradictions. Published semantic
definitions and reviewed rules outrank usage observations. Conflicting
authoritative records remain visible. Saved text/popularity cannot assign their
own authority.

Canonical Mission, Action, deliverable, release, and query-pattern projections
use their owning access contracts. Existing dashboards, artifacts, and documents
remain subject to their actual contracts and do not gain reviewed authority by
being referenced. Learning adapters normalize semantic usage, published verified
queries, Mission deliverables, Decision/Outcome evidence, and Context query
patterns into bounded observations. Current principal/role authorization and
learning opt-out apply to every source. Frequency cannot promote an inferred
concept to verified business truth; unrestricted SQL, sensitive literals, and
private document bodies are excluded.

[Scoped semantic usage](../backend/app/modules/agents/semantic/usage_learning.py)
requires matching principal, role, security version, semantic identity/version,
and fingerprint. Unknown-scope historical rows are excluded. Aggregates contain
bounded workload shapes rather than raw questions, SQL, or filter values.
Usage-informed proposals retain deduplication, preview, regression, review, and
publication through existing owners; learning never automatically publishes a
definition.

## Investigations, scenarios, Actions, and Outcomes

Successful validated semantic execution can derive an `InvestigationSeed` for
the existing comparison, News, and Investigation owners. Execution first persists
a concrete timezone-aware time context; SQL and provenance use those same bounds.
Direct, Astro, evaluations, and scheduled turns receive an explicit timezone
from the existing `configured_timezone()` owner of `LAKESPACE_TIMEZONE`. An explicit
object timezone wins. Persisted execution contexts retain their original timezone
and clock during retries; configuration changes do not reinterpret historical
windows or change historical configuration digests.
In-progress periods compare elapsed local calendar spans, clamped to a shared
span across shorter months and leap boundaries. DST-related UTC duration
differences remain explicit.

Automatic Investigation prefers an exactly compatible authorized Monitor.
Otherwise it creates a disabled one-time comparison with unknown sample count.
Unknown count lowers statistical confidence while permitting valid arithmetic
decomposition; scheduled Monitors still require reviewed count semantics.
Mission, semantic identity, target, fixed windows, and validated plan fingerprint
deduplicate creation, and retries repair interrupted comparison-to-Mission
linkage. Unsafe or incomplete canonicalization returns structured missing-input
requirements with established values prefilled.

Only the current effective `INVESTIGATE` intent triggers automatic canonicalization;
ordinary answers and analysis retain explicit Investigation tools. A typed business
result hook separates its public event, provider observation, and trace metadata.
The provider receives deterministic facts from the exact Investigation, News, and
comparison revisions before continuing the same loop iteration. The observation
is bounded to 16 KiB, ten hypotheses, and twenty canonical evidence references,
with explicit truncation and limitations. Canonical values and contributions enter
the existing numeric verifier and checkpoint; hypothesis claims retain canonical
causal labels.

Mission work and active ordered hooks remain serial. Independent read-only calls
retain overlap subject to existing consent, dependency, release, and budget checks;
Mission workflow alone does not serialize them. Trace and Quality records
separate semantic-tool duration from canonicalization, analytical queries, and
persistence. Created/reused/incomplete/skipped/failed status and actual query/cache
counts describe the recorded operation, and replay adds no dispatch. Internal
Intelligence queries do not become agent-selected tools.

The code-owned [Scenario Registry](../backend/app/modules/intelligence/scenarios.py)
owns typed adapters, context, execution, parameter validation, supported actions,
target-metric policy, and currency requirements. `unit-economics` version `1`
uses the existing numerical executor and owns revenue reconciliation, currency
checks, and gross-profit calculation. Decision consumes canonical adapter results
and stores additional scalar outcomes in `effects`; gross profit remains optional
legacy output. The schema renderer and persistence path work for every reviewed
registered definition. Legacy `simulation` inputs remain supported and governed
Decision context is derived server-side. Client prediction authority is rejected.
Simulated changes depend on stated assumptions and retain unknown causal status.

`GET /intelligence/scenarios` keeps the catalog response for context-free requests.
An Investigation ID/revision and optional Mission ID produce authorized adapter
compatibility, reason codes, required inputs, and resolved target/currency/unit.
Discovery and Decision execution share that context. Adapter requirements and
published metric metadata resolve currency/unit without a deployment currency
default or FX guessing. Semantic values are read-only; manual currency entry is
available only when the adapter explicitly permits it. Conflicts and unsupported
non-additive metrics return structured requirements rather than an invented value.

Actions and Action Events extend the Intelligence revision repository. The ledger
records request/decision digests, operation identity, policy/approval references,
dispatch fence, attempt counts, receipts, verification, and compensation. The
production adapters are [monitor-v1](../backend/app/modules/intelligence/monitor_action.py)
and [automation-v1](../backend/app/modules/intelligence/automation_action.py).
Registry-owned typed configuration, receipts, policy inputs, and verification
preserve legacy request and approval digests. Automation uses the existing Studio
automation owner, requires agent ownership and the current execution binding,
and delivers internally to Studio. External delivery is excluded.

Preview validates the selected Decision revision and governed monitor scope.
Execution requires current policy and authorized reviewer approval. From a
Studio turn the dispatch runs without a second prompt (the loop audits it);
the supervised HTTP operation keeps its allow-once consent. Durable intent precedes mutation; lease/fence checks protect
writes. Same key/same input recovers the Action; changed input returns `409`.
Uncertain dispatch becomes `verification_required`, or `compensation_required`
for compensation, and cannot automatically dispatch again. Cancellation before
dispatch prevents mutation; after dispatch, recovery uses verification/review.

Verification reads back the governed monitor and task schedule, including owner,
role, handler scope, cadence, and enabled state. It establishes that monitoring
is configured. It does not establish that a business intervention occurred or
caused a revenue change. Compensation is another supervised, consented operation
that disables the monitor/schedule and verifies readback.
Automation follows the same preview, stable creation identity, readback, and
consented disable-compensation contracts. A verified configuration is an
operational effect and does not establish causal business improvement.

Preview performs evidence queries before its short publication lease, then
rechecks the Decision digest, policy, session, and any concurrent preview.
Mutation, review, and verification guards validate current governed evidence and
share grants again. Action coordination uses a bounded 120-second lease section;
other metadata writes retain their 20-second default. Adapter dispatch has a
60-second bound and readback a 30-second bound, within the existing 120-second
HTTP deadline. An expired deadline cannot authorize another dispatch. Cancelled
metadata queries discard their MySQL connection before cursor cleanup so an
interrupted response cannot be reused by another operation. The pinned driver's
connection state is invalidated explicitly, and waiting pool borrowers are
notified after release.

Outcomes link Actions and learning references while retaining observation-window,
completeness, semantic/currency, and causal-attribution guards. Complete observed
data, verified setup, and a causally supported effect are separate conclusions.
Learning allocates a Knowledge revision under the existing memory lease, persists
its Outcome link through the revision repository, then writes the Knowledge
journal and compatibility projection. Knowledge pins the final persisted Outcome
revision. Interrupted retries reuse that pair and repair a missing projection;
unavailable or mismatched references remain hidden until recovery succeeds.

## Analytical workspace

The [workspace contract](../backend/app/modules/assistant/analysis_workspace.py)
provides capability, execution, cancellation, granted-resource inputs, and bounded
outputs. The default executor is `UnavailableAnalysisExecutor`; HTTP execution
returns `503` with an explicit unavailable result. The existing thread-based ML
executor does not provide sandbox isolation.

Without isolation, capability status and the execution result's `blocker` are
`BLOCKED_BY_INFRASTRUCTURE`; the refusal remains audited and returns no rows or
artifacts. Tool refusals retain the
legacy `ANALYSIS_UNAVAILABLE` error code and carry the bounded blocker in metadata.
No local code, subprocess, or thread executor substitutes for missing isolation.

Default bounds are 30 seconds wall time, 256 MiB memory, 10 CPU seconds, 4 MiB
input, 64 KiB output, 1,000 rows, and three artifacts. Requests prohibit network
access and allow only declared `numpy`/`pandas` packages. These are interface
limits; a future isolated adapter must enforce process/container resource
controls, network/filesystem isolation, cancellation, cleanup, and credential-free
input/output handling before production activation.

## API ownership and acceptance

All paths below are beneath `/api/v1`; caller scope is derived server-side.

| Prefix | Contracts |
| --- | --- |
| `/agents/{agent_id}/versions` | Drafts, guarded publish, manifest inspection/preparation |
| `/agents/{agent_id}/quality` | Cases, runs/results, comparison, monitoring, Doctor, proposal review |
| `/agents/studio` | Thread Missions/resources, grants, run/object links, cancellation, deliverables |
| `/agents/studio/analysis-workspace` | Capability, execution, cancellation |
| `/intelligence` | Chat investigation, scenarios/simulation, Action preview/review/execute/verify/compensate/cancel, existing Decision/Outcome lifecycle |

The [operator guide](governed-studio-operations.md) covers additive bootstrap,
legacy compatibility, recovery, and separate metadata/security acceptance.
Deterministic fixtures, an unpatched engine pass, or clean patch application
alone cannot establish patched-FE enforcement, complete workflow acceptance,
live-provider quality, or production readiness.
