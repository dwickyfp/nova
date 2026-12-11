# Module 28: Native ML Runtime

> Budgeted, user-scoped ML execution over governed LakeSpace data, with ephemeral analysis and persistent model lifecycle management.

---

## Overview

LakeSpace exposes one deterministic ML runtime to worksheet SQL, HTTP clients, SQL
prediction, and the assistant. The language model may assemble a structured ML
request, but numerical work always runs in the ML worker process.

```text
CREATE MODEL / POST /ml/execute / ml_execute
    -> MLExecutionSpec + caller security context
    -> SQL guard
    -> encrypted MLWorkerJob descriptor
    -> worker process
       -> caller's gateway session with its active role (policy-store governed)
       -> bounded Arrow RecordBatches
       -> one bounded Arrow Table for full-dataset engines
       -> FLAML                 classification / regression
       -> StatsForecast         forecasting
       -> PyOD                  anomaly detection
       -> scikit-learn          clustering
    -> ephemeral result, or checksummed artifact + registry version
```

The API process is the control plane: it sends only the execution descriptor,
prepared SQL, the caller's identity, and budget. The worker opens the caller's
own LakeSpace gateway session (signed in by identity assertion, never a
password) and owns extraction and materialization.
One producer thread owns the full ADBC lifecycle and feeds a bounded asyncio
queue, so connection, cursor, reader, and cleanup never migrate across threads.

Arrow remains columnar until an engine boundary. FLAML, scikit-learn, PyOD, and
StatsForecast still require pandas/NumPy matrices; those unavoidable copies
happen once inside the worker and are measured. LakeSpace does not claim literal
zero-copy execution.

## Operations

### Persistent worksheet models

Classification and regression use FLAML when `ALGORITHM = auto`. `MODE`
controls the search budget and breadth: `interactive`, `balanced`, or `best`
through the API; `CREATE MODEL` takes `BALANCED` (the default) or `BEST` in
`OPTIONS`. The gateway parses `CREATE MODEL` and checks `CREATE MODEL` on the
current schema; the app trains it ([grammar](architecture/native-engine/grammar/ddl.md)).

```sql
CREATE MODEL churn_model
TYPE = CLASSIFICATION
TARGET = churned
OPTIONS = (FEATURES = (age, plan, active, joined_at) MODE = BALANCED)
AS SELECT age, plan, active, joined_at, churned
FROM analytics.customer_features;
```

Forecasting has a chronological validation split and is not implemented as
random tabular regression. `SERIES` is optional.

```sql
CREATE MODEL revenue_forecast
TYPE = FORECAST
TARGET = revenue
TIMESTAMP_COLUMN = sale_date
SERIES = (store_id)
OPTIONS = (HORIZON = 30 FREQUENCY = 'D' MODE = BEST)
AS SELECT sale_date, store_id, revenue
FROM analytics.daily_revenue;
```

Anomaly detection and clustering are unsupervised and do not require `TARGET`.

```sql
CREATE MODEL unusual_customers
TYPE = ANOMALY
OPTIONS = (FEATURES = (orders_30d, spend_30d, refund_rate))
AS SELECT customer_id, orders_30d, spend_30d, refund_rate
FROM analytics.customer_features;

CREATE MODEL customer_segments
TYPE = CLUSTERING
OPTIONS = (FEATURES = (orders_30d, spend_30d, days_active))
AS SELECT customer_id, orders_30d, spend_30d, days_active
FROM analytics.customer_features;
```

### On-the-fly execution

`POST /api/v1/ml/execute` uses the same execution contract. The default is
`persist=false`; descriptors and sanitized execution specifications live in
`lakespace_meta.ml_ephemeral_runs` in PostgreSQL. A local TTL/LRU cache accelerates reads; its
eviction never deletes shared artifacts. The worker writes the promotion-ready
artifact under a scoped temporary key. A new API replica can promote within TTL
without retraining or loading the model into the API process. Promotion verifies
the checksum and copies the artifact in storage.

The startup sweeper removes expired artifacts off the event loop. Upload intent
is durable before dispatch; abandoned worker destinations become eligible for
cleanup 60 seconds after their execution deadline. Cleanup checks READY registry
versions before removing final model objects and retries partial deletions.

```json
{
  "task": "forecast",
  "input_sql": "SELECT sale_date, store_id, revenue FROM analytics.daily_revenue",
  "target_column": "revenue",
  "timestamp_column": "sale_date",
  "series_column": "store_id",
  "horizon": 30,
  "frequency": "D",
  "mode": "interactive",
  "persist": false
}
```

Promote an unexpired run without retraining:

```http
POST /api/v1/ml/runs/{run_id}/promote
Content-Type: application/json

{"model_name":"revenue_forecast","database_name":"analytics"}
```

### Prediction

Aliases are scoped by tenant, owner and database and point to one exact
`model_id/version`. In SQL, the gateway answers `TABLE(PREDICT(...))` itself:
it runs the `INPUT` query as the caller, so grants, row access and masking
policies apply to the rows the model sees, and sends the rows to the app's
internal ML API in batches. The app loads the selected artifact through the
runtime cache and returns one prediction per row
([model function grammar](architecture/native-engine/grammar/query.md)).

