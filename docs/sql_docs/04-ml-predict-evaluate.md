# 04 — ML Prediction & Forecast

> `TABLE(PREDICT(...))` and `TABLE(FORECAST(...))` in SQL, the prediction API, batch prediction over a query, and model aliases.

Sources: `backend/app/modules/ml_engine/engine_api.py`, `router.py`, `schemas.py`, `internal_auth.py`, `service.py`;
`engine/crates/lakespace-gateway/src/ml_functions.rs`, `engine/crates/lakespace-sql/src/plan/ml_functions.rs`.
Normative grammar: [grammar query §2.6](../architecture/native-engine/grammar/query.md).

---

## Prediction surfaces

| Surface | How it runs | Where |
|---------|-------------|-------|
| `TABLE(PREDICT(MODEL => m, INPUT => (query)))` | The gateway runs `INPUT` as the caller and asks the app to score the rows in batches | Gateway + `ml_engine/engine_api.py` |
| `TABLE(FORECAST(MODEL => m, HORIZON => n, ...))` | The gateway asks the app once for the forecast rows | Gateway + `ml_engine/engine_api.py` |
| HTTP API | Single, version, batch and forecast endpoints | `ml_engine/router.py` |

The StarRocks-era SQL forms `ML_PREDICT(alias, ...)`, `ML_PREDICT_TABLE` and `ML_FORECAST(...)`, the app's interception of them, and the `ML_PREDICT` global UDF no longer exist. The SQL Workspace refuses those calls at the gateway's worksheet admission, and the `QueryService` path refuses them with `ML_SYNTAX_REFUSED`, whose message names the forms below.

---

## `PREDICT` and `FORECAST` in SQL

```sql
SELECT "timestamp", prediction, lower, upper
FROM TABLE(FORECAST(MODEL => daily_demand, HORIZON => 14, LEVEL => 80));

SELECT id, prediction
FROM TABLE(PREDICT(MODEL => churn,
                   INPUT => (SELECT id, visits, spend FROM customers)));

-- keep the scores
CREATE TABLE churn_scores AS
SELECT * FROM TABLE(PREDICT(MODEL => churn, INPUT => (SELECT id, visits, spend FROM customers)));
```

- `MODEL` names a model of the caller in the current database (at its current version), or one of the caller's aliases there.
- `FORECAST` returns `timestamp`, `series`, `prediction`, `lower` and `upper`. `HORIZON` is a whole number from 1 to 10 000; `LEVEL` is 1 to 99; `SERIES => 'name'` picks one series.
- `PREDICT` returns the `INPUT` rows with an added `prediction` column. An `INPUT` that already has a column named `prediction` is `LAKESPACE_OBJECT_EXISTS`.
- The gateway runs `INPUT` under the caller's role, so grants, row filters and masks apply before a model sees a row.
- `PREDICT` sends rows in batches of 1000 by default, at most 1 000 000 rows per statement, with a 120-second request timeout; past a limit the statement fails with `LAKESPACE_RESOURCE_EXHAUSTED`.
- A model or alias the caller does not have is `LAKESPACE_OBJECT_NOT_FOUND`. Rows the model cannot score, a forecast model given to `PREDICT`, or an unknown series is `LAKESPACE_TYPE_MISMATCH`. A malformed call is `LAKESPACE_SYNTAX_ERROR` before anything runs. A gateway not connected to the ML service answers `LAKESPACE_FEATURE_UNSUPPORTED`.
- Each request is an `ML_FUNCTION` audit event under the caller, with the model, row count and query ID, never a row or a prediction.

### Internal endpoints

The gateway calls the app over the internal channel:

```
POST /api/v1/internal/ml/functions/forecast   (ml_engine/engine_api.py)
POST /api/v1/internal/ml/functions/predict
```

They are gated by two independent checks (`ml_engine/internal_auth.py`):

1. The TCP peer must be loopback (`127.0.0.0/8`, `::1`) or a proxy named in `LAKESPACE_INTERNAL_TRUSTED_PROXY`; anything else is rejected with `403`.
2. The request must carry `X-LakeSpace-Internal-Token` equal to `LAKESPACE_INTERNAL_TOKEN`; a missing or wrong token is rejected with `401`.

If `LAKESPACE_INTERNAL_TOKEN` is unset the endpoints fail closed (`503`). The earlier `/api/v1/internal/ml/predict`, which only the removed StarRocks UDF called, was deleted in W5 R19 B2.

---

## Single prediction

`POST /api/v1/ml/predict`

```json
{ "model_alias": "churn_model", "features": { "age": 34, "income": 5200 }, "database_name": "analytics" }
```

Response (`PredictResponse`):

```json
{
  "model_alias": "churn_model",
  "model_name": "churn_model",
  "prediction": "churned",
  "probability": { "retained": 0.21, "churned": 0.79 },
  "model_version": 1
}
```

`probability` is `null` for models that do not give class probabilities. `POST /api/v1/ml/predict/version` scores with a fixed `model_id` and `version`.

---

## Batch prediction

`POST /api/v1/ml/predict/batch`

```json
{
  "model_alias": "churn_model",
  "prediction_sql": "SELECT age, income FROM analytics.public.customers",
  "database_name": "analytics"
}
```

The query runs as the caller (their identity and active role), and the rows read are bounded by `ML_RESULT_INLINE_MAX_ROWS` / `ML_RESULT_INLINE_MAX_BYTES`. The response (`BatchPredictResponse`) has `model_alias`, `model_name`, `predictions` (the rows with a `prediction` field) and `total_rows`. `POST /api/v1/ml/predict/materialize` takes the same request; `GET /api/v1/ml/results/{run_id}` pages a run's results.

For governed, bounded scoring in SQL, prefer `TABLE(PREDICT(...))`.

---

## Forecast

```http
POST /api/v1/ml/forecast
Content-Type: application/json

{
  "model_alias": "sales_forecast",
  "horizon": 30,
  "confidence_level": 95,
  "series": "west",
  "database_name": "analytics"
}
```

`POST /api/v1/ml/forecast/version` takes `model_id` and `version` instead of an alias. Forecast models use horizon semantics; giving a forecast model to a row prediction fails clearly.

---

## Evaluation metrics

Training computes metrics on a held-out split and stores them as JSON with the model version (`lakespace_meta.ml_model_versions.metrics`). They are returned by the `CREATE MODEL` result and by `GET /api/v1/ml/models/{id}`. Which metrics appear depends on the model type and engine; see [Native ML runtime](../28-native-ml-runtime.md).

---

## Aliases

An alias maps `alias_name → model_id, version` (`lakespace_meta.ml_model_aliases`), so a deployment can pin a version while the model accumulates newer ones.

| Action | Surface |
|--------|---------|
| List | `GET /api/v1/ml/aliases` |
| Create/update | `POST /api/v1/ml/aliases` |
| Delete | `DELETE /api/v1/ml/aliases/{alias_name}` |

`DELETE /api/v1/ml/models/{id}` also removes the model's aliases.

---

## Verification

| Claim | Evidence |
|-------|----------|
| `FORECAST` and `PREDICT` behaviour, row limit, refusals | Conformance `NSQL-ML-001`..`NSQL-ML-004` (`engine/crates/lakespace-sql/conformance/registry.tsv`, `tests/it/ml_functions.rs`, all `pass`) |
| Internal endpoint auth | `backend/app/modules/ml_engine/internal_auth.py` |
| Batch prediction | `backend/tests/unit/test_ml_engine_batch_predict.py` (cases marked `starrocks_path` are expected to fail until ported) |
| Training SQL redaction | `backend/tests/unit/test_ml_engine_training_sql.py` |
