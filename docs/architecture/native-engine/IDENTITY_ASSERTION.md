# Identity assertion: LakeSpace app to the LakeSpace gateway

Status: contract agreed with Lane A (2026-11-30) for
[ADR-003](ADR-003-access-protocol-platform.md)
D3.4, roadmap wave W2. Lane C owns the signer (Python app and MySQL proxy) and
Lane A the verifier (`engine/crates/lakespace-gateway`). Nothing here is active
product behavior: StarRocks is the only engine in the product path until the
W5 cutover. This page defines what one side signs and the other side checks,
so both can be built and tested against the same rules.

## Why an assertion

After cutover the engine no longer authenticates users with engine passwords
(D3.3). The app has already signed the user in against the LakeSpace user store and
holds a LakeSpace session: principal, assigned roles, exactly one active role and a
security context version. The gateway needs that identity for each session it
opens, without receiving the user's password. The app therefore signs a
short-lived statement of the identity, and the gateway verifies it before it
opens a session.

The assertion is only for opening a gateway session. Statements then run on
the gateway's own bearer session token (#316). Under D1 the gateway's policy
engine authorizes every statement against the current grants (W3). A valid
assertion never grants a privilege.

## Format

A compact JWS (RFC 7515) signed with Ed25519 (`alg: EdDSA`, RFC 8037):

```text
base64url(header) "." base64url(claims) "." base64url(signature)
```

Header:

| Field | Value |
|---|---|
| `alg` | `EdDSA`; any other value is rejected, `none` included |
| `typ` | `lakespace-assertion+jwt` |
| `kid` | Identifier of the signing key, for rotation |

Claims:

| Claim | Meaning | Rule |
|---|---|---|
| `iss` | `lakespace-app` | Exact match |
| `aud` | `lakespace-gateway` | Exact match |
| `sub` | Principal: the LakeSpace user name, or the service principal's name | Must exist and be enabled in the user store |
| `kind` | `user` or `service` | A `service` assertion names its `purpose` |
| `role` | The one active role, folded to lowercase as LakeSpace stores role names (ADR-002 Q1) | Must be granted to `sub` now; never empty |
| `scv` | Security context version, an integer ≥ 1 | Bound to the gateway session (see below) |
| `sid` | The LakeSpace session the identity comes from; for service work, the purpose and run | Opaque to the gateway; recorded in its audit |
| `purpose` | Service principals only: `task_worker_impersonation`, `stream_writer`, … | One of the gateway's configured purposes |
| `act` | `task_worker_impersonation` only: the job's owner. Task work uses `{"sub", "role", "task"}` (owner, role and `task:<id>`); the scheduler's stream trigger check for a task adds `"check": "stream_trigger"` (W5 R7, below). A scheduled Feature View build uses `{"sub", "role", "work_ref"}` with `feature_view:<view uuid>`, and a Studio agent automation's scheduled run the same form with `automation:<automation id>`. Autopilot uses `sub`, `role`, `work_ref`, `enrollment` and `revision` | Present exactly on that purpose; only the `task_worker` service signs it. The owner is an enabled user who holds the role now, and the service's `role` holds `IMPERSONATE` on the owner |
| `iat` | Issued at, seconds | Not in the future, allowing 5 seconds of clock skew |
| `exp` | Expiry, seconds | At most 60 seconds after `iat` |
| `jti` | 128 random bits, base64url | Accepted once; the gateway keeps used IDs until they expire |

No claim carries a password, an engine credential, a storage credential or a
policy body. Unknown claims are rejected, so a new claim needs both sides to
change together.

## Transport

