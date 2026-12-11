# Module 18: Authentication & Authorization

> LakeSpace authenticates users against its own PG user store. The app signs
> each user's identity into a short-lived assertion for the LakeSpace gateway,
> which authorizes every statement from the policy store. First login forces a
> password change.

StarRocks user login was removed with StarRocks at the W5 cutover (owner
decision, 7 December 2026). There is no engine user or engine password any
more. Design references: [user store](architecture/native-engine/USER_STORE.md),
[identity assertion](architecture/native-engine/IDENTITY_ASSERTION.md),
[policy store](architecture/native-engine/POLICY_STORE.md).

---

## Auth Model

| User | Password | Purpose | Access |
|------|----------|---------|--------|
| First administrator (for example `lakespace_admin`) | Random temporary password from `first_admin`, changed on first sign-in | Application admin | `accountadmin` |
| Other users | Set by an administrator, changed on first sign-in | Per-role access | Roles and grants in the policy store, enforced by the gateway |
| Service principals (`task_worker`, `svc_syntax`, ...) | None | App workloads | Their own identity and purpose, checked by the gateway |

Users live in `lakespace_control.lakespace_meta`: `lakespace_users` (name,
Argon2id password hash, `must_change_password`, `locked`, failed sign-ins,
default role) and `lakespace_user_roles`. No login can read the password hash
column; sign-in reads it only through the `user_sign_in_credential` function.
`root` is refused as a user name, and `root` and `lakespace_admin` are
protected from removal and impersonation.

---

## First Login Flow

```
Step 1: Install
  The metadata migrator creates lakespace_meta (no user yet).
  An operator creates the first administrator:
    cd backend
    python -m app.modules.auth.first_admin --user lakespace_admin --password-out FILE
  → user with accountadmin as its only and default role
  → random temporary password written only to FILE (mode 600), must_change_password
  → grants accountadmin and ai_search USAGE, CREATE SCHEMA on the engine database

Step 2: User opens LakeSpace
  Login: lakespace_admin / <password from FILE>

Step 3: API detects the forced change
  The user store reports must_change_password
  → status PASSWORD_CHANGE_REQUIRED, no gateway session yet

Step 4: Force password change
  UI shows the password form (the current password is the one just typed):
  ┌─────────────────────────────────────────────┐
  │  Please set a new password before continuing.│
  │                                              │
  │  New Password:     [••••••••••••]            │
  │  Confirm Password: [••••••••••••]            │
  │                                              │
  │  [Set Password & Continue]                   │
  └─────────────────────────────────────────────┘

Step 5: Password changed
  UI calls POST /api/v1/auth/change-password
  → change_own_password in the user store, as the signed-in user, checks the
    current password and ends the forced change in one transaction
  UI signs in again with the new password and enters LakeSpace

Step 6: Create other users
  On the Users page, or in SQL:
    CREATE USER analyst DEFAULT_ROLE = read_only;
  then set the password on the Users page.
```

Delete the password file after handing the password over. A rerun of
`first_admin` for the same user changes nothing.

---

## Authentication Implementation

All routes are under `/api/v1/auth` (`backend/app/modules/auth/router.py`,
`service.py`, `user_store.py`).

### Login Endpoint

`POST /api/v1/auth/login`:

1. `LakeSpaceSignIn.authenticate` reads the credential as the sign-in service
   actor, verifies the password (Argon2id, in a worker thread) and records the
   outcome. A wrong password and an unknown user both answer 401; ten failures
   in a row lock the user until an administrator unlocks them; a store outage
   answers 503 ("sign-in unavailable").
2. The app creates a Redis session with the user's roles, the default role as
   the active role and security context version 1. The session holds **no
   password**.
3. Unless a password change is required, the app opens one gateway session
   for that identity. The gateway checks the assertion and its own role grant;
   a refusal (401) or a gateway outage (503) deletes the new session.
4. The response carries a JWT (`sub`, `sid`, `exp`) and a status:
   `AUTHENTICATED`, or `PASSWORD_CHANGE_REQUIRED` for a user who must change
   their password first.

Every attempt writes an `authentication` audit event (`SIGN_IN`, `SUCCESS` or
`REFUSED`), and a successful login also writes a `LOGIN` event.

### Setup and Password Change

- `POST /api/v1/auth/change-password` changes the signed-in user's own
  password: the user store checks the current password and ends a forced
  change in the same transaction. The forced first-login change uses it too.
- `POST /api/v1/auth/setup` remains for the bootstrap administrator's
  first-login setup (current password required; it also marks setup
  complete). Sign-in on the gateway never answers `SETUP_REQUIRED`, only
  `PASSWORD_CHANGE_REQUIRED`, so the normal first login goes through
  `change-password`.
- New passwords have 12 to 1,024 characters, including a number
  (`app/modules/auth/passwords.py`).

### Sessions

- Sessions live in Redis (`app/core/redis.py`) for `SESSION_TTL_SECONDS`
  (3600 by default), refreshed on activity. The access token expires after
  `ACCESS_TOKEN_EXPIRE_MINUTES` (60 by default).
- `POST /api/v1/auth/renew` exchanges a token, even one expired within the
  last 12 hours, for a fresh one while its Redis session lives. Renewal does
  not extend the session.
- `POST /api/v1/auth/logout` deletes the session and the person's MCP
  sign-ins.
