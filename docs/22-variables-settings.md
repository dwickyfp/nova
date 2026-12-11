# Module 22: Variables & Settings

> Manage session and account parameters.

> **Implementation status.** The LakeSpace engine has six parameters
> ([DDL grammar](architecture/native-engine/grammar/ddl.md), section 8).
> StarRocks session and global variables (`query_timeout`, `exec_mem_limit`,
> `pipeline_dop`, `enable_spill`, `enable_query_queue`, … and the statements
> `SHOW [GLOBAL] VARIABLES`, `SET [SESSION|GLOBAL] x = v`) were removed with
> StarRocks at the W5 cutover. LakeSpace has no `SET x = v` statement.

---

## Parameters

### Key Parameters

| Parameter | Value | Description |
|-----------|-------|-------------|
| `TIMEZONE` | string | Time zone of the session |
| `QUERY_TAG` | string | Tag recorded with each query |
| `STATEMENT_TIMEOUT` | duration, such as `30 SECONDS` | Longest time a statement may run |
| `DATE_OUTPUT_FORMAT` | string | How `DATE` values are shown |
| `TIMESTAMP_OUTPUT_FORMAT` | string | How `TIMESTAMP` values are shown |
| `BINARY_OUTPUT_FORMAT` | `HEX`, `BASE64` or `UTF8` | How binary values are shown |

Each parameter resolves account, then user, then session. No parameter
changes parsing, name binding, typing or whether an operation is
deterministic.

### Operations

```sql
-- What this session resolves to
DESCRIBE SESSION;

-- Set and reset for this session
ALTER SESSION SET STATEMENT_TIMEOUT = 600 SECONDS;
ALTER SESSION UNSET STATEMENT_TIMEOUT;

-- User-level default
ALTER USER alice SET TIMEZONE = 'Asia/Jakarta';

-- Account-level default (ACCOUNTADMIN only)
ALTER ACCOUNT SET QUERY_TAG = 'prod';
```

---

## Password policies

LakeSpace users live in LakeSpace's own user store, not in the engine
([user store](architecture/native-engine/USER_STORE.md)). Its rules are fixed,
not settings: new passwords have 8 to 1,024 characters, and the tenth failed
sign-in in a row locks the user until an administrator unlocks them (never the
last usable `ACCOUNTADMIN`). There is no password expiry, history or
complexity setting, and no password policy page or API.

---

## LakeSpace UI

### Variables Browser

The admin settings page reads `GET /api/v1/variables` (`scope`, `search`,
`limit`, `offset`) and writes with `POST /api/v1/variables/set`
(`scope`, `name`, `value`, `reset`):

- **Session** lists the six parameters with the values `DESCRIBE SESSION`
  returns in the caller's own session; LakeSpace never caches or invents a
  value.
- **Global** lists nothing and says why: no statement reads the account
  level on its own.
- **Set** runs `ALTER SESSION SET`, `ALTER SESSION UNSET` (reset) or
  `ALTER ACCOUNT SET` as the caller, through the query pipeline, so the engine
  decides who may change the account and the change is audited.
- Each request opens its own session, so a session value set here applies to
  that request only and does not carry into later queries; use
  `ALTER SESSION` in a worksheet, or `ALTER USER` / `ALTER ACCOUNT`, for a
  value that lasts.

### Network Policy

Not available. The LakeSpace SQL grammar has no `NETWORK POLICY` object and
LakeSpace has no IP allow or block list for sign-ins. Restrict access at the
network in front of the deployment.
