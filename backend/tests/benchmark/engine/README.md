# Engine workload corpus and benchmark

Tools for Phase C1 of [ADR-001](../../../../docs/architecture/native-engine/ADR-001-engine-strategy.md).
This page covers the query-history extractor (S2). The inventory it feeds is
[WORKLOAD_INVENTORY](../../../../docs/architecture/native-engine/WORKLOAD_INVENTORY.md).

## Run the query-history extractor

The extractor reads Nova query history from PostgreSQL, read-only, and writes a
redacted corpus. Run it on the host that runs the Nova backend, from a checkout
that contains this folder (the main checkout once this change is merged):

```sh
cd backend
uv run python -m tests.benchmark.engine.extract_corpus \
    --principal <an administrator user name> \
    --out <output directory>
```

- `--principal` is the actor recorded on the read transaction. Use an existing
  Nova user with the `ACCOUNTADMIN` role (change it with `--role`). No password is
  needed or used: the actor context is what lets row-level security return
  every user's query events.
- `--since 2026-06-01` limits the history to events on or after a date.
- `--max-rows` caps the number of history rows read (default 500,000).

It prints one line: rows read, rows kept, distinct shapes and dropped rows by
reason.

### What it reads

Settings, by name only. The process reads them from the environment or from
`backend/.env`, the same values the web process uses:

| Setting | Purpose |
|---|---|
| `NOVA_METADATA_HOST`, `NOVA_METADATA_HOSTADDR`, `NOVA_METADATA_PORT` | Where PostgreSQL is |
| `NOVA_METADATA_SSLROOTCERT` | Path of the TLS root certificate file |
| `NOVA_METADATA_PASSWORDS_FILE` or `NOVA_METADATA_PASSWORDS` | Workload login passwords; only the `nova_meta_web` entry is used |
| `NOVA_METADATA_SCHEMA_VERSION`, `NOVA_METADATA_EPOCH` | The schema and epoch the process must match before it reads anything |
| Other `NOVA_METADATA_*` pool and timeout settings | Optional; defaults apply |

Files: the TLS root certificate and the password file named by those settings.

Database access: one `READ ONLY` transaction per page of 5,000 rows, as the
`nova_meta_web` workload login, on `nova_meta.audit_log` rows with
`event_type = 'query'`. Five columns only: `sql_text`, `status`,
`duration_ms`, `file_id` and `event_time`. It never reads user names, roles,
session ids, client addresses, error messages or rewritten SQL, and it writes
nothing to the database.

### What it writes

Two files in `--out`; the directory is created if needed:

- `corpus.jsonl`: one redacted query shape per line, with its workload class,
  statement kind, execution, error and refusal counts, worksheet count,
  p50/p95/max history duration, first and last month, table names and the
  redacted `sql`.
- `summary.json`: rows read, kept and dropped by reason, the time window
  (months), and per-class shares and history p50/p95.

Every string, number, binary and date literal becomes `?s`, `?n` or `?b`, and
IN-lists become `?list`. Comments and optimizer hints are removed. Only the
counts after `LIMIT` and `OFFSET` remain. A statement that may contain a
credential, or that the lexer cannot read, is dropped and only counted. Times
are reduced to the month, and `file_id` only to whether the query came from a
worksheet.

### Verify the output before sharing it

```sh
cd backend
uv run python -m tests.benchmark.engine.verify_corpus <output directory> \
    --forbid <file with one user name per line>
```

The check fails (exit status 1) when:

- a corpus record has a field other than the expected ones, such as a user
  name or session id column;
- a redacted `sql` still contains a literal value;
- any text looks like an IPv4 or IPv6 address, an e-mail address, a UUID, a long
  hexadecimal token (such as a session id) or a JWT;
- any text contains a word from the `--forbid` file. Put the deployment's user
  names there, for example from the Users page; matching ignores case.

Findings are printed as a line number, shape id and kind, never the matched
text. Also skim `corpus.jsonl`: table and column names are kept because the
benchmark needs them. If a name is itself sensitive, delete that line.

After a clean check, share the two files. They go under
`docs/architecture/native-engine/corpus/`.
