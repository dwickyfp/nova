# Architecture 07: MySQL Protocol Proxy

> LakeSpace exposes a MySQL protocol endpoint so clients can connect directly (like Snowflake).
> Any MySQL client (CLI, JDBC, Python, dbt) can connect to `lakespace.example.com:4406` and use @stage syntax transparently.

---

## Concept

Snowflake exposes `account.snowflakecomputing.com:443` — clients connect with standard JDBC/ODBC. LakeSpace does the same with MySQL protocol:

```
Client (any MySQL client)
    → connects to lakespace.example.com:4406 over TLS
    → LakeSpace Proxy signs the user in against the LakeSpace user store
    → Proxy opens a LakeSpace gateway session for that user and role
      (Flight SQL over TLS, identity assertion, no password)
    → Each statement runs through QueryService (@stage → FILES() + creds,
      ACCOUNTADMIN guard, audit) on that gateway session
    → Results streamed back to client
```

**Client sees:** A MySQL-compatible endpoint with @stage superpowers.
**LakeSpace does:** Auth + SQL rewrite + audit + proxy.

Until the W5 cutover (7 December 2026) the proxy relayed StarRocks' login and
forwarded SQL to StarRocks FE on port 9030. StarRocks was removed; the proxy
now talks only to the LakeSpace gateway.

---

## Architecture

```
┌─ Client ──────────────────────────────────────────────────┐
│                                                            │
│  mysql -h lakespace.example.com -P 4406 -u analyst -p     │
│  pymysql.connect(host="lakespace.example.com", port=4406) │
│  jdbc:mysql://lakespace.example.com:4406/DATALAKE         │
│  dbt: host: lakespace.example.com, port: 4406             │
│                                                            │
└──────────────────────────┬─────────────────────────────────┘
                           │ MySQL protocol over TLS (port 4406)
                           ▼
┌──────────────────────────────────────────────────────────┐
│                 LakeSpace MySQL Proxy                      │
│                                                            │
│  1. Accept MySQL connection, require the TLS upgrade      │
│  2. Sign in against the PG user store (lakespace_meta)    │
│  3. Open a gateway session by identity assertion          │
│  4. Receive SQL commands                                  │
│  5. QueryService: @stage → FILES() + creds, guard, audit  │
│  6. Stream results to client                              │
│  7. Audit log → lakespace_meta.audit_log (PostgreSQL)     │
│                                                            │
└──────────────────────────┬─────────────────────────────────┘
                           │ Flight SQL over TLS (port 32010,
                           │ Docker network only)
                           ▼
┌──────────────────────────────────────────────────────────┐
│              LakeSpace gateway (lakespace-gateway)         │
│                                                            │
│  Iceberg tables in the Polaris catalog                    │
│  Authorization from the LakeSpace policy store            │
│                                                            │
└──────────────────────────────────────────────────────────┘
```

---

## Client Connection Examples

Every connection must use TLS; a client that does not upgrade is refused
(error 3159) before it sends a password. Clients verify the proxy's
certificate against the CA the engine bootstrap issues (or a deployment's own
certificate). A client may ask for one of its assigned roles with the
`lakespace_role` connection attribute; otherwise the session uses the user's
default role.

### MySQL CLI

```bash
$ mysql -h lakespace.example.com -P 4406 -u analyst -p --ssl-mode=REQUIRED

MySQL> USE DATALAKE.bronze;
MySQL> SELECT * FROM @stage1.data.csv LIMIT 10;
+----+--------+--------+
| id | name   | amount |
+----+--------+--------+
|  1 | Andi   | 150000 |
|  2 | Budi   | 230000 |
|  3 | Citra  |  89000 |
+----+--------+--------+

MySQL> SHOW TABLES;
MySQL> SHOW DATABASES;
MySQL> SELECT COUNT(*) FROM orders;
```

### Python (pymysql)

```python
import pymysql

conn = pymysql.connect(
    host="lakespace.example.com",
    port=4406,
    user="analyst",
    password="***",
    database="DATALAKE",
    ssl={"ca": "/path/to/lakespace-ca.crt"},  # TLS is required
)

with conn.cursor() as cur:
    # @stage syntax works transparently
    cur.execute("SELECT * FROM @stage1.data.csv LIMIT 10")
    for row in cur.fetchall():
        print(row)

    # Standard SQL also works
    cur.execute("SELECT COUNT(*) FROM orders")
    print(cur.fetchone())
```

### Python (SQLAlchemy)

```python
from sqlalchemy import create_engine

engine = create_engine(
    "mysql+pymysql://analyst:***@lakespace.example.com:4406/DATALAKE",
    connect_args={"ssl": {"ca": "/path/to/lakespace-ca.crt"}},
)

import pandas as pd
df = pd.read_sql("SELECT * FROM @stage1.data.csv", engine)
```