The assertion goes in the Flight SQL `Handshake` as
`authorization: LakeSpace-Assertion <jws>`, on the Compose-internal network with
TLS (ADR-003 addendum, item 1). The gateway checks it with an
`AssertionVerifier`, a trait separate from the password `Authenticator`
(#316). On success it answers like a password sign-in: one `LakeSpaceSession` and
an opaque bearer token. The session's `Principal` carries `user`, `role`,
`kind`, `scv`, `sid` and `purpose` from the assertion. The bearer token stays
opaque: `scv` lives on the server-side session and in audit records, never in
the token. Basic sign-in (#316) stays for tests until W3 replaces it with the
LakeSpace user store.

The handshake is one exchange.
1. The gateway checks the credentials in the request headers. A refusal
   returns at once and never waits on the client.
2. After a successful sign-in, it reads the client's handshake message (or
   the client closing its side) before it answers.
3. It ends the call only once the client has closed its side.

Each wait is bounded at 10 seconds. A client that never closes its side after
reading the reply sees the end of the call up to 10 seconds late. arrow-rs,
pyarrow and the JDBC driver all close their side. A gateway that ended the call first left
pyarrow's Flight client waiting out its whole deadline: when its write lands
after the end, it asks for the call's status a second time, and that request
never completes (apache/arrow#54685). Under CI load this showed up as a
random `Deadline Exceeded` on sign-in. Clients need no change.

Gateway sessions have a fixed lifetime (#316). When a statement returns
`Unauthenticated` because the session expired, the caller signs a fresh
assertion and opens a new session. A statement whose outcome is unknown is
never replayed on the new session (root AGENTS.md, state and effects).

`LakeSpaceSession` applies this rule as follows. The gateway looks up the session
before it reads a statement, so an expired session refused on a statement's
first call (`GetFlightInfo` for rows, `DoPut` for an update, `GetTables`)
means the statement never ran. The session then signs a new assertion for the
same identity (same `sub`, `role`, `scv` and `sid`, new `jti`), opens a new
gateway session, selects the same database again and runs the statement once
more. An expiry on any later call, such as `DoGet` while rows stream, is
reported as an error and never retried. A refused renewal reads as the
engine refusing the caller's identity.

### Autopilot sandbox

An enabled enrollment records a sandbox database, execution principal and execution
role. On enrollment, the gateway checks the proposed identity under the
administrator's session. It checks again when opening the job's session. It
inspects inherited grants, impersonation, catalog owners and the policy store.
An unavailable authority or a privilege outside the database refuses admission.

The worker signs `autopilot-sandbox:<job_id>` with the enrollment revision and
`sandbox_database`. The gateway selects that database before opening the
session, fixes the role and records `autopilot_sandbox_job` in the audit.
Replay queries use the sandbox's tables and supported scalar and aggregate
functions. Admission checks parsed references and the bound plan, including
view expansion. Account operations, role changes and unverified references
are refused. Source analysis uses its own `autopilot:<job_id>` session.

### Scheduled Feature View build

A scheduled build of a Feature View runs as the view's owner under the role
the view records. The task worker signs `act` with `sub`, `role` and
`work_ref` `feature_view:<view uuid>` (lower-case, with or without dashes).
The gateway verifies the owner, role and `IMPERSONATE` grant as for a task,
fixes the role and records the view in `feature_view` on the sign-in and
statement audit records. The session then admits only the build's
statements, on that view's own version tables
`lakespace_features.fv_<uuid without dashes>_v<n>` in any database:

- queries, read under the owner's role, grants, row filters and masks;
- `CREATE SCHEMA IF NOT EXISTS <database>.lakespace_features`;
- `DROP TABLE IF EXISTS` of one of the view's version tables;
- `CREATE TABLE <version table> AS SELECT ...`, with no column list,
  properties, clone or `OR REPLACE`.

Anything else, another view's table, a stage read, a role change or the
dataset query action is refused with "Feature View build scope refused" and
audited. A malformed view ID refuses the sign-in
(`feature_view_scope_refused`). A manual refresh stays in the caller's own
session. The app signs it for the Feature Store's scheduled runs
(`feature_runs.py`, through `gateway_store.feature_build_session`): the
build, the daily empty-source count and the verification of a stalled run.
A view that records no owner role is refused before any sign-in.

### Studio agent automation

A scheduled run of a Studio agent automation runs as the automation's owner
under the role the automation records. The task worker signs `act` with
`sub`, `role` and `work_ref` `automation:<automation id>`, where the ID is 1
to 64 ASCII letters, digits or `-` (the app records a UUID or a SHA-256 hex
digest). The gateway verifies the owner, role and `IMPERSONATE` grant as for
a task, fixes the role and records the automation in `automation` on the
sign-in and statement audit records. The session runs the agent's
statements under the owner's role, grants, row filters and masks, and an
expired session signs in again with the same claim. The dataset query action
is refused, as for any act other than a task's. Before it opens the session,
the app checks that the automation is still enabled, unchanged and bound to
the same owner and role.

## Verification order

The gateway checks, in this order, and stops at the first failure. The audit
reason for each step is in brackets.

1. The header is exactly `alg`, `typ` and `kid` with the values above
   [`bad_header`], and `kid` names a configured public key [`unknown_kid`].
2. The signature verifies [`bad_signature`].
3. The claims are exactly the contract's set, `iss` and `aud` match, `role`
   is not empty, only a `service` assertion has `purpose`, and `act` is
   present exactly when `purpose` is `task_worker_impersonation`, with
   non-empty `sub` and `role`. A task has exactly one additional claim,
   `task:<id>` in `task`. A Feature View build has exactly one,
   `feature_view:<view uuid>` in `work_ref`, and an automation's run has
   `automation:<id>` there. An Autopilot job carries `autopilot:<job_id>` in
   `work_ref`, the enrollment ID, and its positive decimal revision as a string.
   Unknown shapes and work kinds receive `bad_claims`.
4. `exp` is at most 60 seconds after `iat` [`bad_lifetime`], `iat` is not more
   than 5 seconds in the future [`not_yet_valid`], `exp` has not passed
   [`expired`], and `iat` is not earlier than the gateway process's start
   [`before_start`].
5. `jti` has not been used [`replayed`]. Used IDs are kept in gateway memory
   until their `exp`; the cache is not persisted, which the start-time rule in
   step 4 makes safe across a restart.
6. `sub` exists, is enabled and is of the asserted `kind`
   [`unknown_principal`]; a `service` assertion names a purpose configured
   for that principal [`bad_purpose`].
   A `task_worker_impersonation` assertion is accepted only from the
   service principal `task_worker` [`bad_purpose`].
7. `PolicyProvider::may_activate(sub, role)` allows exactly that role: an
   exact match, with no role hierarchy, default-role or case substitution
   [`role_not_granted`].
8. For an `act` claim, the task worker acts as the task's owner:
   - the owner exists, is enabled and is a user, not a service
     [`owner_unavailable`];
   - the service's `role` holds `IMPERSONATE` on that user in the policy
     store (metadata 0070, POLICY_STORE.md): a grant that names exactly
     that role and that user, not one inherited through the role hierarchy.
     The gateway reads the grants from the store and from nowhere else; a
     governance script cannot grant them. When the grants cannot be
     answered (no policy store configured, not yet read, or last read more
     than 30 seconds ago) the assertion is refused
     [`impersonation_not_granted`];
   - `PolicyProvider::may_activate(owner, act.role)` allows that role now
     [`role_not_granted`].

   The session then runs as the owner under `act.role`, in the owner's
   workload pool. Its sign-in and statement audit records name the owner as
   `principal` and `role`, and add `service`, `service_role` and `task`. A
   refusal's record adds `owner` and `task` to `sub`.

   With `act.check` = `stream_trigger` (decided 2026-12-07, W5 R7) the
   session is the app scheduler's check of a task's stream condition, for a
   task the app scheduler keeps (a Python task or a task after one). The
   gateway verifies it as above, then confines the session: `SHOW STREAMS`
   runs, and every other statement and the catalog listing are refused with
   `LAKESPACE_PERMISSION_DENIED` ("a task's stream trigger check may only run
   SHOW STREAMS"). Its audit records name the owner and the task like any
   task session. `check` with another value, or on Autopilot work, is
   [`bad_claims`]. The StarRocks engine refuses such a session, because it
   cannot confine one.

Every failure returns `Unauthenticated` with the same message, "invalid
identity assertion". The reason (for example `expired`, `replayed`,
`role_not_granted`) goes only to the gateway's audit record, with `sub`, `kid`,
`jti` and `sid`, and the `act` owner and task when there is one, never the
token.

## Security context version

`scv` increases when a LakeSpace session's identity changes; today that is a role
switch (`SessionStore.set_active_role` in `backend/app/core/redis.py`). A
gateway session is bound to the `scv` it was opened with:

- The app opens a new gateway session, with a new assertion, when the LakeSpace
  session's `scv` changes, and closes the old one. It never reuses a gateway
  session across versions.
- A session opened by assertion refuses `USE ROLE`. Its role is the
  assertion's role; a role switch goes through LakeSpace, which raises `scv` and
  signs a new assertion for a new session. The gateway enforces this; a
  session opened by Basic sign-in (tests only) is not affected.
- The gateway records `scv` on the session and returns it in its audit
  records. It does not keep its own copy of the LakeSpace session store.
- Revocation does not depend on `scv`: under D1 the policy engine checks the
  current grants on every statement, so a revoked role stops working at the
  next statement, whatever session it runs on.

## Keys

- The signing key is an Ed25519 private key that only LakeSpace's app processes
  hold: the API, the MySQL proxy and the workers. It is resolved through the
  existing secret resolution. It never reaches notebooks, Python or MCP
  execution, sandboxes, logs, responses or the frontend.
- The gateway holds only public keys, keyed by `kid`. Rotation adds the new
  public key to the gateway first, then switches the app to the new private
  key, then removes the old public key after the longest assertion lifetime
  has passed.
- The key pair is per deployment and lives in the deployment file outside Git
  (root AGENTS.md, runtime and deployment).
- The app reads the key from two settings: `LAKESPACE_ASSERTION_SIGNING_KEY`, the
  standard base64 of the raw 32-byte Ed25519 private key, and
  `LAKESPACE_ASSERTION_KEY_ID`, its `kid` (letters, digits, `.`, `_` or `-`, at
  most 64 characters). The gateway's `assertion_keys` holds the public key in
  the same encoding. `configured_assertion_key()` in `assertion.py` loads them
  and fails closed, naming the setting but never its value, when either is
  missing or malformed. Only the LakeSpace engine reads them, so they are not
  required while StarRocks is the engine; the deployment template gains them
  with the gateway service at the W5 cutover.
- One way to make a pair, on the operator's machine, with OpenSSL 1.1.1 or
  later (the LibreSSL that ships with macOS has no Ed25519):

  ```sh
  openssl genpkey -algorithm ed25519 -out assertion.pem
  openssl pkey -in assertion.pem -outform DER | tail -c 32 | base64           # app
  openssl pkey -in assertion.pem -pubout -outform DER | tail -c 32 | base64   # gateway
  ```

## Callers

| Caller | `kind` | `sub` and `role` | Gateway session lifetime |
|---|---|---|---|
| MySQL proxy (port 4406) | `user` | The signed-in client and its active role | One per client connection; closed when the connection closes |
| API, Studio, Dataviz | `user` | The request's LakeSpace session | Per request, or pooled by `(sub, role, scv, sid)` |
| Notebook data tokens | `user` | The token's principal and role, through the proxy | As for the proxy |
| Task worker impersonation | `service` | `sub` `task_worker` with its own role, `purpose` `task_worker_impersonation`, and `act` naming the task's owner, the owner's role and the task (decided 2026-12-05, option B: StarRocks' `EXECUTE AS` with `IMPERSONATE`) | One per task operation |
| Stream writer | `service` | The stream writer account; `purpose` `stream_writer` | One per capture |
| Syntax analysis | `service` | `sub` `svc_syntax` with the role `syntax_analysis`, which holds no privilege; `purpose` `syntax_analysis`. The gateway answers only analysis that reads no catalog and no data, and refuses and audits anything else (W5 R11, [STATEMENT_ANALYSIS.md](STATEMENT_ANALYSIS.md#the-syntax-analysis-service)) | One per batch of expressions or query-history statements not yet cached |
| Monitoring | `service` | `sub` `svc_monitoring` with the role `monitoring`, which holds no privilege; `purpose` `monitoring`. The gateway answers only its `Metrics` action and `CloseSession`, and refuses and audits anything else (`monitoring_only`). The operational health sampler reads the gateway's error ratio and p95 latency through it | One per minute sample |
| AI Search | `service` | `sub` `svc_ai_search` with the role `ai_search`, which owns the AI Search projection schema and reads each indexed source it is granted; `purpose` `ai_search`. It builds and ranks the projections; a caller's results are read again from the source as the caller (W5 R1, [cutover audit](../production-refactor/ENGINE_PORT_CUTOVER_AUDIT.md)) | One per projection operation (create, a build batch's read and write, a query) |

The Engine Port is where the app builds assertions: a LakeSpace implementation of
`connect_as_caller` and `connect_as_service_principal` signs one and opens the
gateway session. No other code signs assertions. The signer is
`backend/app/sql_frontend/engine/assertion.py`; it refuses to sign anything the
gateway would refuse. The Flight SQL client that sends the assertion and runs
statements on the session is `backend/app/sql_frontend/engine/gateway.py`: it
streams results batch by batch, reports gateway errors with their `lakespace-*`
fields, and raises a separate error for an expired session so the caller can
sign a new assertion. The Engine Port session on top of it is
`backend/app/sql_frontend/engine/lakespace.py`: `open_lakespace_session` signs the
assertion and opens the gateway session, and `LakeSpaceSession` runs statements
only as the asserted role and refuses any other role, since a role switch
needs a new assertion. `LakeSpaceEngine` in the same module implements the port.
`open_lakespace_session` folds the role name to lowercase before it signs, so
the Ranger role `ANALYST` is asserted as `analyst`, the name the migration
gives it (decided 2026-12-01; no quoting, no case-preserving names).
Its `connect_as_caller` signs for the caller's security context, passed as
`identity` or taken from the actor bound to the request, and fails closed
when there is none or it names another principal; LakeSpace never receives the
caller's login password. Its `connect_as_service_principal` signs a
`service` assertion for the purpose under the service's own `role`, which is
required: there is no default role. With `acting_as` (an `ActingAs` of the
owner, the role the work records and a typed work reference, see `port.py`)
the task worker's assertion carries `act`, and the session runs as the
owner under that role. For an Autopilot job, the worker reads its claimed job, checks its lease
generation, and matches the stored cohort and enrollment and policy revisions
against the current enabled enrollment and policy before requesting a session.
Changing or disabling the enrollment invalidates outstanding bindings. The
gateway verifies the principal, role and impersonation grant and records the
job ID in `autopilot_job`. An expired session requires a fresh enrollment
check. Unbound jobs and requests for another role are refused. A Python task
run's delegated data token does not use it: on LakeSpace the proxy opens that
run as its owner through the run's signed grant, and `delegation.py`, the
StarRocks path, refuses there. Pipes do not need it: on
LakeSpace the gateway's task runner loads a pipe as its owner. The scheduled task worker
(`task:<task id>`), the scheduled internal task handlers (the run's role and
`task:<task id>`), Studio agent automations (the automation's role and
`automation:<automation id>`) and the stream writer use it. On StarRocks the same call
logs in with the service account, activates and confirms its role, and
impersonates the owner with `EXECUTE AS`. `adopt_authenticated` is refused
until the W5 cutover. No product setting
selects `LakeSpaceEngine`: the W2 end-to-end test
(`backend/tests/integration/test_lakespace_gateway_e2e.py`) sets it inside the
test and runs Studio's and Dataviz's query path against the `lakespace-gateway`
binary.
A password sign-in against the LakeSpace user store reaches the same signer:
`open_user_session` (`backend/app/modules/auth/user_store.py`) checks the
signed-in user, the active role folded and among their stored roles, and no
forced password change, then calls `open_lakespace_session`
([USER_STORE.md](USER_STORE.md)).

## Tests both sides run

The shared vectors are in `backend/tests/fixtures/identity_assertion/vectors.json`.
They are signed by the Python signer with a test-only key, and they hold the
public key, the gateway start time, the verification time, the users and
role grants to verify against, and the users each role may act as
(`impersonation_grants`). Each case states the expected outcome and the
audit reason. `backend/tests/unit/test_identity_assertion.py` rebuilds the
file and checks every case in the order above; the gateway's tests verify the
same file, in order, with one replay cache. The cases cover:

- a valid user assertion and a valid service assertion open a session;
- an assertion signed by an unknown `kid`, or with `alg` other than `EdDSA`,
  is refused;
- an expired one, one whose lifetime is over 60 seconds, one issued in the
  future, and one replayed `jti`, are refused;
- an assertion issued before the gateway started is refused;
- an unknown or disabled `sub`, an empty or ungranted `role`, a role that
  differs from the granted one only in case, an unknown claim, and a service
  assertion without a configured purpose, are refused;
- the task worker's assertion opens a session as the task's owner under the
  owner's role, naming the service and the task, and is refused when its
  `jti` is reused, when `act` is missing, incomplete or on another purpose or
  a user assertion, when another service signs it, when the owner is
  disabled, unknown or a service, when the service's role has no
  `IMPERSONATE` on the owner in the policy store, and when the owner or the service lacks the
  role it names;
- `USE ROLE` on a session opened by assertion is refused;
- every refusal has the same client message, and the audit record names the
  reason without the token.

## Decisions with Lane A (2026-11-30)

- The replay cache is gateway memory only and is not persisted. The gateway
  refuses an assertion issued before it started, so a restart cannot reopen
  a replay window, and keeps each `jti` until its `exp`.
- The bearer token does not carry `scv`; it stays opaque. `scv` is on the
  server-side session and in audit records.
- Sessions opened by assertion refuse `USE ROLE` (Lane A enforces it in the
  gateway).
- Verification is an `AssertionVerifier` trait, separate from `Authenticator`;
  the role check is `PolicyProvider::may_activate(sub, role)`.
