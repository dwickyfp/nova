# Module 19: Machine Learning and AI Functions

> SQL-native model training and prediction, plus managed LLM convenience functions.

---

## Overview

LakeSpace provides two separate intelligence layers:

| Layer | Purpose | Runtime |
|---|---|---|
| Native ML | Classification, regression, forecasting, anomaly detection, clustering | LakeSpace's deterministic ML workers |
| AI SQL functions | Completion, summarization, sentiment, translation, extraction | The LakeSpace gateway evaluates them in batches and asks LakeSpace's AI service with the caller's identity; the configured provider key stays in LakeSpace |

The assistant orchestrates these systems. It does not train models or calculate
predictions itself. See [Module 28](28-native-ml-runtime.md) for the native ML
architecture, budgets, artifact lifecycle, caching, and operations.

## Operations

### Train a persistent model

`CREATE MODEL` is LakeSpace SQL: the gateway parses it and checks `CREATE MODEL`
on the current schema, then LakeSpace's ML engine trains it, reading the
training query as the caller on the gateway. Submit it through the SQL
Workspace, Query API, or the LakeSpace MySQL proxy; a Flight SQL or ADBC client
is refused with a hint to those. The earlier `CREATE ML_MODEL`, `ML_PREDICT`,
`ML_FORECAST`, and `ML_MATERIALIZE` syntax is refused with an error that names
the forms below ([grammar](architecture/native-engine/grammar/ddl.md)).

```sql
CREATE MODEL churn_model
TYPE = CLASSIFICATION
TARGET = churned
OPTIONS = (FEATURES = (age, plan, active, joined_at) ALGORITHM = auto
           MODE = BALANCED TEST_SIZE = 0.2)
AS SELECT age, plan, active, joined_at, churned
FROM analytics.customer_features;
```

`OPTIONS` takes `ALGORITHM`, `FEATURES`, `HYPERPARAMETERS`, `TEST_SIZE`,
`HORIZON`, `FREQUENCY`, and `MODE` (`BALANCED`, the default, or `BEST`). The model name has one part (the model
belongs to the current database), and `SERIES` names one column.
`OR REPLACE` trains a new version; `IF NOT EXISTS` keeps an existing model.

Supported tasks:

| Type | Required task fields | Engine behavior |
|---|---|---|
| `CLASSIFICATION` | `TARGET` | Budgeted FLAML search and held-out evaluation |
| `REGRESSION` | `TARGET` | Budgeted FLAML search and held-out evaluation |
| `FORECAST` | `TARGET`, `TIMESTAMP_COLUMN`, `HORIZON` | Chronological StatsForecast evaluation; optional `SERIES` and `FREQUENCY` |
| `ANOMALY` | Feature query | Unsupervised PyOD scoring; no label required |
| `CLUSTERING` | Feature query | Bounded automatic candidate/K selection; no target required |

Mixed numeric, categorical, boolean, and datetime features are supported.
Training and inference use the same serialized preprocessing pipeline.

### Forecast

```sql
CREATE MODEL sales_forecast
TYPE = FORECAST
TARGET = sales_amount
TIMESTAMP_COLUMN = sale_date
SERIES = (store_id)
OPTIONS = (HORIZON = 30 FREQUENCY = 'D' MODE = BEST)
AS SELECT sale_date, store_id, sales_amount
FROM analytics.daily_sales;

SELECT "timestamp", series, prediction, lower, upper
FROM TABLE(FORECAST(MODEL => sales_forecast, HORIZON => 14, LEVEL => 80));
```

Validation always follows the training period. The result contains future
timestamps, predictions, series identifiers, and interval bounds when the
selected forecasting model provides them.

### Detect anomalies

```sql
CREATE MODEL unusual_orders
TYPE = ANOMALY
OPTIONS = (FEATURES = (amount, item_count, account_age_days))
AS SELECT order_id, amount, item_count, account_age_days
FROM analytics.order_features;
```

Normal anomaly detection is unsupervised and returns an anomaly score plus a
thresholded flag. A target column is not required.

### Cluster rows

```sql
CREATE MODEL customer_segments
TYPE = CLUSTERING
OPTIONS = (FEATURES = (orders_30d, spend_30d, days_active))
AS SELECT customer_id, orders_30d, spend_30d, days_active
FROM analytics.customer_features;
```