### JDBC (DataGrip, DBeaver, Tableau)

```
JDBC URL:  jdbc:mysql://lakespace.example.com:4406/DATALAKE?sslMode=REQUIRED
Username:  analyst
Password:  ***

-- @stage syntax works in SQL editor:
SELECT * FROM @stage1.data.csv LIMIT 100;
```

### dbt (analytics engineering)

```yaml
# profiles.yml
my_project:
  target: dev
  outputs:
    dev:
      type: mysql
      host: lakespace.example.com
      port: 4406
      username: analyst
      password: "{{ env_var('LAKESPACE_PASSWORD') }}"
      database: DATALAKE
      schema: bronze
```

```sql
-- models/staging/stg_payments.sql
-- @stage syntax in dbt models!
SELECT * FROM @stage1.data_pembayaran.csv
```

---

## Implementation

### Proxy Server Core

The proxy lives in `backend/app/proxy/` ([README](../backend/app/proxy/README.md)):

| File | Responsibility |
|---|---|
| `server.py` | Accept loop, `PROXY_MAX_CONNECTIONS` limit, lifecycle |
| `connection.py` | One client connection, from handshake to `COM_QUIT` |
| `engine_login.py` | TLS upgrade, sign-in against the user store, data-token login, the client's gateway session |
| `protocol.py` | Wire codec: framing, handshake, OK/ERR/EOF, result sets; no I/O |
| `session.py` | Per-connection `SET`/`USE`/database context, user variables, statement splitting |
| `executor.py` | Bridges statements to `QueryService` and results back to the wire |
| `system_variables.py` | Fixed answers for `@@` system variables, which the gateway does not have |

A connection goes through these steps:

1. The proxy writes the handshake, offering `caching_sha2_password`, and
   requires the client's TLS upgrade (`PROXY_TLS_CERT_FILE`,
   `PROXY_TLS_KEY_FILE`). A client that does not upgrade gets error 3159.
2. It always asks for full authentication, so the client sends its password
   over TLS. `engine_login.sign_in` verifies it with `LakeSpaceSignIn`, the
   same check as the web sign-in (lockout, audit and timing match). A wrong
   password or unknown user is 1045; a forced password change is 1862 and must
   be done in the web app.
3. `engine_login.open_engine_session` opens the client's own gateway session
   through `current_engine().connect_as_caller(...)`, signed in by identity
   assertion for the user's default role or the requested `lakespace_role`.
   The gateway checks the assertion and the role grant itself.
4. Each `COM_QUERY` (and the binary prepared-statement commands) goes to
   `ProxyQueryExecutor`, which runs it through `QueryService.execute_statements`
   on that gateway session. Results stream back in batches.

A notebook or task sandbox signs in with a short-lived data token instead of a
password, from `NOTEBOOK_SANDBOX_NETWORKS` only; its role follows the
LakeSpace session the token was minted for.

### Protocol Helpers

A simplified sketch of the wire codec from the original design; the real
codec is `backend/app/proxy/protocol.py`.