- `GET /api/v1/auth/me` returns the session; `GET /api/v1/auth/profile/sessions`
  lists the person's console sign-ins and
  `POST /api/v1/auth/profile/sessions/revoke` ends them.
- An administrator's password reset ends every session of that user.

### Identity Assertion to the Gateway

The app never sends a user password to the engine. For each gateway session it
signs a compact JWS (Ed25519, `typ: lakespace-assertion+jwt`, lifetime at most
60 seconds) naming the principal (`sub`), the one active role, the security
context version (`scv`) and the LakeSpace session (`sid`), and sends it in the
Flight SQL handshake. The gateway verifies the signature and key ID, the
claims and lifetime, that the token is not replayed, that the principal exists
and is enabled, and that the role is granted now. The signing key is
`LAKESPACE_ASSERTION_SIGNING_KEY` (with `LAKESPACE_ASSERTION_KEY_ID`); the
gateway holds only the public half. See
[IDENTITY_ASSERTION.md](architecture/native-engine/IDENTITY_ASSERTION.md).

---

## User Management

Administrators manage users on the Users page or through `/api/v1/users`
(list, create, update, password reset, lock, drop, roles, grants). In SQL,
`CREATE USER`, `ALTER USER ... SET DEFAULT_ROLE / MUST_CHANGE_PASSWORD /
DISABLED` and `DROP USER` are applied to the user store by the app
(`app/modules/auth/user_ddl.py`); SQL never carries a password. See
[Module 11](11-user-access-control.md).

---

## RBAC Enforcement

The gateway enforces roles, the role hierarchy, privileges, ownership, and row
access and masking policies from the policy store on every statement; see
[Module 29](29-ranger-access-control.md). Each session has exactly one active
role. A web role switch (`POST /api/v1/auth/switch-role`) checks that the user
holds the role, has the gateway confirm it, and then advances the session's
security context version, so gateway sessions and caches of the previous role
are never reused. `GET /api/v1/auth/roles` lists the user's stored roles.

### UI Adapts to Privileges

```
admin (accountadmin):
  [Create Table] [Drop Table] [Insert Data] [Create User] [All Features]

analyst (SELECT only):
  [Browse Tables] [Run Queries] [View Results]
  (Create/Insert/Drop buttons hidden)
```

---

## ACCOUNTADMIN Guardrails

**ACCOUNTADMIN is the system admin role. It MUST NEVER be dropped, renamed, or revoked.**

### Why

If `ACCOUNTADMIN` were dropped or emptied:
- No user could administer roles and grants
- No new users could be given meaningful access
- The system would be effectively locked

### Enforcement

- The policy store refuses to drop or comment `accountadmin` or revoke roles
  from it ("protected role"); only an `ACCOUNTADMIN` actor grants or revokes
  `accountadmin`, and the last usable holder can never be locked, removed or
  demoted.
- The app's SQL guard (`app/common/sql_guard.py`) refuses `DROP ROLE`,
  `ALTER ROLE` and `REVOKE ... FROM ROLE` on `ACCOUNTADMIN`, after stripping
  comments, so obfuscated forms are caught too.
- Role comparisons go through `app/common/roles.py`, because sessions fold
  role names to lower case.

### Admin UI

- ACCOUNTADMIN role row shows NO delete/edit button
- Tooltip: "System role — cannot be modified"

---

## Security Rules

| Rule | Implementation |
|------|---------------|
| Engine not exposed externally | The gateway listens only on the Docker network (TLS, port 32010, no host port) |
| No default password | The first administrator gets a random temporary password and must change it |
| Password strength | 12 to 1,024 characters, including a number |
| Password storage | Argon2id hashes in the user store; the hash column cannot be read by any login |
| No password in sessions | Sessions hold no password; the gateway gets a signed identity assertion |
| No credential in API responses | Passwords never returned in JSON |
| Lockout | Ten failed sign-ins in a row lock the user (never the last usable `accountadmin` holder) |
| Audit logging | Every sign-in attempt logged |
| ACCOUNTADMIN immutable | Policy store and SQL guard block DROP/REVOKE on ACCOUNTADMIN |

---

## MySQL Proxy Auth

The MySQL proxy (port 4406) signs clients in against the same user store, with
the same lockout, audit and timing as the web sign-in
(`backend/app/proxy/engine_login.py`):

```bash
# Connect via LakeSpace MySQL Proxy (TLS required)
mysql -h localhost -P 4406 -u lakespace_admin -p --ssl-mode=REQUIRED

# 1. Proxy requires a TLS upgrade before any credential (error 3159 otherwise)
# 2. caching_sha2_password, always full authentication: the client sends the
#    password over TLS and the proxy verifies it with LakeSpaceSignIn
# 3. Success → the proxy opens a gateway session by identity assertion for the
#    default role, or the role in the lakespace_role connection attribute
# 4. Failure → 1045 "Access denied"; a forced password change → 1862
#    (change it in the web app)
```

The proxy's TLS certificate and key come from `PROXY_TLS_CERT_FILE` and
`PROXY_TLS_KEY_FILE`. Notebook and task sandboxes sign in with a short-lived
data token instead of a password. See
[Architecture 07](arch-07-mysql-proxy.md).

---

## LDAP Support

Not available. LDAP login was a StarRocks feature and went with it; the PG user
store supports password sign-in only.
