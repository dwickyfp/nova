---
title: Semantic views from Ossie YAML
description: Create a semantic view from an Apache Ossie YAML model, check it first, and read any view back as Ossie YAML.
---

## What it is

[Apache Ossie](https://github.com/apache/ossie) is an open format for semantic
models: the tables a model reads, how they join, and the business fields and
metrics defined on them. LakeSpace reads and writes Ossie **0.1.1**, so a
model written for another tool becomes a LakeSpace
[semantic view](/docs/ai-ml/semantic-views), and a LakeSpace view can be
taken to another tool.

Two system procedures do this in SQL:

- `SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML` checks an Ossie YAML and
  creates one semantic view from it.
- `SYSTEM$READ_OSSIE_YAML_FROM_SEMANTIC_VIEW` returns a semantic view as Ossie
  YAML.

The same actions are on the **Semantic Views** page as **Import Ossie YAML**
and **Export Ossie YAML**.

## Before you start

To create a view, your active role needs:

- the **CREATE SEMANTIC VIEW** privilege on the schema the view goes into (or
  ownership of that schema), and **USAGE** on its database and schema;
- read access to every table the model names as a `source`.

Your role becomes the owner of the view. Reading a view back needs only
access to the view and to its tables.

An administrator grants the privilege like this:

```sql no-run
GRANT CREATE SEMANTIC VIEW ON SCHEMA retail.public TO ROLE analyst;
```

## Syntax

```sql no-run
CALL SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML(
  '<database>.<schema>',
  $$<Ossie YAML>$$
  [, <validate_only> ]
);

CALL SYSTEM$READ_OSSIE_YAML_FROM_SEMANTIC_VIEW('<database>.<schema>.<view>');
```

- The first argument is where the view is created. The view's name is the
  `name` of the semantic model in the YAML.
- Put the YAML between `$$` and `$$` so its quotes and line breaks are kept.
- `validate_only` is `TRUE` or `FALSE` (the default). With `TRUE` every check
  runs, including your privileges and your access to each table, and nothing
  is created.
- Each procedure returns one row: `status` for create, `ossie_yaml` for read.
- Run the procedures in the SQL worksheet, a notebook or a
  [MySQL client](/docs/sql/mysql-clients).

## Example

Create two small tables for the model to read:

```sql
CREATE TABLE retail.public.stores (store_id BIGINT NOT NULL, region VARCHAR);
INSERT INTO retail.public.stores VALUES (1, 'north'), (2, 'south');
CREATE TABLE retail.public.orders (order_id BIGINT NOT NULL, store_id BIGINT, amount DECIMAL(12, 2));
INSERT INTO retail.public.orders VALUES (10, 1, 25.00), (11, 1, 15.00), (12, 2, 40.50);
```

Check the model first. Nothing is created:

```sql
CALL SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML('retail.public', $$
version: "0.1.1"
semantic_model:
  - name: store_revenue
    description: Order revenue by store region
    datasets:
      - name: orders
        source: retail.public.orders
        primary_key: [order_id]
        fields:
          - name: order_id
            expression:
              dialects:
                - dialect: ANSI_SQL
                  expression: order_id
          - name: store_id
            expression:
              dialects:
                - dialect: ANSI_SQL
                  expression: store_id
          - name: amount
            expression:
              dialects:
                - dialect: ANSI_SQL
                  expression: amount
      - name: stores
        source: retail.public.stores
        primary_key: [store_id]
        fields:
          - name: store_id
            expression:
              dialects:
                - dialect: ANSI_SQL
                  expression: store_id
          - name: region
            expression:
              dialects:
                - dialect: ANSI_SQL
                  expression: region
            dimension:
              is_time: false
            label: Region
    relationships:
      - name: orders_to_stores
        from: orders
        to: stores
        from_columns: [store_id]
        to_columns: [store_id]
    metrics:
      - name: total_amount
        expression:
          dialects:
            - dialect: ANSI_SQL
              expression: SUM(orders.amount)
        description: Sum of order amounts
$$, TRUE);
```

```text
status
The Ossie YAML is valid for creating semantic view retail.public.store_revenue. No object has been created yet.
```

Run the same call without `TRUE` to create the view. It is checked and
published, so it can be queried at once:

```sql
CALL SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML('retail.public', $$
version: "0.1.1"
semantic_model:
  - name: store_revenue
    description: Order revenue by store region
    datasets:
      - name: orders
        source: retail.public.orders
        primary_key: [order_id]
        fields:
          - name: order_id
            expression:
              dialects:
                - dialect: ANSI_SQL
                  expression: order_id
          - name: store_id
            expression:
              dialects:
                - dialect: ANSI_SQL
                  expression: store_id
          - name: amount
            expression:
              dialects:
                - dialect: ANSI_SQL
                  expression: amount
      - name: stores
        source: retail.public.stores
        primary_key: [store_id]
        fields:
          - name: store_id
            expression:
              dialects:
                - dialect: ANSI_SQL
                  expression: store_id
          - name: region
            expression:
              dialects:
                - dialect: ANSI_SQL
                  expression: region
            dimension:
              is_time: false
            label: Region
    relationships:
      - name: orders_to_stores
        from: orders
        to: stores
        from_columns: [store_id]
        to_columns: [store_id]
    metrics:
      - name: total_amount
        expression:
          dialects:
            - dialect: ANSI_SQL
              expression: SUM(orders.amount)
        description: Sum of order amounts
$$);
```

```text
status
Semantic view retail.public.store_revenue was successfully created from Ossie YAML.
```

On the view's **Overview**, **Explore the numbers** with **total_amount**
broken down by **region** shows north 40.00 and south 40.50.

Read the view back as Ossie YAML:

```sql
CALL SYSTEM$READ_OSSIE_YAML_FROM_SEMANTIC_VIEW('retail.public.store_revenue');
```

The `ossie_yaml` column holds the whole model. Importing it again, in another
schema, creates the same view.

## Import and export on the Semantic Views page

1. Open **Semantics → Semantic Views**, click **...** in the page header and
   choose **Import Ossie YAML...**.
2. Choose the **Database**, such as `retail.public`. The list shows every
   database your role can see, written `<catalog>.<database>`; the view is
   created in it.
3. Click **Upload file** to pick a `.yaml` file, or paste the YAML into
   **Ossie YAML**.
4. Click **Validate**. The result lists every error and warning with its
   place in the YAML, such as `semantic_model[0].datasets[1].source`.
5. When the check passes, click **Create**. The new view opens.

Changing the database or the YAML asks for a new **Validate** before
**Create**.

To export, open a view and click **Export Ossie YAML** in its header. The
file, named `<view>.ossie.yaml`, holds the live version. A view with no
live version yet exports its latest version to the people who can edit it.

## How Ossie maps onto a semantic view

| Ossie | In the semantic view |
| --- | --- |
| `semantic_model` (exactly one) | The view: `name`, `description`, `ai_context` |
| `datasets` | Its tables: `source` (a table or view, `database.schema.table`), `primary_key`, `unique_keys`, `description`, `ai_context` |
| `fields` | Its fields; a field with `dimension` is a breakdown, and `is_time: true` makes it a date breakdown. `label` is kept. |
| `relationships` | Its joins, each from many rows of `from` to one row of `to` |
| `metrics` | Its metrics |
| `expression.dialects` | The `ANSI_SQL` expression is the one LakeSpace runs |

Settings only LakeSpace has, such as filters, a metric's format or a
dataset's grain, are exported in one `custom_extensions` entry per item with
`vendor_name: COMMON` and a `lakespace` key, so an import gives them back.

## Limits and errors

A problem is never skipped. Errors stop the call and nothing is created.
Warnings are listed after the `status` (and in the dialog), and the fields
they name are kept in the view. If the view is created but its check or
publication then fails, it stays a draft, and the `status` says so and why.

| What | Reported as |
| --- | --- |
| A key Ossie 0.1.1 does not define | Error naming the key and its place |
| More than one model in `semantic_model` | Error at `semantic_model[1]`: one call creates one view |
| A model written without the `semantic_model` list | Error at `semantic_model` |
| An expression with no `ANSI_SQL` entry | Error at its `expression.dialects` |
| Another dialect (`SNOWFLAKE`, `DATABRICKS`, `TABLEAU`, `MDX`, `MAQL`) beside `ANSI_SQL` | Warning; kept and exported again, not run |
| A `source` that is a SQL query | Error: name a table or view |
| A `custom_extensions` entry of another vendor | Warning; kept and exported again, not used |
| A `version` other than `0.1.1` | Error at `version` |
| A table your role cannot read | Error at that dataset's `source` |
| A view of the same name in the schema | Error at `semantic_model[0].name`; the view is not replaced |

A call that fails stops with the error code `procedure_refused` and lists up
to 20 problems, each as `<place in the YAML>: <message>`:

```sql fails=procedure_refused
CALL SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML('retail.public', $$
version: "0.1.1"
semantic_model:
  - name: big_orders
    datasets:
      - name: orders
        source: SELECT * FROM retail.public.orders WHERE amount > 20
$$, TRUE);
```

A role without **CREATE SEMANTIC VIEW** on the schema gets: `The active role
may not create a semantic view in retail.public; it needs CREATE SEMANTIC VIEW
on the schema`. A schema that does not exist, or that your role cannot see,
gets: `The schema retail.missing does not exist, or the active role cannot see
it`.

A client connected straight to the engine over Arrow Flight SQL gets
`LAKESPACE_FEATURE_UNSUPPORTED` for the procedures; run them in the SQL
worksheet, a notebook or a MySQL client. `SELECT ... FROM SEMANTIC_VIEW(...)` is not available yet;
query a view from its page, in LakeStudio or through an agent.