```python
# proxy/protocol.py

class MySQLProtocol:
    """MySQL wire protocol helpers."""
    
    def _generate_scramble(self) -> bytes:
        """Generate random scramble for auth challenge."""
        import os
        return os.urandom(20)
    
    def _build_packet(self, seq_id: int, payload: bytes) -> bytes:
        header = len(payload).to_bytes(3, "little") + seq_id.to_bytes(1, "little")
        return header + payload
    
    async def _read_packet(self, reader) -> bytes:
        header = await reader.readexactly(4)
        length = int.from_bytes(header[:3], "little")
        if length == 0:
            return b""
        return await reader.readexactly(length)
    
    async def _send_handshake(self, writer, conn_id: int, scramble: bytes):
        payload = b"\x0a"  # protocol version
        payload += b"8.0.33-LakeSpace\x00"  # server version
        payload += struct.pack("<I", conn_id)
        payload += scramble[:8]
        payload += b"\x00"
        payload += struct.pack("<H", 0xF7FF)  # capabilities
        payload += b"\x21"  # charset utf8
        payload += struct.pack("<H", 0x0002)  # status
        payload += struct.pack("<H", 0x00FF)
        payload += b"\x15"
        payload += b"\x00" * 10
        payload += scramble[8:] + b"\x00"
        payload += b"caching_sha2_password\x00"
        writer.write(self._build_packet(0, payload))
        await writer.drain()
    
    async def _send_ok(self, writer, affected_rows: int = 0):
        payload = b"\x00"  # OK marker
        payload += affected_rows.to_bytes(1, "little")
        payload += b"\x00"  # last insert id
        payload += struct.pack("<H", 0x0002)  # status
        payload += b"\x00\x00"  # warnings
        writer.write(self._build_packet(1, payload))
        await writer.drain()
    
    async def _send_error(self, writer, code: int, message: str):
        payload = b"\xff"  # ERROR marker
        payload += struct.pack("<H", code)
        payload += b"\x23"  # sqlstate marker
        payload += b"HY000"
        payload += message.encode("utf-8")
        writer.write(self._build_packet(1, payload))
        await writer.drain()
    
    async def _send_resultset(self, writer, columns: list, rows: list):
        # Column count
        col_count = len(columns)
        writer.write(self._build_packet(1, col_count.to_bytes(1, "little")))
        
        # Column definitions
        for i, col_name in enumerate(columns):
            payload = b"\x03def\x00\x00\x00"  # catalog, schema, table, org_table
            payload += col_name.encode("utf-8") + b"\x00"
            payload += col_name.encode("utf-8") + b"\x00"
            payload += b"\x0c"  # length of fixed-length fields
            payload += struct.pack("<H", 33)  # charset utf8
            payload += struct.pack("<I", 256)  # column length
            payload += b"\xfd"  # type = VARCHAR
            payload += struct.pack("<H", 0)  # flags
            payload += b"\x00"  # decimals
            payload += b"\x00\x00"
            writer.write(self._build_packet(i + 2, payload))
        
        # EOF
        writer.write(self._build_packet(col_count + 2, b"\xfe\x00\x00\x00\x00"))
        
        # Rows
        for row_idx, row in enumerate(rows):
            payload = b""
            for val in row:
                if val is None:
                    payload += b"\xfb"  # NULL
                else:
                    val_bytes = str(val).encode("utf-8")
                    payload += len(val_bytes).to_bytes(1, "little") + val_bytes
            writer.write(self._build_packet(row_idx % 256, payload))
        
        # EOF after rows
        writer.write(self._build_packet((row_idx + 1) % 256, b"\xfe\x00\x00\x00\x00"))
        await writer.drain()
    
    def _parse_handshake_response(self, data: bytes) -> tuple:
        """Parse client handshake response to extract username and database."""
        pos = 4  # skip capability flags
        # ... parse MySQL handshake response
        # Extract username (null-terminated string)
        username_end = data.index(b"\x00", pos)
        username = data[pos:username_end].decode("utf-8")
        
        # Database may follow
        database = ""
        if len(data) > username_end + 1:
            db_start = username_end + 1
            try:
                db_end = data.index(b"\x00", db_start)
                database = data[db_start:db_end].decode("utf-8")
            except ValueError:
                pass
        
        return username, database
```

### Startup Integration

The proxy is embedded in the API process only when `PROXY_ENABLED` is set and
`LAKESPACE_PROCESS_ROLE` is `all`. The `web` and `query` roles of a split deployment
never open the MySQL port; `python -m app.proxy` serves it as its own process
([HOW_TO_RUN.md](../HOW_TO_RUN.md)); `dev.sh` runs it that way on 4406. The
proxy starts in the API lifespan (`backend/app/main.py`) after startup has
checked the control metadata; it creates no tables. It does not start on the
gateway engine without `PROXY_TLS_CERT_FILE` and `PROXY_TLS_KEY_FILE`.

---

## Config

```yaml
# lakespace.yaml
proxy:
  enabled: true
  host: "0.0.0.0"
  port: 4406
  max_connections: 100
  read_timeout: 300
  max_rows: 0                 # 0 = no cap; a capped result is refused, never truncated
```

TLS and the gateway are set by environment: `PROXY_TLS_CERT_FILE`,
`PROXY_TLS_KEY_FILE` (and `PROXY_TLS_CA_FILE` for sandboxes that verify the
proxy), `LAKESPACE_GATEWAY_LOCATION`, `LAKESPACE_GATEWAY_TLS_ROOT_CERTS` and the
identity assertion key (`LAKESPACE_ASSERTION_SIGNING_KEY`,
`LAKESPACE_ASSERTION_KEY_ID`).

---

## What Gets Rewritten vs Passthrough

| SQL | Proxy Behavior |
|-----|---------------|
| `SELECT * FROM @stage1.file.csv` | Rewrite → FILES() + creds → gateway |
| `SELECT * FROM table_name` | Through `QueryService` → gateway |
| `CREATE TABLE ...` | Through `QueryService` → gateway |
| `INSERT INTO table SELECT * FROM @stage1.file.csv` | Rewrite stage part → gateway |
| `SHOW DATABASES` | Run, then hide `LAKESPACE_SYSTEM`, `information_schema`, `sys`, `_statistics_` |
| `SHOW TABLES` | Through `QueryService` → gateway |
| `USE database` | Checked by the gateway, tracked in the proxy session, re-selected before each statement |
| `SET @var = value` | Tracked in the proxy session and substituted into later statements |
| `SELECT @@var` / `SET @@var` | Answered by the proxy from fixed values; the gateway has no MySQL system variables |
| `SET ROLE` / `USE ROLE` | Same role: accepted. Another role: refused (1235), reconnect with `lakespace_role` |
| `COM_PING` | Respond OK directly |

