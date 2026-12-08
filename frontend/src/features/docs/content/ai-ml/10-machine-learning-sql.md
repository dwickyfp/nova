---
title: Machine learning with SQL
description: Train classification, regression, clustering, anomaly and forecast models with CREATE MODEL, then score rows with PREDICT and look ahead with FORECAST.
---

## What it is

`CREATE MODEL` trains a model from the rows of a query. `PREDICT` then
scores the rows of another query with it, and `FORECAST` returns the next
periods of a forecast model. All three are LakeSpace SQL, run in a SQL file
in **Workspaces**.

The training and scoring queries run with your active role, so a model only
ever sees the rows and values your role can read.

## Before you start

- Your active role needs `CREATE` on a schema to make the example table,
  and `CREATE MODEL` on the schema to train models there.
- Train models in the SQL worksheet or a MySQL client. Other SQL clients
  are refused with a hint to use one of these.

Create an example schema and a table of invented rows. They are for
learning the statements, not for judging a real model:

```sql
CREATE SCHEMA lake.ml_demo;
USE SCHEMA lake.ml_demo;

CREATE TABLE digits (n INT NOT NULL);
INSERT INTO digits VALUES (0), (1), (2), (3), (4), (5), (6), (7), (8), (9);

CREATE TABLE training_examples AS
SELECT tens.n * 10 + ones.n + 1 AS sample_id,
       ones.n AS visits,
       CAST(20 + ones.n * 3 AS DOUBLE) AS spend,
       IFF(ones.n >= 5, 1, 0) AS loyal,
       DATE_ADD(DAY, tens.n * 10 + ones.n, DATE '2026-01-01') AS sale_date
FROM digits AS tens CROSS JOIN digits AS ones;

SELECT COUNT(*) AS example_rows FROM training_examples;
```

The table has 100 rows, one per day from `2026-01-01`.

## Train a model

Classification predicts a category. This model predicts `loyal` from
`visits` and `spend`:

```sql no-run
CREATE MODEL loyalty
  TYPE = CLASSIFICATION
  TARGET = loyal
  OPTIONS = (ALGORITHM = random_forest FEATURES = (visits, spend))
AS SELECT visits, spend, loyal FROM training_examples;
```

Regression predicts a number:

```sql no-run
CREATE MODEL spending
  TYPE = REGRESSION
  TARGET = spend
AS SELECT visits, spend FROM training_examples;
```

Clustering groups similar rows, and anomaly detection finds unusual ones.
Neither has a target:

```sql no-run
CREATE MODEL segments TYPE = CLUSTERING
AS SELECT visits, spend FROM training_examples;

CREATE MODEL unusual_spend TYPE = ANOMALY
AS SELECT visits, spend FROM training_examples;
```

A forecast names its time column. Here it looks three days ahead, day by
day:

```sql no-run
CREATE MODEL daily_spend
  TYPE = FORECAST
  TARGET = spend
  TIMESTAMP_COLUMN = sale_date
  OPTIONS = (HORIZON = 3 FREQUENCY = 'D')
AS SELECT sale_date, spend FROM training_examples;
```

Wait for each statement to finish. Its result shows the model, its version,
the number of training rows, the features and the evaluation scores. These
example models learn a deliberately simple pattern, so a high score here
says nothing about a real model.

| Part | Meaning |
| --- | --- |
| `TYPE` | `CLASSIFICATION`, `REGRESSION`, `FORECAST`, `ANOMALY` or `CLUSTERING`. |
| `TARGET` | The column to predict. Needed for classification, regression and forecasts. |
| `TIMESTAMP_COLUMN` | The time column of a forecast. |
| `SERIES = (column)` | One column that splits a forecast into series, such as a region. |
| `OPTIONS = (...)` | `ALGORITHM`, `FEATURES = (...)`, `HYPERPARAMETERS` (a JSON object in quotes), `TEST_SIZE`, `HORIZON`, `FREQUENCY` and `MODE` (`FAST`, `BALANCED` or `BEST`). Without `ALGORITHM`, LakeSpace picks one. |

- A model name has one part; the model is kept in the current database.
- `CREATE MODEL` refuses a name that already exists.
  `CREATE OR REPLACE MODEL` trains a new version, and
  `CREATE MODEL IF NOT EXISTS` leaves the existing model as it is.
- Keep identifiers such as `sample_id` out of the training columns.

## Score rows with PREDICT

`PREDICT` runs the `INPUT` query and returns its rows with one more column,
`prediction`:

```sql no-run
SELECT sample_id, prediction
FROM TABLE(PREDICT(MODEL => loyalty,
                   INPUT => (SELECT sample_id, visits, spend
                             FROM training_examples
                             ORDER BY sample_id LIMIT 5)));
```

- Every column of `INPUT` goes to the model by name, and comes back with
  the prediction. Name the training features; leave out the target.
- For regression the prediction is a number; for classification, the
  category.
- One statement scores up to a limit your administrator sets (one million
  rows by default). Filter `INPUT`, or score it in parts.

## Look ahead with FORECAST

`FORECAST` returns the next `HORIZON` periods, with `timestamp`, `series`,
`prediction` and the `lower` and `upper` bounds of an interval: 80 percent
here, 95 when you leave out `LEVEL`:

```sql no-run
SELECT "timestamp", prediction, lower, upper
FROM TABLE(FORECAST(MODEL => daily_spend, HORIZON => 3, LEVEL => 80));
```

For a model trained with `SERIES`, pick one series with
`SERIES => 'north'`.

## Use aliases

`MODEL` names one of your models in the current database, at its current
version, or one of your aliases there. Create an alias in
**Machine learning → ML Models → Aliases** to point it at a chosen version;
queries that use the alias keep working while you train new versions.

## Clean up

Delete the example models and aliases in **ML Models**. Then remove the
example schema, which also removes its tables:

```sql no-run
DROP SCHEMA lake.ml_demo CASCADE;
```

## Limits and errors

- Training needs enough usable rows. Classification also needs enough rows
  of each category for the evaluation split.
- Use a numeric target for regression, and a regular time step for a
  forecast.
- Every column you name in `TARGET`, `TIMESTAMP_COLUMN`, `SERIES` or
  `FEATURES` must be in the training query's `SELECT` list. Otherwise the
  statement is refused before training starts, and the message lists the
  columns the query returns.
- A column the model cannot read, such as a `VARIANT`, fails with
  `LAKESPACE_TYPE_MISMATCH`; cast it in `INPUT`.
- A model or alias your role does not have fails with
  `LAKESPACE_OBJECT_NOT_FOUND`.
- `CREATE ML_MODEL`, `ML_PREDICT` and `ML_FORECAST` are not LakeSpace SQL;
  the message names the form to use instead.
- Training can take longer than a normal query. Check its scores before
  you point an alias at a new version.
