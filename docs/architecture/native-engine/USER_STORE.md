# LakeSpace user store (ADR-003 D3.1, D3.2)

Status: active on the LakeSpace engine. With `LAKESPACE_ENGINE=nova`, HTTP sign-in,
role switch and password change go through this store and the gateway
confirms each identity by assertion (see [Product sign-in](#product-sign-in)).
StarRocks, the default engine until the W5 cutover, still authenticates users
on its own path.

## What it holds

Migration `backend/metadata_migrations/0065_nova_users.sql`, in
`lakespace_control.lakespace_meta`:

| Table | Holds |
|---|---|
| `nova_users` | User name, Argon2id password hash, `must_change_password`, `locked`, `failed_sign_ins`, the default role, a revision, and who changed the row and when |
| `nova_user_roles` | One row per user and role, with who granted it and when |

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

## Who can do what

Only the web login (`lakespace_meta_web`) has grants. Forced row security and the
0065 triggers decide what each actor may do.

| Actor | May |
|---|---|
| Administrator (active role `ACCOUNTADMIN`, `SECURITYADMIN`, `user_admin` or `security_admin`, compared folded) | Create and remove users, set passwords, lock and unlock, set the default role, grant and revoke roles, read every user's state |
| The user themself | Read their own state and roles; replace their own password after confirming the current one, which ends a forced change |
| Sign-in (SERVICE actor `nova-sign-in`) | Call `user_sign_in_credential` and `user_sign_in_recorded`; nothing else |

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
  it; the commit advances the security context version.
- **Role lists** (the role picker's choices and role completions) are the
  user's stored roles, read as the signed-in user, who may read only their own
  row. A request without that user bound as its actor is refused, never
  answered from another identity. StarRocks is not asked.
- **Password change** and first-login setup call `change_own_password` as
  the signed-in user, which checks the current password and ends a forced
  change in the same transaction. StarRocks is never asked. Setup therefore
  takes `current_password` on the gateway engine; sign-in there never answers
  `SETUP_REQUIRED`, only `PASSWORD_CHANGE_REQUIRED`, whose form sends it.

`backend/tests/unit/test_nova_sign_in.py` covers each refusal, and
`backend/tests/integration/test_nova_sign_in_e2e.py` runs sign-in, the forced
change, a role switch, the role list and a governed query against the store on PG17 and the
`lakespace-gateway` binary in CI's "LakeSpace gateway end to end" job.

## MySQL proxy sign-in

`backend/app/proxy/engine_login.py`, when the engine is LakeSpace. StarRocks no
longer holds the password, so the relay in `backend/app/proxy/auth.py` has
nothing to relay to; the proxy verifies the password with the same
`LakeSpaceSignIn`, so lockout, audit and timing match the web sign-in.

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
  role named by the `nova_role` connection attribute. The role is fixed for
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
`_attach_nova` with the proxy's CA, as a sandbox does.
`backend/tests/unit/test_proxy_token_tls_login.py` covers the token login's
refusals. `backend/tests/integration/test_metadata_nova_users.py` covers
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

`backend/app/modules/auth/starrocks_import.py` moves StarRocks users into
this store at the W5 cutover (D3.6, W5 plan R5). No password moves:
StarRocks hashes cannot be reused. Each user is created without a password
and with `must_change_password`. They cannot sign in until an administrator
sets a first password, which they must then replace.

```bash
cd backend
python -m app.modules.auth.starrocks_import export --out users.json     # reads StarRocks
python -m app.modules.auth.starrocks_import plan   --export users.json [--default-roles F] [--service-principal NAME ...]
python -m app.modules.auth.starrocks_import apply  --export users.json --actor NAME [...]
python -m app.modules.auth.starrocks_import verify --export users.json --actor NAME [...]
```

**Export.** The export reads StarRocks only, as root, and no LakeSpace metadata.
It reads `SHOW USERS` and the role edges (`sys.role_edges`). For each user's
default roles it opens a root connection, runs `EXECUTE AS` that user and
reads `CURRENT_ROLE()`. That gives the roles the user signs in with.
`information_schema.applicable_roles` cannot be used, because it shows only
the session user's own rows. If any user's roles cannot be read, the export
fails and writes no file. The file (`lakespace-starrocks-users/1`) holds each
user's name, host, roles and default roles, and nothing about authentication.
It is created with owner-only permissions.

**Plan.** The plan reads only the file and writes nothing. Each identity is
`ready`, `skipped` or `held` with a reason:

| Code | When | Result |
|---|---|---|
| `reserved_user` | The user `root` | Skipped. The store refuses it |
| `service_principal` | A service account: the configured task worker (`WORKER_IMPERSONATION_USER`) and stream writer (`STREAM_WRITER_USER`), or the names given with `--service-principal` | Skipped. W5 recreates it as a service principal through the run grant mechanism, not as a user (decision T3) |
| `host_collision` | One name with several hosts | Held. LakeSpace users have no host |
| `host_dropped` | One host other than `%` | Info. The host is not kept |
| `system_role_dropped` | A grant of `root`, `db_admin` or `cluster_admin` | Info. These roles administer StarRocks itself. Dropping one only narrows access |
| `invalid_name`, `invalid_role` | A name the store refuses (`all`, `none`, `default`, a comma) | Held |
| `no_role` | No role is left | Held |
| `default_role_inferred` | No default role, and exactly one role | Info. That role is the default |
| `default_role_ambiguous`, `default_role_missing` | Several default roles, or none among several roles | Held. LakeSpace activates exactly one role, so an ambiguous default fails closed. `--default-roles` (a JSON object from user name to role) records the owner's choice |
| `default_role_not_held` | The chosen default role is not granted | Held |

Role names are folded to lowercase, as the store keeps them.

**Apply.**
- Apply runs as `--actor`, a stored, unlocked user holding `accountadmin`, with `ACCOUNTADMIN` active, such as the first administrator above. The audit trail names that administrator.
- Each ready user gets its own metadata transaction. Apply only creates.
- A user already in the store is left as it is: `present` when it matches the export, `mismatch` when it does not. So the import never removes, demotes or changes a user, and the `ACCOUNTADMIN` protections are never in play.
- A rerun creates nothing new.

**Verify.** Verify reads each ready user back in a read-only transaction and compares their roles and default role with the export. It notes `password_set` for a user who has a password by then.

**Reports.** Every command prints a report (`lakespace-user-import/1`). The report names users, roles, reason codes and the `accountadmin` holders it moves. It never contains a password, a hash or authentication details. The exit code is 0 for `READY`, `APPLIED` or `VERIFIED`, 2 otherwise, and 1 for a refused input.

**In the W5 window (step 4).** The Ranger plan's `CREATE ROLE` statements run first. Then the import writes the users, their direct grants and their default roles. The Ranger plan's `GRANT ROLE ... TO USER` then finds those grants present. Metadata migration 0069 (D1.1) ties user roles to the policy store's roles: `apply` holds a new user whose role is not in the store, with the code `role_not_in_store`, and it never creates roles itself. Apply the Ranger plan's roles first, then run `apply` again.

**Tests.**
- `backend/tests/unit/test_starrocks_user_import.py` covers the plan rules, apply and rerun, verify, the actor check, the export fields and refused inputs.
- `backend/tests/integration/test_metadata_user_import.py` runs on PG17 in CI's metadata job. It covers creation without a password, a stored `accountadmin` holder left unchanged, a refused sign-in, the rerun, audit without a hash, verify, the actor check, and a user held for a role the store lacks.

## Audit

Row changes write `metadata` audit events in the same transaction:

- `CREATE_USER`, `ALTER_USER`, `DROP_USER`, `GRANT_ROLE` and `REVOKE_ROLE`;
- `SIGN_IN_STATE` for the sign-in bookkeeping.

An `ALTER_USER` event lists which facts changed (`password`, `locked`,
`unlocked`, `default_role`, …). No event records a password or a hash.

## Reversal

`backend/metadata_migrations/rollback/0065_nova_users.sql` drops everything
0065 creates. The migrator applies it with `--revert 65` in maintenance (see
`docs/architecture/production-refactor/PG_MIGRATIONS.md`). The audit history
stays.

## Tests

- `backend/tests/integration/test_metadata_nova_users.py`, on PG17 in CI's
  metadata job, covers:
  - grants and row security;
  - sign-in, the stored roles and role folding;
  - the assertion claims;
  - lockout and unlock, rehash and stale attempts;
  - ACCOUNTADMIN protections, including concurrent demotion;
  - audit with no hash in it;
  - other workloads refused;
  - revert and reapply.
- `backend/tests/unit/test_nova_user_store.py` covers the hashing policy and
  its measured cost, identity and assertion refusals, and the sign-in flow's
  transactions and audit.

## Open until cutover

- StarRocks stays the default engine until W5, and on it sign-in still goes to
  StarRocks, as does the MySQL proxy.
- Caller paths open the caller's engine session through the Engine Port,
  which on the gateway engine signs an assertion and ignores the password. The
  role list (`AuthService.get_user_roles`) read StarRocks directly with the
  session password; it reads the user store on the gateway engine from #486.
  Administrative reads through `current_engine().admin(...)` use service
  credentials, not the caller's, and are tracked in
  `ENGINE_PORT_CUTOVER_AUDIT.md`.
- Importing StarRocks users is a cutover task. The tool exists
  ([Importing StarRocks users](#importing-starrocks-users)). It runs in the
  W5 window, after the Ranger plan's roles.
- A role revoked after sign-in stays on open sessions until the session's
  security context version changes, as it does today.


### W5 password history follow-up

Enforce the last-three-passwords rule in the PG user store for creation, administrative reset and self-service change before advertising it in Profile. Cover concurrent changes and confirm the check never exposes a hash or password. Until then, new passwords use 12 to 1024 characters, including a number. Existing sign-ins continue to use their stored verifier.