---

## Audit Logging

Every statement through the proxy is audited by `QueryService`, the same write
the HTTP API uses (`app/common/audit.py`), into `lakespace_meta.audit_log` in
PostgreSQL with the principal, active role and security context version.
Storage credentials are redacted before anything is written. Sign-in attempts
are audited by the user store (`SIGN_IN`), and a refused data-token login as
`NOTEBOOK_PROXY_LOGIN`.

---

## Deployment

### Docker Compose

In the local stack (`docker/docker-compose-engine.yml`) the proxy is embedded
in `lakespace-backend`, which publishes 4406. A split deployment runs it as its
own service; the production template (`deploy/production/compose.yaml`) has
this shape:

```yaml
services:
  lakespace-proxy:
    command: ["python", "-m", "app.proxy"]
    environment:
      PROXY_ENABLED: "true"
      PROXY_TLS_CERT_FILE: /lakespace-engine/tls/proxy.crt
      PROXY_TLS_KEY_FILE: /lakespace-engine/tls/proxy.key
      # plus the app environment: gateway location, assertion key, metadata login

  lakespace-gateway:
    # Flight SQL, TLS on 32010 inside the Docker network; no host port
```

The engine bootstrap issues the proxy's certificate with the gateway's
(`docker/lakespace-engine/README.md`, "TLS").

### Nginx (production)

```nginx
# Web UI
server {
    listen 443 ssl;
    server_name lakespace.example.com;
    location / {
        proxy_pass http://lakespace-web:8000;
    }
}

# MySQL Proxy — TCP passthrough; TLS ends at the proxy itself
stream {
    upstream lakespace_proxy {
        server lakespace-proxy:4406;
    }
    server {
        listen 4406;
        proxy_pass lakespace_proxy;
    }
}
```

---

## Client Compatibility

| Client | Works | Notes |
|--------|-------|-------|
| mysql CLI | ✅ | `mysql -h lakespace.example.com -P 4406 -u analyst -p --ssl-mode=REQUIRED` |
| pymysql | ✅ | Standard Python MySQL driver |
| mysql-connector-python | ✅ | Oracle's Python driver |
| SQLAlchemy | ✅ | `mysql+pymysql://...` |
| JDBC (MySQL driver) | ✅ | DataGrip, DBeaver, Tableau, etc. |
| dbt | ✅ | `type: mysql` profile |
| Grafana | ✅ | MySQL data source |
| pandas | ✅ | `pd.read_sql()` with pymysql |
| Node.js mysql2 | ✅ | Standard MySQL driver |
| Go go-sql-driver | ✅ | Standard MySQL driver |

**Any MySQL-compatible client that supports TLS and `caching_sha2_password` can connect to LakeSpace.**

---

## Security

| Concern | Solution |
|---------|---------|
| Password in transit | The proxy itself requires TLS (`PROXY_TLS_CERT_FILE`, `PROXY_TLS_KEY_FILE`) and refuses plaintext logins; notebook and task sandboxes verify it against `PROXY_TLS_CA_FILE` (or the self-signed certificate) |
| Password storage | Verified once per connection against the user store with `caching_sha2_password` full authentication over TLS, never stored or logged ([USER_STORE.md](architecture/native-engine/USER_STORE.md#mysql-proxy-sign-in)). The gateway session is opened by identity assertion, with no password |
| SQL injection | Prepared-statement values are bound as escaped SQL literals by the proxy, and every statement goes through `QueryService` and the gateway's parser |
| Audit | Every statement logged to `lakespace_meta.audit_log` by `QueryService` |
| Rate limiting | Implement in proxy (max queries/minute per user) |
| Connection limits | Configurable `max_connections` (`PROXY_MAX_CONNECTIONS`) |
| Authorization | The gateway enforces the policy store for the connection's one active role |

---

## Summary

```
lakespace.example.com:4406 (TLS)  →  LakeSpace MySQL Proxy  →  LakeSpace gateway :32010 (Flight SQL, TLS)
                      ├── Auth (PG user store)
                      ├── Identity assertion (one active role)
                      ├── SQL rewrite (@stage → FILES())
                      ├── Audit logging
                      └── Authorization enforced by the gateway (policy store)

Any MySQL client can connect. @stage syntax works transparently.
```