```sql
SELECT customer_id, prediction
FROM TABLE(PREDICT(MODEL => production_churn,
                   INPUT => (SELECT customer_id, age, plan, active
                             FROM analytics.active_customers)));
```

`MODEL` names a model the caller owns in the current database, or one of the
caller's aliases there. The gateway sends 1,000 rows per request and at most
1,000,000 rows per statement by default, with a 120-second request timeout;
operators change these with the `LAKESPACE_ML_*` gateway settings. Past a
limit the statement fails with `LAKESPACE_RESOURCE_EXHAUSTED`. To keep the
scores, use `CREATE TABLE ... AS SELECT * FROM TABLE(PREDICT(...))`.

The earlier `ML_PREDICT(...)` interception, its StarRocks-AST planner, the Java
scalar HTTP UDF, and `ML_PREDICT_TABLE(...)` were removed with StarRocks in the
W5 cutover. `CREATE ML_MODEL`, `ML_PREDICT`, `ML_FORECAST`, and
`ML_MATERIALIZE` are refused with an error that names the forms above.

For large results through the API, use `POST /api/v1/ml/predict/materialize`.
This returns a result handle, not the full prediction table. A worker reads,
predicts, and writes Parquet parts in batches capped at 4,096 rows and 16 MiB
of logical Arrow data. Read one bounded part with
`GET /api/v1/ml/results/{result_id}?part=0&database_name=analytics` (also pass
`schema_name` when used at creation). The same tenant, principal, role,
security-context version, database and schema must match. Result descriptors
share the durable TTL store; expiry removes parts, manifest, and staging objects.

### Persisted forecast inference

Forecast bundles are not passed to generic row prediction. Use the task-aware
surfaces after an alias or immutable version has been registered:

```http
POST /api/v1/ml/forecast
{"model_alias":"revenue_forecast","horizon":30,"confidence_level":95,"series":"west"}

POST /api/v1/ml/forecast/version
{"model_id":"...","version":2,"horizon":30,"confidence_level":95}
```

The runtime loads and checksum-verifies the artifact after restart, then calls
the persisted StatsForecast model with temporal horizon semantics.

In SQL, `TABLE(FORECAST(...))` runs on the gateway, which asks the app's ML
API as the caller. `MODEL` is a model the caller owns in the current database
(at its current version) or one of the caller's aliases; `SERIES` and `LEVEL`
(the interval percent, default 95) are optional. An immutable version is
forecast through the API (`POST /api/v1/ml/forecast/version`) only.

```sql
SELECT "timestamp", series, prediction, lower, upper
FROM TABLE(FORECAST(MODEL => revenue_forecast, HORIZON => 30,
                    SERIES => 'west', LEVEL => 95));
```

## LakeSpace UI

```text
Machine Learning
  Models
    churn_model            v3  production -> v2
    revenue_forecast       v1
  Runs
    01... forecast         succeeded  ephemeral  expires in 24m
    02... classification   succeeded  persisted  v3
```

UI copy uses model, run, stage, and configured storage-connection names. It
does not expose provider-specific storage URLs or credentials.

## Implementation Notes

- Mixed numeric, categorical, boolean, and datetime features share one
  serialized preprocessing pipeline. Unknown inference categories are ignored
  safely. Unsupported Arrow types fail explicitly instead of being cast with
  `float()`.
- CPU-bound fitting runs behind `MLJobRunner` in bounded worker processes that
  are terminated when a deadline or request cancellation is reached.
- Prediction and artifact deserialization run on a dedicated bounded executor,
  never directly on FastAPI's event-loop thread.
- Both persistent and ephemeral models are serialized inside the worker with joblib, SHA-256 checksummed, and
  written through a temporary object followed by verified promotion. The
  serialization envelope carries an explicit format version; legacy artifacts
  remain readable.
- A Redis ownership lock serializes version allocation across API replicas.
  Reservation creates `TRAINING`; artifact completion writes `READY`; only a
  READY version can advance `current_version`. Aborted reservations become
  `FAILED`, leaving the previous production version untouched.
- The model cache is single-flight, TTL, LRU, and estimated-memory bounded. Its
  key includes tenant, model and version. Lock records are released after their
  final waiter. The default loaded-memory estimate is four times artifact bytes;
  this is a configurable estimate, not a measured RSS ceiling.
- One absolute monotonic deadline covers startup, extraction, fitting and
  finalization. Engines receive remaining time, reserving two seconds for
  serialization/upload. The worker records its active phase for timeout errors.
- Categorical expansion is capped at 100 categories per column and remains
  sparse. Numeric allocations and required sparse-to-dense conversions check a
  256 MiB dense-matrix limit before allocating.
