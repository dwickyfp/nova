# Query and expression grammar

Target grammar from [ADR-002](../ADR-002-lakespace-sql-dialect.md). Notation and
lexical rules are in [README.md](README.md).

## 1. Query structure `[v1]`

```ebnf
query        ::= [ with_clause ] set_expr [ order_by ] [ limit_clause ]
with_clause  ::= WITH [ RECURSIVE ] list(cte)
cte          ::= identifier [ '(' list(column_name) ')' ] AS '(' query ')'

set_expr     ::= select_core
               | '(' query ')'
               | set_expr set_op set_expr
set_op       ::= UNION [ ALL ] [ BY NAME ]
               | INTERSECT
               | EXCEPT
-- INTERSECT binds tighter than UNION and EXCEPT, which associate left.
-- UNION BY NAME matches columns by name; a column missing on one side is NULL.

select_core  ::= SELECT [ DISTINCT ] list(select_item)
                 [ FROM list(from_item) ]
                 [ WHERE expr ]
                 [ group_by ]
                 [ HAVING expr ]
                 [ WINDOW list(identifier AS '(' window_spec ')') ]
                 [ QUALIFY expr ]

select_item  ::= expr [ [ AS ] identifier ]
               | [ identifier '.' ] '*' star_modifiers
star_modifiers ::= [ ILIKE string_literal | EXCLUDE '(' list(column_name) ')' ]
                   [ REPLACE '(' list(expr AS column_name) ')' ]
                   [ RENAME '(' list(column_name AS identifier) ')' ]
-- ILIKE and EXCLUDE are mutually exclusive. The modifiers appear in this order.

group_by     ::= GROUP BY ALL
               | GROUP BY list(group_element)
group_element ::= expr
                | ROLLUP '(' list(expr) ')'
                | CUBE '(' list(expr) ')'
                | GROUPING SETS '(' list('(' [ list(expr) ] ')') ')'

order_by     ::= ORDER BY list(expr [ ASC | DESC ] [ NULLS ( FIRST | LAST ) ])
limit_clause ::= LIMIT expr [ OFFSET expr ]
```

Rules:

- `GROUP BY ALL` groups by every select item that contains no aggregate or
  window function.
- `QUALIFY` filters on window function results after `WINDOW` is evaluated,
  the same way `HAVING` filters after aggregation.
- A CTE that refers to itself without `RECURSIVE` is an error with the hint
  `add RECURSIVE`.
- Default null ordering: `ASC NULLS LAST`, `DESC NULLS FIRST`.
- `ORDER BY` and `GROUP BY` positions (`ORDER BY 1`) are accepted.
- Without `ORDER BY`, row order is not defined, and `LIMIT` returns an
  arbitrary subset.
- Not part of the dialect: `TOP` (use `LIMIT`), `MINUS` (use `EXCEPT`),
  `FETCH FIRST` (use `LIMIT`), `CONNECT BY` (use `WITH RECURSIVE`), pipe
  operators, `SELECT INTO`.

## 2. FROM items

```ebnf
from_item    ::= table_ref
               | from_item join_type JOIN from_item join_condition
               | from_item CROSS JOIN from_item
               | from_item NATURAL join_type JOIN from_item          -- rejected, see below
               | from_item ASOF JOIN from_item
                   MATCH_CONDITION '(' expr asof_op expr ')'
                   [ ON expr | USING '(' list(column_name) ')' ]          -- [v1, single node]
               | from_item ',' LATERAL flatten_call [ alias ]            -- [v1]
               | from_item ',' LATERAL '(' query ')' alias              -- [v1]
               | from_item pivot_clause                                  -- [v1]
               | from_item unpivot_clause                                -- [v1]
join_type    ::= [ INNER ] | LEFT [ OUTER ] | RIGHT [ OUTER ] | FULL [ OUTER ]
join_condition ::= ON expr | USING '(' list(column_name) ')'
asof_op      ::= '>=' | '>' | '<=' | '<'

table_ref    ::= object_name [ time_travel | changes_clause ] [ sample_clause ] [ alias ]
               | dynamic_name [ alias ]
               | '(' query ')' alias
               | TABLE '(' table_function_call ')' [ alias ]
               | TABLE '(' model_function ')' [ alias ]                   -- §2.6
               | stage_ref [ '(' FORMAT '=>' format_spec ')' ] [ alias ]  -- pipelines.md
               | SEMANTIC_VIEW '(' semantic_view_query ')' [ alias ]       -- [P2]
alias        ::= [ AS ] identifier [ '(' list(identifier) ')' ]

table_function_call ::= identifier '(' [ list(named_arg) ] ')'
named_arg    ::= identifier '=>' expr
```

