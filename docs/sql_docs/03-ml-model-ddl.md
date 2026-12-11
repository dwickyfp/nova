# 03 — `CREATE MODEL` DDL

> LakeSpace's model-training statement. The gateway parses it as part of the LakeSpace dialect; the app's ML engine trains and stores the model, running the training query as the caller.

Sources: `backend/app/modules/ml_engine/gateway_models.py`, `backend/app/modules/query/native.py`,
`backend/app/modules/ml_engine/service.py`. Normative grammar: [grammar DDL §6](../architecture/native-engine/grammar/ddl.md).

The StarRocks-era `CREATE ML_MODEL` statement and its Python parser (`query/dialect/ml_model.py`) were removed in W5 R11. The `QueryService` path refuses the old syntax (`CREATE ML_MODEL`, `ML_PREDICT(`, `ML_FORECAST(`, `ML_MATERIALIZE(`) with `ML_SYNTAX_REFUSED`, whose message names the LakeSpace forms; use `CREATE MODEL`.

---

## Concept

Models are trained from a SQL query's result set. The user declares the model, its type, its target and the training query; LakeSpace reads the rows through the caller's gateway session (so privileges, row access policies and masks apply), trains, evaluates, and stores the model.

Flow:

1. The gateway's `AnalyzeStatements` returns the statement's `model` detail (name, properties, query, `OR REPLACE`, `IF NOT EXISTS`).
2. `native.run_statement` (and the worksheet) hand it to `gateway_models.train_from_analysis`.
3. `ml_engine_service.train_model` asks the gateway's `AuthorizeCreateModel` (`CREATE MODEL` on the current schema) before any data is read, checks the named columns against the training query, and trains (in the `lakespace-worker` process when `ML_TRAINING_EXECUTOR` is `worker`).

---

## Grammar

```
CREATE [OR REPLACE] MODEL [IF NOT EXISTS] <model_name>
  TYPE = FORECAST | CLASSIFICATION | REGRESSION | ANOMALY | CLUSTERING
  [TARGET = <column>]
  [TIMESTAMP_COLUMN = <column>]
  [SERIES = (<column>)]
  [OPTIONS = (
      ALGORITHM = '<name>' | 'auto',
      FEATURES = (<col>, …),
      HYPERPARAMETERS = '<json object>',
      TEST_SIZE = <0 ≤ x < 1>,
      HORIZON = <positive whole number>,
      FREQUENCY = '<text>',
      MODE = FAST | BALANCED | BEST )]
  AS <query>
```

- The model belongs to the current database; its name has one part.
- `TARGET` is required for `CLASSIFICATION`, `REGRESSION` and `FORECAST`.
- `SERIES` names one column.
- `HYPERPARAMETERS` is a JSON object written as text.
- `ALGORITHM` defaults to `auto`; `MODE` defaults to `balanced`.
- `CREATE MODEL` refuses a model that exists; `CREATE OR REPLACE MODEL` trains a new version of it; `IF NOT EXISTS` leaves it and answers `Model <name> already exists`. `OR REPLACE` with `IF NOT EXISTS` is refused.
- `COMMENT` and any other property or option are refused; nothing is ignored.
- A Flight SQL or ADBC client is refused with a hint to use a worksheet or the MySQL connection.

---

## Examples

```sql
CREATE MODEL churn_model
  TYPE = CLASSIFICATION
  TARGET = churned
  AS SELECT age, income, churned FROM customers;

CREATE OR REPLACE MODEL revenue_model
  TYPE = REGRESSION
  TARGET = revenue
  OPTIONS = (FEATURES = (visits, spend), TEST_SIZE = 0.25,
             HYPERPARAMETERS = '{"n_estimators": 100}')
  AS SELECT visits, spend, revenue FROM fact_sales;

CREATE MODEL daily_demand
  TYPE = FORECAST
  TARGET = units
  TIMESTAMP_COLUMN = day
  OPTIONS = (HORIZON = 14)
  AS SELECT day, units FROM sales.public.daily_units;
```

The training query may read a stage (`FROM @stage/path (FORMAT => ...)`), with the caller's `READ` privilege on it; see [02 — Stage Queries](02-stage-queries.md).

---

## Error paths

Every refusal raises `ModelStatementRefused` (code `model_statement_refused`) before training starts:

| Condition | Message |
|-----------|---------|
| Missing or unknown `TYPE` | `CREATE MODEL needs TYPE = FORECAST, CLASSIFICATION, REGRESSION, ANOMALY or CLUSTERING` |
| Missing `TARGET` where required | `CREATE MODEL TYPE = <type> needs TARGET` |
| Unknown property | `CREATE MODEL does not take <names> on the LakeSpace engine` |
| Unknown option | `OPTIONS does not take <names>` |
| More than one `SERIES` column | `CREATE MODEL takes one SERIES column` |
| Bad `HYPERPARAMETERS` | `HYPERPARAMETERS is not JSON: …` / `HYPERPARAMETERS is a JSON object` |
| `TEST_SIZE` out of range | `TEST_SIZE is at least 0 and below 1` |
| Bad `HORIZON` | `HORIZON is a positive whole number` |
| Bad `MODE` | `MODE is FAST, BALANCED or BEST` |
| Qualified model or column name | `<what> takes a name without a prefix` |
| Model exists without `OR REPLACE` | `Model <name> already exists; CREATE OR REPLACE MODEL trains a new version` |

Training itself can still fail: a missing `CREATE MODEL` privilege, a named column the query does not return, or too few rows (tabular training needs at least 10 usable rows).

---

## What is stored

| Table (`lakespace_meta`) | Content |
|---|---|
| `ml_models` | One row per model: name, type, target, features, hyperparameters, the **redacted** training SQL, database, owner, timestamps |
| `ml_model_versions` | One row per trained version: version number, status, training rows, metrics, and the artifact's URI, sha256 and size |
| `ml_model_aliases` | Named aliases pointing at a version |

The model artifact itself is written to the managed artifact store, not to the database. Training SQL is persisted in its redacted form.

---

## Response

A one-row result with these columns (`gateway_models.COLUMNS`):

```
model_id, model_name, model_type, algorithm, version, status,
training_rows, feature_columns, metrics
```

`feature_columns` and `metrics` are JSON-encoded strings.

---

## Related surfaces

| Action | Surface |
|--------|---------|
| Train via SQL | `CREATE MODEL … AS …` (this document) |
| Train via API | `POST /api/v1/ml/train` |
| Predict / forecast in SQL | `TABLE(PREDICT(...))`, `TABLE(FORECAST(...))` — see [04](04-ml-predict-evaluate.md) |
| List models | `GET /api/v1/ml/models` |
| Model detail | `GET /api/v1/ml/models/{id}` |
| Delete model | `DELETE /api/v1/ml/models/{id}` |

The ML runtime (engines, AutoML, workers) is described in [Native ML runtime](../28-native-ml-runtime.md).

---

## Verification

| Claim | Evidence |
|-------|----------|
| Property mapping and refusals | `backend/tests/unit/test_ml_gateway_models.py` |
| Old `CREATE ML_MODEL` syntax refused | `ML_SYNTAX_REFUSED` and `is_ml_statement` in `backend/app/modules/query/native.py` (the StarRocks-era routing tests in `test_ml_model_ddl.py` are marked `starrocks_path`) |
| Persisted training SQL is redacted | `backend/tests/unit/test_ml_engine_training_sql.py` |