- Run telemetry includes extraction rows, bytes, batches, queue wait, largest
  batch, and duration; worker startup, training, serialization, upload, and
  total duration; dataset IPC bytes, trained-model IPC bytes and serialized
  worker-result bytes; actual transport (including fallback); selected engine and algorithm; validation
  metric; artifact/result sizes; cache state; scope; lifecycle state; and a
  sanitized failure type/message.

Central configuration variables are defined in `app/core/config.py`:

```text
ML_MYSQL_BATCH_SIZE
ML_INTERACTIVE_TIMEOUT_SECONDS
ML_BALANCED_TIMEOUT_SECONDS      ML_BEST_TIMEOUT_SECONDS
ML_MAX_INTERACTIVE_ROWS          ML_MAX_INTERACTIVE_BYTES
ML_MAX_BALANCED_ROWS             ML_MAX_BALANCED_BYTES
ML_MAX_BEST_ROWS                 ML_MAX_BEST_BYTES
ML_MAX_CONCURRENCY               ML_WORKER_PROCESSES
ML_ARTIFACT_STORAGE_CONNECTION   ML_ARTIFACT_PREFIX
ML_MODEL_CACHE_MAX_MODELS        ML_MODEL_CACHE_MAX_BYTES
ML_MODEL_CACHE_TTL_SECONDS       ML_EPHEMERAL_TTL_SECONDS
ML_EPHEMERAL_MAX_ENTRIES         ML_EPHEMERAL_MAX_MEMORY_BYTES
ML_SQL_RESULT_MAX_ROWS
ML_RANDOM_SEED
ROUTING_OSRM_URL
```

`route_optimization` orders stops by driving distance from the OSRM table service
at `ROUTING_OSRM_URL` (default: the public `https://router.project-osrm.org`, which
receives the stops' coordinates). Point it at a self-hosted OSRM to keep them inside
the deployment, or set it empty for straight-line distances. When the server does
not answer, the run falls back to straight lines and says so in its warnings and in
`metrics.distance`. Studio route maps on answer pages use the same `ROUTING_OSRM_URL`
and send only city-level positions (two decimals); when it is empty, route maps keep
the places and say that road routes are not set up.

Studio pictures come from Wikimedia Commons, which refuses unidentified clients.
Requests send a generic User-Agent; set `PUBLIC_CONTENT_CONTACT_URL` to an https URL
or an email address for your deployment to have it appended. When Commons refuses
or does not answer, the page keeps an "Image unavailable" placeholder.

The repeatable local smoke benchmark is:

```bash
cd backend
uv run python scripts/benchmark_ml_data_path.py --rows 100000 --batch-size 65536
```

Reference run on the local development stack (100,000 rows, 2026-09-22):

| Path | Rows | Input bytes | Batches | Wall time | IPC dataset bytes |
|---|---:|---:|---:|---:|---:|
| Synthetic Arrow construction | 100,000 | 1,300,000 | 2 | 0.011 s extraction | n/a |
| Worker-direct Flight + ridge training | 100,000 | 1,600,000 | 25 | 11.367 s | 0 |

The worker-direct number includes process spawn, Flight extraction,
materialization, preprocessing, and model training. It is evidence of the real
production boundary, not a latency guarantee.

The worker-direct row came from a StarRocks root-account path that was removed
with StarRocks (W5 R19 B2); the script now measures the synthetic columnar and
synthetic worker paths only. The row stays as historical evidence.

The same run recorded 0 bytes of API peak-RSS growth, 376,619,008 bytes API
peak RSS (the process had already reached that high-water mark), and 354,172,928
bytes worker peak RSS. Worker startup was 1.963 seconds and measured training
was 0.023 seconds. RSS values are process high-water marks, not retained-memory
measurements.

## Limitations

- Engines that need a full training matrix still concatenate bounded Arrow
  batches once inside the worker. Requests beyond configured row/byte limits
  are rejected; out-of-core Parquet materialization is not yet an execution
  mode.
- `CREATE MODEL` is trained by the LakeSpace app, so a Flight SQL or ADBC client
  connected straight to the gateway is refused with a hint to a worksheet or
  the MySQL connection. `TABLE(PREDICT(...))` and `TABLE(FORECAST(...))` work
  on any gateway session that is connected to the app's ML service.
- Inference bounds cover logical prediction batches. An incoming request batch
  and preprocessing/library scratch space can exceed one output batch;
  worker RSS is reported separately. Training remains in-memory within its
  configured input budget.
- Metadata durability requires the PostgreSQL model registry
  (`lakespace_meta.ml_models`, `ml_model_versions`, `ml_model_aliases`) and
  configured artifact storage to remain available. There is no process-local persistence fallback.
- Forecast responses are inline and row/byte capped. Training returns at most
  1,000 forecast preview rows; reduce horizon or series count if a forecast
  exceeds the inline budget. Table materialization is for row-prediction models.
- The ML tables are created by the one-shot metadata migrator
  ([metadata migrations](../backend/metadata_migrations/AGENTS.md)); startup
  creates no metadata tables. Existing model rows default to tenant `default`;
  legacy aliases retain their scope.