- `NATURAL JOIN` is rejected (`LAKESPACE_FEATURE_UNSUPPORTED`, hint: use `USING`):
  it changes meaning silently when a column is added.
- `INNER` is the default join type; writing `INNER JOIN` or `JOIN` is the same
  join, because the keyword is optional, not a second spelling.
- Table functions use named arguments only. Positional arguments to a table
  function are an error.

An `ASOF JOIN` returns one row for every left row. `MATCH_CONDITION` compares
a left expression with a right expression. For `>=` or `>`, the match is
the greatest qualifying right value. For `<=` or `<`, it is the smallest.
An optional `ON` groups rows by equality keys joined with `AND`. `USING`
groups by same-named keys. A NULL key or match value cannot match.
Unmatched left rows receive NULLs for right columns. When right rows tie
on the keys and match value, any one of them can supply the result.

Both inputs use the active role's filtered and masked rows. The single-node
operator charges its retained right input to the session memory pool and
releases it when the stream ends or is cancelled. Distributed sessions
reject the query with `LAKESPACE_FEATURE_UNSUPPORTED` before submission.

### 2.1 Time travel and change queries

```ebnf
time_travel    ::= ( AT | BEFORE ) '(' point ')'                  -- [v1]
point          ::= SNAPSHOT '=>' integer_literal
                 | TIMESTAMP '=>' expr                             -- must be TIMESTAMPTZ
                 | OFFSET '=>' signed_duration
                 | QUERY '=>' string_literal                       -- a LakeSpace query ID

changes_clause ::= CHANGES '(' MODE '=>' ( ALL | APPEND_ONLY ) ')'
                   AT '(' point ')' [ END '(' point ')' ]          -- [v1]
```

- `AT` reads the table as of the snapshot current at that point. `BEFORE`
  reads the snapshot immediately before it. `QUERY` resolves to the snapshot
  a past LakeSpace query read or wrote.
- A `TIMESTAMP` point must be a `TIMESTAMPTZ` value. A wall-clock
  `TIMESTAMP` is `LAKESPACE_TYPE_MISMATCH` with the hint
  `write TIMESTAMPTZ '... +07:00'`. A point outside retention is
  `LAKESPACE_SNAPSHOT_EXPIRED`; LakeSpace never substitutes the nearest newer snapshot.
- `CHANGES` returns the row-level changes between two snapshots, with the
  same metadata columns as a stream ([pipelines.md](pipelines.md)). `END`
  defaults to the current snapshot.
- What the engine serves today: the changes of the commits after the
  snapshot current at `AT` through the one current at `END`, read from the
  table's change records as a stream reads them. An update is a `DELETE`
  and an `INSERT` with `lakespace$is_update`; `APPEND_ONLY` returns plain
  inserts alone. The role's row filter and masks apply to every event, and
  a role that cannot read the table is refused before its history is
  read. The table must track its changes (a stream on it turns tracking
  on): an untracked table, or a range over commits made before tracking
  began, is `LAKESPACE_FEATURE_UNSUPPORTED` rather than a partial answer. A
  point the table no longer holds is `LAKESPACE_SNAPSHOT_EXPIRED`, an `END`
  before `AT` is `LAKESPACE_SYNTAX_ERROR`, and `AT (QUERY => ...)` is
  `LAKESPACE_FEATURE_UNSUPPORTED`. Published dynamic tables have no change
  history to read. The events are held in memory like a stream's.