### Predict

Create or move an alias with `POST /api/v1/ml/aliases`, then predict through the
ML API or SQL:

```sql
SELECT customer_id, prediction
FROM TABLE(PREDICT(MODEL => production_churn,
                   INPUT => (SELECT customer_id, age, plan, active
                             FROM analytics.active_customers)));
```

The gateway runs the `INPUT` query as the caller, so grants, row access and
masking policies apply to the rows the model sees, and sends the rows to
LakeSpace's ML service in batches (1,000 rows per request and at most
1,000,000 rows per statement by default; operators set these with the
`LAKESPACE_ML_*` gateway settings). `CREATE TABLE ... AS SELECT * FROM
TABLE(PREDICT(...))` keeps the scores.

### Run an ephemeral analysis

Use `POST /api/v1/ml/execute` with `persist=false`, or the assistant's
`ml_execute` tool. Ephemeral runs are owner/database scoped, expire after a
configured TTL, and can be promoted without retraining:

```http
POST /api/v1/ml/runs/{run_id}/promote
Content-Type: application/json

{"model_name":"sales_forecast","database_name":"analytics"}
```

### AI SQL functions

Provider and model connections are managed by administrators. Credentials are
resolved server-side and are never returned by the API or placed in SQL editor
state.

```sql
SELECT AI_SENTIMENT(review_text) FROM reviews;
SELECT AI_SUMMARIZE(article_body) FROM news;
SELECT AI_TRANSLATE(text, 'Indonesian') FROM documents;
SELECT AI_CLASSIFY(ticket_text, 'billing,technical,general') FROM tickets;
SELECT AI_EXTRACT(order_email, '{"type":"object","properties":{"order_id":{"type":"string"}}}')
FROM emails;
SELECT AI_COMPLETE('Summarize: ' || text) FROM docs;
SELECT * FROM tickets WHERE AI_FILTER(ticket_text, 'the customer is unhappy');
```

The model, prompt, and parameters for each function are chosen in AI Providers
→ Functions. Each statement has its own request, row, and token limits
(`LAKESPACE_AI_*` gateway settings); past one it fails with
`LAKESPACE_RESOURCE_EXHAUSTED`. See the
[AI function grammar](architecture/native-engine/grammar/ai_functions.md).

## LakeSpace UI

```text
Machine Learning
  Models       stable model identity, versions, aliases, metrics
  Runs         persistent and ephemeral execution status
  Predictions  SQL/API batch inference

AI Providers
  Providers    endpoint and status (credential values hidden)
  Models       provider model names and defaults
  Functions    managed AI SQL function aliases
```

The UI displays stage names and configured storage-connection names. It never
shows provider-specific storage URLs or credential values.

## Implementation Notes

- Every feature query executes as the requesting LakeSpace user and active
  role, on the caller's own gateway session (signed in by identity assertion,
  never a password). The gateway applies the policy store's privileges, row
  access policies, and masking policies.
- Features are read from that session in bounded batches.
- CPU-heavy fitting runs outside the async request loop in bounded, terminable
  worker processes.
- New model versions live in configured LakeSpace object storage and are verified by
  SHA-256. Registry rows contain opaque artifact URIs, not credentials or new
  base64 blobs. Legacy `model_binary` rows remain readable.
- Logical model IDs remain stable across retraining. Versions increase, and
  aliases are owner/database-scoped rows in the PostgreSQL metadata store.
- SQL-facing ML actions continue to use LakeSpace audit logging. ML-specific run
  telemetry is stored in `lakespace_meta.ml_runs` for every execution attempt.

## Limitations

- Full-matrix algorithms still require one bounded Arrow table in the worker.
  Requests above configured row or byte limits must be narrowed; an out-of-core
  Parquet worker mode is not implemented yet.
- Ephemeral descriptors and sanitized specifications persist in PostgreSQL
  (`lakespace_meta.ml_ephemeral_runs`).
  Promotion works across replicas within TTL and requires the same security scope.
- `CREATE MODEL` is trained by the LakeSpace app, so a Flight SQL or ADBC client
  connected straight to the gateway cannot run it. `TABLE(PREDICT(...))` and
  `TABLE(FORECAST(...))` work on any gateway session connected to the ML
  service.
