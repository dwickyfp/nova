# ADR-004: Spark Connect on the LakeSpace gateway

- Status: **proposed** (M7-S0 output, 2026-12-04). It awaits the owner's
  decision before M7a starts, after W5. Nothing in it is active product
  behavior: the gateway serves Spark Connect, but no product surface calls
  it until M8a.
- Scope: how LakeSpace serves the Spark Connect protocol to internal notebooks,
  what it promises about DataFrame semantics, and how it stays compatible
  with the client.
- Related:
  - [ADR-002](ADR-002-lakespace-sql-dialect.md): the LakeSpace SQL dialect, which
    `spark.sql()` uses.
  - [ADR-003](ADR-003-access-protocol-platform.md): the gateway, identity
    assertion and policy engine Spark Connect runs on.
  - [Spark Connect S0 report](SPARK_CONNECT_S0.md): what the spike built,
    its evidence and its go/no-go.
  - Owner decisions K1, K4, K5 (roadmap delta spec v2.1).

## Decisions

| # | Question | Proposed decision |
|---|---|---|
| S1 | Where Spark Connect runs | **A protocol of `lakespace-gateway`, on the Flight SQL address.** The `lakespace-spark-connect` crate owns the protocol and translation; the gateway owns sessions, admission, records and audit. No second engine, sign-in, catalog or policy path. |
| S2 | Who may connect | **Internal notebooks only (K1),** signed in by an identity assertion per Spark session. No password and no external Spark clients. Without assertion keys every call is refused. |
| S3 | Plan form | **A typed LakeSpace statement, never SQL text.** Each Spark relation becomes a node of the LakeSpace AST, validated by the ADR-002 admission validator. Values are bound parameters with their Spark type. M7a extends this into a typed IR with plan-id binding before joins. |
| S4 | Semantics | **LakeSpace semantics, with a Spark function profile only where proven.** `spark.sql()` is the LakeSpace dialect (K1). A DataFrame function is served only once it matches the Spark golden oracle (scheduled job, K5); every other function, relation and command is `LAKESPACE_FEATURE_UNSUPPORTED`. No silent approximation. |
| S5 | Names | **Spark `catalog.database.table` is LakeSpace `database.schema.table`.** Unquoted parts fold to lowercase; quoted parts are exact (NFC). |
| S6 | Compatibility | **One pinned Spark client line per LakeSpace release** (4.3 now). Protocol files are vendored with digests; an upgrade is its own PR with SP-025. Clients of another line are refused. |
| S7 | Results and errors | **Arrow IPC batches of at most 4 MiB; Spark error details over the `lakespace-*` metadata.** The Spark exception class is derived from the LakeSpace code; no stack trace, plan or value is sent. |
| S8 | Operations | **Operation IDs are unique per Spark session and audited with a plan digest.** M7a records them in the operation map (`gateway_queries`), M7b maps a write's operation ID to its intent so a lost response attaches instead of writing twice. |
| S9 | Overhead | **Set after the first SNB run** (SNB-01..04, native SQL vs Spark Connect on one host), as the roadmap requires. |

## Consequences

1. The notebook kernel (M8a) gets a `spark` session from an assertion of the
   runtime's user; the notebook never holds a password or a storage key.
2. Policies apply to DataFrames exactly as to SQL: the same role, row filters,
   masks, privileges and audit, because both are the same LakeSpace statement.
3. Explain output is LakeSpace's plan, without policy expressions (SP-026).
4. Users see `LAKESPACE_FEATURE_UNSUPPORTED` for most of the DataFrame API until
   M7a; the capability matrix in the S0 report is the reference until M7a
   generates one (M10).
5. CI per PR stays JVM-free: the official Python client
   (`pyspark-client`) has no JVM. The Spark oracle runs only in a scheduled
   or manual job (K5).

## Alternatives considered

- **Spark SQL text through a Spark SQL parser.** Rejected by K1: a second
  dialect and a second parser to govern.
- **Run Spark itself behind the gateway.** Rejected: a second engine, catalog
  and policy enforcement point, against ADR-003.
- **Bind columns by name.** Rejected: after a join it can silently read a
  column of the other DataFrame.