- The admission validator admits only these points
  ([ADR-002 §6](../ADR-002-lakespace-sql-dialect.md#6-implementation-design)).
  The planner reads each `AT`/`BEFORE` table from the table format's history
  and applies the role's policies to it as to the current table. A role
  that cannot read the table is refused before query history lookup.
- A published dynamic table exposes its current authorized publication. Historical
  reads, including `QUERY` points, return `LAKESPACE_FEATURE_UNSUPPORTED` after
  the gateway verifies the reader’s current publication access.
- With gateway query records, `QUERY` accepts a successful statement's ID.
  A user can reference their own queries. The active `accountadmin` role can
  reference another user's queries, subject to its own table policies.
  `AT` uses the recorded Iceberg read snapshot or committed INSERT target
  snapshot. `BEFORE` uses that snapshot's retained parent. Receipts use the
  Iceberg table UUID, including for tables read by a dynamic PIVOT value
  query. Restoring a dropped table under another name keeps its receipts.
  A replacement table gets its own UUID and query history.
  A hidden, missing or unfinished query returns `LAKESPACE_OBJECT_NOT_FOUND`.
  A visible query without a retained snapshot for that table returns
  `LAKESPACE_SNAPSHOT_EXPIRED`. Multiple read snapshots for the same table
  return `LAKESPACE_AMBIGUOUS_NAME`. Query records predating migration 0023
  contain no snapshots.

### 2.2 Sampling `[v1]`

```ebnf
sample_clause ::= SAMPLE '(' ( integer_literal ROWS | decimal_or_integer PERCENT ) ')'
                  [ SEED '(' integer_literal ')' ]
```

`PERCENT` is row-level (each row independently). `SEED` makes the sample
repeatable on the same snapshot. `TABLESAMPLE` and method keywords
(`BERNOULLI`, `SYSTEM`, `BLOCK`) are not part of the dialect.

### 2.3 Flatten `[v1]`

```ebnf
flatten_call ::= FLATTEN '(' INPUT '=>' expr
                 [ ',' PATH '=>' string_literal ]
                 [ ',' OUTER '=>' boolean_literal ]
                 [ ',' RECURSIVE '=>' boolean_literal ]
                 [ ',' MODE '=>' ( OBJECT | ARRAY | BOTH ) ] ')'
```

`FLATTEN` is a table function over a `VARIANT`, `ARRAY` or `MAP` value. Its
output columns are `seq BIGINT`, `key VARCHAR`, `path VARCHAR`,
`index BIGINT`, `value VARIANT` and `this VARIANT`. With `OUTER => TRUE` an
empty or NULL input produces one row of NULLs. It is used as
`, LATERAL FLATTEN(...)` or `TABLE(FLATTEN(...))`.

### 2.4 Pivot and unpivot `[v1]`

```ebnf
pivot_clause   ::= PIVOT '(' aggregate_call FOR column_name IN '(' pivot_values ')' ')'
                   [ alias ]
pivot_values   ::= list(expr [ AS identifier ])
                 | ANY [ ORDER BY list(expr [ ASC | DESC ]) ]
                 | query
unpivot_clause ::= UNPIVOT [ INCLUDE NULLS | EXCLUDE NULLS ]
                   '(' identifier FOR identifier IN '(' list(column_name [ AS identifier ]) ')' ')'
                   [ alias ]
```

`ANY` and subquery value lists fix the output columns at bind time on the
snapshot being read. If the values change later, a stored view over the pivot
is invalidated instead of changing shape.

- `PIVOT` takes one aggregate call and one pivot column of its input. The
  output is the input's other columns, those the aggregate does not read,
  which group the rows, then one column per value: the aggregate over the
  rows whose pivot column equals the value, `NULL` (or `0` for `COUNT`)
  where none do. A value with an alias names its column; one without is
  named by its SQL text, so `'JAN'` names the column `'JAN'` and `1` the
  column `1`. `AS p (c1, c2, ...)` renames the output columns.
- `ANY` takes every non-`NULL` value of the pivot column, in ascending
  order or in its `ORDER BY`. A subquery's first and only column gives the
  values, in its `ORDER BY` or else ascending, without `NULL`s or
  duplicates. Both read under the active role's row filters and masks, so a
  value the role cannot see never names a column. They take at most 1000
  values and cannot read query parameters (`LAKESPACE_FEATURE_UNSUPPORTED`).
- `UNPIVOT (v FOR k IN (c1 [AS a1], ...))` keeps the input's other
  columns, then `k`, the column's name or alias as a string, then `v`, its
  value in the columns' common type. Rows whose value is `NULL` are left
  out unless `INCLUDE NULLS` is given; `EXCLUDE NULLS` is the default.
- A column the clause names that its input lacks is `LAKESPACE_COLUMN_NOT_FOUND`;
  two output columns with one name are `LAKESPACE_AMBIGUOUS_NAME`. More than one
  aggregate, an expression as the pivot column or an unpivoted column, and
  `DEFAULT ON NULL` are `LAKESPACE_SYNTAX_ERROR`.

### 2.5 Window specification `[v1]`

```ebnf
window_call ::= function_call [ ( IGNORE | RESPECT ) NULLS ] OVER ( identifier | '(' window_spec ')' )
window_spec ::= [ identifier ]
                [ PARTITION BY list(expr) ]
                [ order_by ]
                [ frame ]
frame       ::= ( ROWS | RANGE | GROUPS ) ( frame_bound | BETWEEN frame_bound AND frame_bound )
frame_bound ::= UNBOUNDED PRECEDING | UNBOUNDED FOLLOWING | CURRENT ROW
              | expr PRECEDING | expr FOLLOWING
```

`IGNORE NULLS` applies to `LAG`, `LEAD`, `FIRST_VALUE`, `LAST_VALUE` and
`NTH_VALUE`. The implicit frame with `ORDER BY` is
`RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW`; Studio suggests writing
the frame explicitly.

### 2.6 Model functions `[v1]`

```ebnf
model_function ::= FORECAST '(' MODEL '=>' model_ref ',' HORIZON '=>' integer_literal
                     [ ',' SERIES '=>' string_literal ] [ ',' LEVEL '=>' integer_literal ] ')'
                 | PREDICT '(' MODEL '=>' model_ref ',' INPUT '=>' '(' query ')' ')'
model_ref      ::= identifier | string_literal
```

Both are used as `TABLE(FORECAST(...))` and `TABLE(PREDICT(...))`, with
the named arguments in any order.

**What.** `FORECAST` returns the next `HORIZON` periods of a forecast model
as rows of `timestamp TIMESTAMP`, `series VARCHAR`, `prediction DOUBLE`,
`lower DOUBLE` and `upper DOUBLE`; `lower` and `upper` bound a `LEVEL`
percent interval (default 95, from 1 to 99). `SERIES` picks one series of a
model trained with `SERIES`. `PREDICT` returns every row of its `INPUT`
query with one more column, `prediction VARIANT`: the model's answer for
that row, a number for a regression model and the class for a
classification model. `MODEL` names a model the caller owns in the current
database (used at its current version) or one of the caller's model aliases
there; an unquoted name is folded to lower case.

**Why.** Models are trained and stored by the LakeSpace app (`CREATE MODEL`,
[ddl.md §6](ddl.md)). On StarRocks the app read its own ML syntax
(`ML_FORECAST`, `ML_PREDICT`) with its own grammar. On
LakeSpace the gateway owns the syntax: it runs the `INPUT` query as the
caller, so grants, row filters and masks apply to the rows a model sees,
and asks the app only for what it owns, the model's answer. The app's ML
syntax is refused on LakeSpace with a hint to these forms.

**How it behaves.**

- The gateway asks the app's ML service with the caller's user, active
  role, current database and query ID. Each request is an audit event of
  the caller with the model and row count, never a row or a prediction.
- `FORECAST` asks once, when its scan runs; `EXPLAIN` asks nothing.
- `PREDICT` sends the `INPUT` rows in batches of 1000 by default, a few
  batches at a time, each row as an object of its columns with `NULL`
  columns left out. A statement sends at most 1 000 000 rows by default;
  past that it fails with `LAKESPACE_RESOURCE_EXHAUSTED`. A request that
  does not finish within the gateway's timeout (120 seconds by default)
  fails the same way. The operator sets these limits.
- A column the model cannot read (for example a `VARIANT`) is
  `LAKESPACE_TYPE_MISMATCH` with a hint to cast it in `INPUT`. An `INPUT`
  that already has a column named `prediction` is `LAKESPACE_OBJECT_EXISTS`.
- A model or alias the caller does not have is `LAKESPACE_OBJECT_NOT_FOUND`.
  Rows the model cannot score, a forecast model given to `PREDICT` or an
  unknown series is `LAKESPACE_TYPE_MISMATCH`.
- A missing or repeated argument, an unknown argument, a `HORIZON` that is
  not a whole number from 1 to 10 000, a `LEVEL` outside 1 to 99, an unquoted
  `SERIES` or an `INPUT` that is not a query in parentheses is
  `LAKESPACE_SYNTAX_ERROR` before anything runs.
- A gateway that is not connected to the app's ML service refuses both with
  `LAKESPACE_FEATURE_UNSUPPORTED`.

```sql
SELECT "timestamp", prediction, lower, upper
FROM TABLE(FORECAST(MODEL => daily_demand, HORIZON => 14, LEVEL => 80));

SELECT id, prediction
FROM TABLE(PREDICT(MODEL => churn,
                   INPUT => (SELECT id, visits, spend FROM customers)));
```

## 3. Expressions `[v1]`

```ebnf
expr ::= literal | parameter | column_ref | '(' expr ')' | '(' query ')'
       | unary_op expr | expr binary_op expr
       | expr '::' data_type
       | CAST '(' expr AS data_type ')'
       | TRY_CAST '(' expr AS data_type ')'
       | expr variant_path
       | expr [ NOT ] ( LIKE | ILIKE ) expr
       | expr [ NOT ] ( LIKE | ILIKE ) ( ANY | ALL ) '(' list(expr) ')'
       | expr [ NOT ] BETWEEN expr AND expr
       | expr [ NOT ] IN '(' ( list(expr) | query ) ')'
       | expr IS [ NOT ] NULL
       | expr IS [ NOT ] DISTINCT FROM expr
       | expr IS [ NOT ] ( TRUE | FALSE )
       | [ NOT ] EXISTS '(' query ')'
       | case_expr
       | function_call | aggregate_call | window_call
       | array_constructor | struct_constructor
       | interval_expr
column_ref     ::= identifier [ '.' identifier [ '.' identifier [ '.' identifier ] ] ]
                 -- column | rel.column | schema.rel.column | db.schema.rel.column
case_expr      ::= CASE [ expr ] ( WHEN expr THEN expr )+ [ ELSE expr ] END
function_call  ::= object_name '(' [ list(expr) | list(named_arg) ] ')'
aggregate_call ::= identifier '(' [ DISTINCT ] [ list(expr) | '*' ] ')'
                   [ WITHIN GROUP '(' order_by ')' ]
                   [ FILTER '(' WHERE expr ')' ]
array_constructor  ::= ARRAY_CONSTRUCT '(' [ list(expr) ] ')'
struct_constructor ::= STRUCT_CONSTRUCT '(' [ list(identifier '=>' expr) ] ')'
interval_expr  ::= INTERVAL signed_duration
                 | INTERVAL integer_literal ( MONTH | MONTHS | YEAR | YEARS )
```

### 3.1 Operator precedence

From highest to lowest:

| Level | Operators | Associativity |
|---|---|---|
| 1 | `::`, variant path `:` `.` `[ ]` | left |
| 2 | unary `+` `-` | right |
| 3 | `*` `/` `%` | left |
| 4 | `+` `-` | left |
| 5 | `\|\|` | left |
| 6 | `=` `<>` `<` `<=` `>` `>=`, `IS`, `LIKE`, `ILIKE`, `BETWEEN`, `IN` | none |
| 7 | `NOT` | right |
| 8 | `AND` | left |
| 9 | `OR` | left |

- `!=` is not accepted; the one spelling is `<>`.
- `-x::INT` casts `x` first, then negates.
- Integer `/` integer returns `DECIMAL`, never a truncated integer; the result
  scale follows the arithmetic table in the type contract. Division by zero
  is `LAKESPACE_DIVISION_BY_ZERO`.
- Comparison chains (`a < b < c`) are a syntax error.

### 3.2 Variant paths `[v1]`

```ebnf
variant_path ::= ':' path_key path_step*
               | '[' expr ']' path_step*
path_step    ::= '.' path_key | '[' expr ']'
path_key     ::= unquoted_identifier | quoted_identifier
```

- `v:customer.address[0].city` and `v['customer']['address'][0]['city']` are
  the same access. The result type is `VARIANT`; cast it to use it as another
  type (`v:amount::DECIMAL(18,2)`).
- Path keys are case-sensitive, unlike column names. `v:Customer` and
  `v:customer` read different keys. A key that is not a valid identifier uses
  double quotes: `v:"first name"`.
- A missing key or out-of-range index returns SQL `NULL`. A JSON `null` stored
  in the variant stays a variant null; `IS_VARIANT_NULL(v:x)` tells them apart.
- Bracket access with an integer on an `ARRAY(T)` column returns `T`, with a
  string on a `MAP(VARCHAR, T)` returns `T`, and on a `STRUCT` the dot form
  `s.field` is used instead.

### 3.3 Casts

- `CAST(x AS T)` and `x::T` are one operation; `::` is the operator form.
- `TRY_CAST` accepts every source and target pair that `CAST` accepts. It
  returns `NULL` only when the value cannot be converted. Authorization,
  storage and other errors still fail.
- There is no implicit cast from strings to numbers, dates or timestamps.
  Typed literals (`DATE '2026-11-30'`) or explicit casts are required.
  Implicit widening between numeric types follows the type contract.

### 3.4 Semantic view query `[P2]`

```ebnf
semantic_view_query ::= object_name
                        [ DIMENSIONS list(identifier) ]
                        [ METRICS list(identifier) ]
                        [ WHERE expr ]
```
