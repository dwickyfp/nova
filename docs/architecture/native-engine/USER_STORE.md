# LakeSpace user store (ADR-003 D3.1, D3.2)

Status: active on the LakeSpace engine. With `LAKESPACE_ENGINE=lakespace`, HTTP sign-in,
role switch and password change go through this store and the gateway
confirms each identity by assertion (see [Product sign-in](#product-sign-in)).
StarRocks, the default engine until the W5 cutover, still authenticates users
on its own path.

## What it holds

Migration `backend/metadata_migrations/0065_nova_users.sql`, in <!-- rebrand-r8: keep -->
`lakespace_control.lakespace_meta`:

| Table | Holds |
|---|---|
| `lakespace_users` | User name, Argon2id password hash, `must_change_password`, `locked`, `failed_sign_ins`, the default role, a revision, and who changed the row and when |
| `lakespace_user_roles` | One row per user and role, with who granted it and when |
| `lakespace_user_password_history` | The verifiers of each user's last three passwords (migration `0134_user_password_history.sql`) |

Role names are stored folded to lowercase, as LakeSpace names roles (ADR-002 Q1,
`fold_role`). `all`, `none`, `default`, empty names, names with a comma and
the user `root` are refused. At commit, a user's default role must be one of
their roles (a deferred constraint trigger).

A user without a password cannot sign in until an administrator sets one.
That is the state for users carried over from StarRocks, whose password hashes
cannot be reused (D3.6).

## Password hashing

`backend/app/modules/auth/passwords.py`, using argon2-cffi 25.1:

- Argon2id with RFC 9106's second recommended parameter set: 64 MiB, three
  passes, four lanes, a 16-byte salt and a 32-byte hash.
- The stored value is the PHC string (`$argon2id$v=19$m=65536,t=3,p=4$…`), so
  each row records its own parameters. When the parameters are raised, a
  successful sign-in replaces an older hash with a new one of the same
  password.
- New passwords have 8 to 1,024 characters (NIST SP 800-63B's minimum). The
  upper bound limits the work one unauthenticated request can cause.
- Measured cost: about 70 ms to hash or verify on an Apple M-series core.
  `test_the_parameters_cost_what_the_store_relies_on` measures it on each run
  and requires 5 ms to 2 s.
- An unknown user, or one without a password, is verified against a
  placeholder hash, so it costs the same time as a wrong password.

## Password history

A new password may not be one of the user's last three passwords: the
current one and the two before it. The rule applies to an administrator's
set or reset (the Users page, `LakeSpaceUserAdmin.update` and
`reset_password`) and to the user's own change (Profile and the forced
change at sign-in). A new user has no history, so creation always passes.

- `lakespace_user_password_history` (migration 0134) keeps only verifiers:
  the Argon2id PHC strings of those three passwords, under the same check as
  `password_hash`. A trigger on `lakespace_users` records each new password in
  the same transaction and keeps the newest three. A sign-in rehash of the
  same password records nothing. The migration carried in each existing
  user's current verifier.
- PostgreSQL cannot verify Argon2id, so the application compares
  (`LakeSpaceUserRepository._refuse_reused`, `passwords.in_password_history`).
  It reads the verifiers and the user's revision in one call to
  `lakespace_meta.user_password_history`, verifies the new password against
  exactly three entries (a shorter history is padded with the placeholder)
  without stopping at a match, and refuses with one answer, *Choose a password
  that is not one of the last three for this account* (`PasswordReused`, a
  400). The answer never says which password matched.
- The write that follows names the revision the history was read at. Two
  concurrent changes cannot both pass against the same history: the second
  is a conflict (409). A verifier identical to one in the history is also
  refused by the store (`23514`).
- No login holds any privilege on the table. `user_password_history` answers
  the web login only, for the user themself or an administrator who may change
  that user; a user who holds `accountadmin` needs an `ACCOUNTADMIN` actor.
  Verifiers are never returned by the API, logged or audited.

## Who can do what

Only the web login (`lakespace_meta_web`) has grants. Forced row security and the
0065 triggers decide what each actor may do.

| Actor | May |
|---|---|
| Administrator (active role `ACCOUNTADMIN`, `SECURITYADMIN`, `user_admin` or `security_admin`, compared folded) | Create and remove users, set passwords, lock and unlock, set the default role, grant and revoke roles, read every user's state |
| The user themself | Read their own state and roles; replace their own password after confirming the current one, which ends a forced change |
| Sign-in (SERVICE actor `lakespace-sign-in`) | Call `user_sign_in_credential` and `user_sign_in_recorded`; nothing else |
| Any signed-in person (a USER actor on the web login) | Look up names through the 0126 directory functions: every user name, every role with how many people hold it directly, and one named person's roles |

The directory functions (`directory_users`, `directory_roles`,
`directory_user_roles`, migration 0126) serve sharing a workspace or a
dashboard, the LakeStudio role picker and agent transfer
(`backend/app/modules/users/directory.py`). They are SECURITY DEFINER
functions that return names and counts only: no password material, lock
state, default role or grant. Only a bound USER actor on the web login may
call them; another login or a service actor is refused. A non-administrator
still reads only their own row of `lakespace_users` directly.

No login can select `password_hash`: the column can be written, never read.
Sign-in reads it only through `lakespace_meta.user_sign_in_credential`, a fixed
SECURITY DEFINER function. It answers the sign-in actor, or a user asking
about their own row. Every change names the revision it read, so a
concurrent change is a conflict (409), never a silent overwrite.

ACCOUNTADMIN protections:

- Only an `ACCOUNTADMIN` actor may grant or revoke `accountadmin`, or change,
  lock, reset or remove a user who holds it.
- The last usable holder (unlocked, with a password) can never be locked,
  removed or demoted. Removals take one advisory lock and recheck, so two
  concurrent demotions leave one holder.
- Failed sign-ins never lock the last usable holder out.

## Sign-in

`backend/app/modules/auth/user_store.py`:

1. `LakeSpaceSignIn.authenticate` reads the credential in a short read-only
   transaction as the sign-in actor.
2. It verifies the password outside any transaction, in a worker thread.
3. It records the outcome with `user_sign_in_recorded`, against the revision
   it verified:
   - A success clears the failure count and stores any rehash.
   - A failure counts. The tenth in a row locks the user until an
     administrator unlocks them.
   - A row that changed in between makes the attempt `stale`, and it is
     refused.
4. Every attempt writes one `authentication` audit event: `SIGN_IN` with
   `SUCCESS` or `REFUSED`, and as the reason `refused`, `locked`, `stale` or
   `unknown`. Every failure raises the same `SignInRefused`.
5. The result is a `StoredUser`: the name, the stored roles, the default role
   and whether a password change is required.

`StoredUser.identity` opens the session identity with exactly one active role:
the default role, or another assigned role the user asks for, folded. A role
the user does not hold is refused. `open_user_session` opens the gateway
session for that identity through `open_lakespace_session`, the one place that
signs identity assertions (see `IDENTITY_ASSERTION.md`). It refuses a
different principal, a role outside the stored roles and a user who must
change their password, before anything is signed.

## Product sign-in

`backend/app/modules/auth/service.py`, when the engine is LakeSpace:

- **Sign-in** authenticates with `LakeSpaceSignIn`. A refused password and an
  unknown user read the same (401); a store outage is "sign-in unavailable"
  (503), not a wrong password. The Redis session gets the stored roles, the
  default role as the active role and security context version 1, and **no
  password** (D3.3): every engine session is opened by identity assertion.
  `app.core.security.session_password` is what every caller path opens with;
  it answers the empty string for such a session on the gateway engine and
  refuses one on StarRocks, where a session without its password is expired.
- Before the token is issued, the app opens one gateway session for that
  identity. The gateway checks the assertion and its own role grant. A
  refusal is a 401, a gateway outage a 503, and either removes the new
  session. A user who must change their password gets
  `PASSWORD_CHANGE_REQUIRED` and no gateway session.
- **Role switch** folds the requested role, refuses one the session does not
  hold, and confirms the role on the gateway before the session commits to
  it; the commit advances the security context version. A session whose
  active role was revoked has none and chooses again here (see
  [Sessions and role changes](#sessions-and-role-changes)).
- **Role lists** (the role picker's choices and role completions) are the
  user's stored roles, read as the signed-in user, who may read only their own
  row. A request without that user bound as its actor is refused, never
  answered from another identity. StarRocks is not asked.
- **Password change** and first-login setup call `change_own_password` as
  the signed-in user, which checks the current password and ends a forced
  change in the same transaction. StarRocks is never asked. Setup therefore
  takes `current_password` on the gateway engine; sign-in there never answers
  `SETUP_REQUIRED`, only `PASSWORD_CHANGE_REQUIRED`, whose form sends it.

`backend/tests/unit/test_lakespace_sign_in.py` covers each refusal, and
`backend/tests/integration/test_lakespace_sign_in_e2e.py` runs sign-in, the forced
change, a role switch, the role list and a governed query against the store on PG17 and the
`lakespace-gateway` binary in CI's "LakeSpace gateway end to end" job.

## MySQL proxy sign-in

`backend/app/proxy/engine_login.py`. The proxy verifies the password with
the same `LakeSpaceSignIn`, so lockout, audit and timing match the web
sign-in. The StarRocks challenge relay is removed; a client always signs in
here, and a role is activated only on its gateway session.

- The proxy accepts TLS connections only. Its certificate chain and key come
  from `PROXY_TLS_CERT_FILE` and `PROXY_TLS_KEY_FILE`; it does not start on
  the LakeSpace engine without them. A client that does not upgrade is refused
  with error 3159 before it sends a credential.
- The handshake offers `caching_sha2_password` and always asks for full
  authentication: its fast path compares against a cache of unsalted
  SHA-256 digests, which an Argon2id store cannot answer. A client on another
  plugin is switched to it. The RSA public-key exchange and
  `mysql_clear_password` are not offered. The password is used for the one
  verification and never logged.
- A refused or unknown user and a disabled user read the same (1045); a store
  outage says the authentication service is unavailable; a forced password
  change is 1862 and must be done in the web app.
- The proxy then opens a gateway session for the user's default role, or the
  role named by the `lakespace_role` connection attribute. The role is fixed for
  the connection: `SET ROLE` to another role is refused with a request to
  reconnect.
- The gateway has no MySQL system variables, so the proxy answers a `SELECT`
  of only `@@` variables (what drivers read while connecting) from fixed
  values in `backend/app/proxy/system_variables.py`, and accepts a `SET` of
  one of them to its current value.
- A notebook or task sandbox signs in with its data token over the same TLS
  login. From a sandbox network, the password is compared in constant time
  with the user's live tokens (`data_tokens.match_password`) before the user
  store is asked, so a token never counts towards a lockout; a user's own
  password still signs in from there. The connection runs as the web session
  the token was minted for: that principal, role and security context
  version go to the gateway in the assertion, the role is pinned, and every
  command re-checks the binding, so a role switch, sign-out or stopped
  runtime ends it. A refusal is 1045 and is audited
  (`NOTEBOOK_PROXY_LOGIN`).
- A scheduled Python task run has no signed-in owner and the gateway has no
  impersonation, so the app signs a run grant
  (`access_control/run_delegation.py`). The grant is a compact JWS under the
  assertion key, with its own `typ` (`run-delegation+jwt`). It names the
  owner, the run's role, the delegated session and the run (its sandbox
  runtime), and it expires with the run's lifetime.
  - Before any token exists, the run checks that the owner is not a
    privileged or service account and opens one gateway session as the owner
    under that role. A disabled owner or a role the owner no longer holds
    fails the run there.
  - The delegated session record carries the grant, and every resolution of
    that session verifies it. Each of these is refused and audited: a record
    without its grant, a grant for another owner, role, session or run, an
    expired grant, a grant under another key or `kid`, and a task token
    presented for a run other than its grant's.
  - The session and its tokens end with the run. An open connection ends at
    its next command once the grant stops holding.
  - A grant does not survive a rotation of the assertion key: a run in
    flight fails and the next run is granted under the new key.
- The sandbox verifies the proxy: on the gateway engine the worker puts the
  certificate to trust in the sandbox's one-time credential file
  (`PROXY_TLS_CA_FILE`, or the proxy's own self-signed `PROXY_TLS_CERT_FILE`),
  and the kernel attaches with `SSL_MODE 'verify_ca'`. Without a readable
  certificate no token is minted: the notebook reports that data cannot be
  reached and a Python task fails before it starts.
- Migration 0067 lets the proxy's metadata login, `lakespace_meta_proxy`, run the
  two sign-in functions as the sign-in service actor. It reads no user rows,
  has no self path and administers nothing. `rollback/0067_proxy_sign_in.sql`
  reverses it.

`backend/tests/unit/test_proxy_engine_login.py` covers each refusal and the
protocol exchanges. `backend/tests/integration/test_proxy_gateway_e2e.py`
runs the mysql 8 CLI and MySQL Connector/J over TLS against the store on PG17
through `lakespace_meta_proxy` and the `lakespace-gateway` binary in CI's "LakeSpace gateway
end to end" job, with a refused plaintext client, a wrong password, a
disabled user, and a notebook token that reads until its runtime stops. The
same token signs in through the sandbox's own client: the notebook runtime's
pinned DuckDB and its `mysql` extension, attached by `lakespace_runtime`'s
`_attach_lakespace` with the proxy's CA, as a sandbox does.
`backend/tests/unit/test_proxy_token_tls_login.py` covers the token login's
refusals. `backend/tests/integration/test_metadata_lakespace_users.py` covers
0067's grants and its reversal.

## The first administrator

A fresh install's store has no administrator.
`backend/app/modules/auth/first_admin.py` creates the first (decision T4)
and gives it the starting grants:

```bash
cd backend
python -m app.modules.auth.first_admin --user NAME --password-out FILE
```

- It refuses while another unlocked user holds `accountadmin`. After that,
  administrators manage users through the normal flows.
- The user gets `accountadmin` as its only and default role, and a random
  temporary password with `must_change_password`. No session opens until
  the user replaces it.
- The password is never in the arguments, the output or a log. It is written
  only to `--password-out`, a new file (never an existing one) that only its
  owner can read. Hand it over, then delete the file.
- A rerun for the same user changes nothing and writes no file. It reports
  `present` and never resets the password.
- In the same transaction it grants `accountadmin` and the built-in
  `ai_search` role `USAGE` and `CREATE SCHEMA` on the engine database
  (`LAKESPACE_ENGINE_DATABASE`, `lake` by default) in the policy store. The
  administrator can then create the first schemas, and AI Search can create
  its projection schema. A grant already held is not changed, so a rerun adds
  only what is missing; the report lists what it granted.
- The creation and each grant are audited like any user or privilege
  change, with the new administrator as the actor.

`backend/tests/unit/test_first_admin.py` and
`backend/tests/integration/test_metadata_first_admin.py` (PG17, CI's
metadata job) cover it.

## Importing StarRocks users

Removed (owner decision, 7 December 2026): LakeSpace starts fresh and sends
no query to StarRocks, so the StarRocks user import (W5 plan R5,
`starrocks_import`) and its tests are deleted. The first administrator comes
from `first_admin` above; every other user is created in Access.

## Audit

Row changes write `metadata` audit events in the same transaction:

- `CREATE_USER`, `ALTER_USER`, `DROP_USER`, `GRANT_ROLE` and `REVOKE_ROLE`;
- `SIGN_IN_STATE` for the sign-in bookkeeping.

An `ALTER_USER` event lists which facts changed (`password`, `locked`,
`unlocked`, `default_role`, …). No event records a password or a hash.

## Reversal

`backend/metadata_migrations/rollback/0065_nova_users.sql` drops everything <!-- rebrand-r8: keep -->
0065 creates, `rollback/0126_user_directory.sql` drops the directory
functions, and `rollback/0134_user_password_history.sql` drops the password
history (a reapply carries in each user's current verifier only). The migrator applies it with `--revert 65` in maintenance (see
`docs/architecture/production-refactor/PG_MIGRATIONS.md`). The audit history
stays.

## Tests

- `backend/tests/integration/test_metadata_lakespace_users.py`, on PG17 in CI's
  metadata job, covers:
  - grants and row security;
  - sign-in, the stored roles and role folding;
  - the assertion claims;
  - lockout and unlock, rehash and stale attempts;
  - ACCOUNTADMIN protections, including concurrent demotion;
  - audit with no hash in it;
  - other workloads refused;
  - revert and reapply;
  - the 0126 directory: names for any signed-in person, nothing else
    returned, other workloads and service actors refused, revert and reapply.
- `backend/tests/integration/test_metadata_lakespace_users_admin.py` covers
  administration, including a password reset that ends the user's sessions.
- `backend/tests/integration/test_metadata_password_history.py` (PG17) covers
  the history: the last three kept, administrative and own changes refused
  with one answer, rehash, concurrent changes, the store's own refusal, who
  may read it, no login privilege, no verifier in audit, revert and reapply.
- `backend/tests/integration/test_metadata_session_role_changes.py` (PG17)
  covers open sessions after a revoke, a role member removal, a hierarchy
  change and a dropped inherited role, a lost publication and a sign-in
  during the change. `backend/tests/unit/test_session_role_changes.py` and
  `test_password_history.py` cover the session store and the comparison.
- `backend/tests/unit/test_lakespace_user_store.py` covers the hashing policy and
  its measured cost, identity and assertion refusals, and the sign-in flow's
  transactions and audit.

## Open until cutover

- Administrative reads through `current_engine().admin(...)` use service
  credentials, not the caller's, and are tracked in
  `ENGINE_PORT_CUTOVER_AUDIT.md`.
- A MySQL proxy connection signed in with a password keeps the role it
  connected with until it reconnects: the proxy pins the role for the
  connection and the gateway checks the grant when a session opens, not on
  each statement. Proxy connections made with a notebook or task token do
  follow a revoke (below).
- Removing or locking a user does not end their open web sessions; the
  gateway refuses their next engine session once it has read the store.

## Sessions and role changes

`app/modules/auth/session_roles.py`, on the security context version each
session already carries (`app/core/redis.py`). When an administrator revokes
a role from a user (the Users page, or the user as a role member in Access
Control), revokes a role from a role, or drops a role that other roles
inherit:

1. Before the change commits, the users it affects are fenced: their role
   epoch (`lakespace:role_epoch:<user>`) is set to pending. For a hierarchy
   change these are the holders of the role, or of any role that inherits it
   at any depth. Dropping a role a user holds directly is refused by the
   store (0068), so it affects no session directly.
2. After the transaction, whatever its outcome, the epoch is released and
   every open session of those users takes the roles the store now holds.
   Its security context version advances. An active role that is no longer
   granted is cleared, with the worksheet state that belonged to it: the
   session has no active role and must choose one (role switch). A session on
   another role keeps it under the new version.
3. A session that has not taken the latest change (the publication failed,
   or it signed in while the change committed: sign-in reads the epoch
   before the store) reports no active role to every reader. Its next
   request re-reads the user's own row as the user and then continues; a
   user who no longer exists has the session ended.

Because the version advances, caches partitioned by it, notebook and task
data tokens (`verify_binding` compares it on every proxy command) and
delegated work bound to the earlier version stop. Each web request opens its
own gateway session by assertion, and the gateway refuses a role it no longer
grants once it has read the store. A statement already running finishes.
The fence is the same pattern as the password reset's session epoch below,
which ends every session instead.

A `REVOKE ROLE` run as SQL on the gateway (NSQL-GOV-004, metadata 0136)
changes the same tables through `change_role_grant`, which cannot reach this
session store. Since 0137 it records the affected users (the user, or every
holder of the grantee role or of a role inheriting it) in
`lakespace_session_role_fences` in the revoke's transaction. The outbox
worker claims each event with a lease and fencing token, sets those users'
role epoch to a token derived from the event
(`SessionStore.fence_role_change`, which leaves a pending app-side change's
mark in place) and records a receipt (`auth/session_role_fences.py`). Their
sessions then take step 3: no active role until the next request re-reads
the store as the user. Redelivery sets the same epoch and changes nothing.
Until the worker applies the event (about a second; longer while the outbox
worker is down) the web session keeps its cached roles; the gateway refuses
the revoked role once it has read the store
([POLICY_STORE.md](POLICY_STORE.md#roles-granted-in-sql-0136)).

## Sessions and password changes

A session's roles are the user's granted roles, named as the session names
them (`session_role`: stored names are folded, the built-in system roles keep
their upper-case names), and its active role is one of them. An
administrator's reset or a password set through the user administration ends
every session of that user: the session epoch is fenced before the store
changes and released after it commits, so an unconfirmed change keeps
sign-in refused rather than leaving old sessions open.
