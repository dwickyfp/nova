---
title: Use SQL results in Python
description: Name a SQL result, use it as a DataFrame, and display a chart.
---

## Before you start

Open a notebook and [start its runtime](/docs/notebooks/create-and-run).
Run cells in the order below: later cells use the earlier result.

## Create a named SQL result

Add a SQL cell with this query and set **Result name** to `regions`:

```sql
SELECT * FROM (VALUES ('Jakarta', 100), ('Bandung', 200)) t(region, amount)
```

Click **Run this cell**. The output contains two rows and the columns `region`
and `amount`. The default SQL engine is DuckDB, which runs inside the notebook.

## Read the result in Python

Add a Python cell below it:

```python
print('rows', regions.df().shape[0])
regions.df()
```

It prints `rows 2` and displays a DataFrame containing the SQL result. A result
name refers to live runtime state, so rerun the SQL cell after a restart.

## Query LakeSpace data

SQL cells run in DuckDB inside the notebook. To read LakeSpace tables from a
SQL cell, wrap a LakeSpace query in `mysql_query('lakespace', ...)` and name
each table in full, as `database.schema.table`. You see only data your active
role can read.

After you create the example table from
[Query and change LakeSpace data with lakespace](/docs/notebooks/lakespace) and insert
its first two rows, this SQL cell returns `id` 1 with `amount` 100 and `id` 2
with `amount` 200:

```sql
SELECT * FROM mysql_query('lakespace', 'SELECT id, amount FROM lake.notebook_demo.orders ORDER BY id')
```

The output says **Computed in DuckDB**: the LakeSpace query runs in LakeSpace
and DuckDB receives its rows. That page describes the rest of the
`lakespace` connection. Use the SQL worksheet for database creation and
administration.

### When LakeSpace data is unavailable

The runtime reaches LakeSpace only when an administrator has set up notebook
access to LakeSpace data on your deployment. If the runtime cannot reach it,
click the runtime status at the left of the toolbar: the menu says why. A cell
that reads LakeSpace tables then fails with "LakeSpace tables are not
available in this runtime". Local DuckDB SQL and Python still work.

- Restart the runtime to connect again.
- If the menu still says LakeSpace data is not reachable or not set up, ask
  an administrator to check notebook access to LakeSpace data.
- If it asks you to sign in again, sign out, sign in and restart the runtime.

## Display a chart

Run this in a Python cell:

```python
import matplotlib.pyplot as plt
plt.plot([1, 3, 2]); plt.show()
```

The image appears below the cell. Table results also offer **Table** and
**Chart** views. **Copy rows as CSV** and **Download rows as CSV** use the rows
in the displayed preview, so check any truncation message before treating an
export as the full dataset.

## Limits and errors

- SQL cells and Python variables share a runtime, but their execution order
  matters. Moving a cell does not execute it.
- A name that has not been created in the current runtime cannot be read.
- Displayed tables are previews. Keep larger computations in the runtime
  or the database instead of relying on every row being shown in the browser.
- HTML outputs cannot fetch arbitrary external scripts. A chart library that
  relies on downloading scripts may not render; matplotlib images work without that.
