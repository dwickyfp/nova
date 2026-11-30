# Identity assertion: Nova app to the Nova gateway

Status: contract agreed with Lane A (2026-11-30) for
[ADR-003](ADR-003-access-protocol-platform.md)
D3.4, roadmap wave W2. Lane C owns the signer (Python app and MySQL proxy) and
Lane A the verifier (`engine/crates/nova-gateway`). Nothing here is active
product behavior: StarRocks is the only engine in the product path until the
W5 cutover. This page defines what one side signs and the other side checks,
so both can be built and tested against the same rules.

## Why an assertion

After cutover the engine no longer authenticates users with engine passwords
(D3.3). The app has already signed the user in against the Nova user store and
holds a Nova session: principal, assigned roles, exactly one active role and a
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
| `typ` | `nova-assertion+jwt` |
| `kid` | Identifier of the signing key, for rotation |

Claims:

| Claim | Meaning | Rule |
|---|---|---|
| `iss` | `nova-app` | Exact match |
| `aud` | `nova-gateway` | Exact match |
| `sub` | Principal: the Nova user name, or the service principal's name | Must exist and be enabled in the user store |
| `kind` | `user` or `service` | A `service` assertion names its `purpose` |
| `role` | The one active role | Must be granted to `sub` now; never empty |
| `scv` | Security context version, an integer ≥ 1 | Bound to the gateway session (see below) |
| `sid` | The Nova session the identity comes from; for service work, the purpose and run | Opaque to the gateway; recorded in its audit |
| `purpose` | Service principals only: `task_worker_impersonation`, `stream_writer`, … | One of the gateway's configured purposes |
| `iat` | Issued at, seconds | Not in the future, allowing 5 seconds of clock skew |
| `exp` | Expiry, seconds | At most 60 seconds after `iat` |
| `jti` | 128 random bits, base64url | Accepted once; the gateway keeps used IDs until they expire |

No claim carries a password, an engine credential, a storage credential or a
policy body. Unknown claims are rejected, so a new claim needs both sides to
change together.

## Transport

The assertion goes in the Flight SQL `Handshake` as
`authorization: Nova-Assertion <jws>`, on the Compose-internal network with
TLS (ADR-003 addendum, item 1). The gateway checks it with an
`AssertionVerifier`, a trait separate from the password `Authenticator`
(#316). On success it answers like a password sign-in: one `NovaSession` and
an opaque bearer token. The session's `Principal` carries `user`, `role`,
`kind`, `scv`, `sid` and `purpose` from the assertion. The bearer token stays
opaque: `scv` lives on the server-side session and in audit records, never in
the token. Basic sign-in (#316) stays for tests until W3 replaces it with the
Nova user store.

Gateway sessions have a fixed lifetime (#316). When a statement returns
`Unauthenticated` because the session expired, the caller signs a fresh
assertion and opens a new session. A statement whose outcome is unknown is
never replayed on the new session (root AGENTS.md, state and effects).

## Verification order

The gateway checks, in this order, and stops at the first failure:

1. The header is exactly the one above and `kid` names a configured public key.
2. The signature verifies.
3. `iss`, `aud`, `iat`, `exp` and the 60-second lifetime hold, and `iat` is
   not earlier than the gateway process's start.
4. `jti` has not been used. Used IDs are kept in gateway memory until their
   `exp`; the cache is not persisted, which the start-time rule in step 3
   makes safe across a restart.
5. `sub` exists and is enabled; a `service` assertion names a configured
   purpose for that principal.
6. `PolicyProvider::may_activate(sub, role)` allows exactly that role: an
   exact match, with no role hierarchy, default-role or case substitution.

Every failure returns `Unauthenticated` with the same message, "invalid
identity assertion". The reason (for example `expired`, `replayed`,
`role_not_granted`) goes only to the gateway's audit record, with `sub`, `kid`,
`jti` and `sid`, never the token.

## Security context version

`scv` increases when a Nova session's identity changes; today that is a role
switch (`SessionStore.set_active_role` in `backend/app/core/redis.py`). A
gateway session is bound to the `scv` it was opened with:

- The app opens a new gateway session, with a new assertion, when the Nova
  session's `scv` changes, and closes the old one. It never reuses a gateway
  session across versions.
- A session opened by assertion refuses `USE ROLE`. Its role is the
  assertion's role; a role switch goes through Nova, which raises `scv` and
  signs a new assertion for a new session. The gateway enforces this; a
  session opened by Basic sign-in (tests only) is not affected.
- The gateway records `scv` on the session and returns it in its audit
  records. It does not keep its own copy of the Nova session store.
- Revocation does not depend on `scv`: under D1 the policy engine checks the
  current grants on every statement, so a revoked role stops working at the
  next statement, whatever session it runs on.

## Keys

- The signing key is an Ed25519 private key that only Nova's app processes
  hold: the API, the MySQL proxy and the workers. It is resolved through the
  existing secret resolution. It never reaches notebooks, Python or MCP
  execution, sandboxes, logs, responses or the frontend.
- The gateway holds only public keys, keyed by `kid`. Rotation adds the new
  public key to the gateway first, then switches the app to the new private
  key, then removes the old public key after the longest assertion lifetime
  has passed.
- The key pair is per deployment and lives in the deployment file outside Git
  (root AGENTS.md, runtime and deployment).

## Callers

| Caller | `kind` | `sub` and `role` | Gateway session lifetime |
|---|---|---|---|
| MySQL proxy (port 4406) | `user` | The signed-in client and its active role | One per client connection; closed when the connection closes |
| API, Studio, Dataviz | `user` | The request's Nova session | Per request, or pooled by `(sub, role, scv, sid)` |
| Notebook data tokens | `user` | The token's principal and role, through the proxy | As for the proxy |
| Task worker impersonation | `service` | The bound execution account and role; `purpose` `task_worker_impersonation` | One per task operation |
| Stream writer | `service` | The stream writer account; `purpose` `stream_writer` | One per capture |

The Engine Port is where the app builds assertions: a Nova implementation of
`connect_as_caller` and `connect_as_service_principal` signs one and opens the
gateway session. No other code signs assertions.

## Tests both sides run

The same vectors, checked in under `engine/crates/nova-gateway/tests/` and
`backend/tests/unit/`, are signed by the Python signer and verified by the
gateway:

- a valid user assertion and a valid service assertion open a session;
- an assertion signed by an unknown `kid`, or with `alg` other than `EdDSA`,
  is refused;
- an expired one, one whose lifetime is over 60 seconds, one issued in the
  future, and one replayed `jti`, are refused;
- an assertion issued before the gateway started is refused;
- an unknown or disabled `sub`, an empty or ungranted `role`, a role that
  differs from the granted one only in case, an unknown claim, and a service
  assertion without a configured purpose, are refused;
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
