# SQL dialect parser and planner evidence

Measured on 2026-11-30 for [ADR-002](../ADR-002-lakespace-sql-dialect.md). These
files are inputs to the decision, not product behavior.

| File | Content |
|---|---|
| [parser-corpus.sql](parser-corpus.sql) | 126 statements written for this study in the style of the reference dialect, one per `-- @id` marker, covering DDL, queries, DML, transactions, data engineering objects and governance |
| [sqlparser-0.62.0-results.tsv](sqlparser-0.62.0-results.tsv) | Parse result per statement with `sqlparser` 0.62.0 (the version pinned by DataFusion 55.x) |
| [sqlparser-0.64.0-results.tsv](sqlparser-0.64.0-results.tsv) | The same with `sqlparser` 0.64.0, the latest release on 2026-11-30 |
| [datafusion-plan-corpus.sql](datafusion-plan-corpus.sql) | The query and DML subset given to the planner |
| [datafusion-55.3.0-plan-results.tsv](datafusion-55.3.0-plan-results.tsv) | `PLAN_OK` or the planner error per statement, DataFusion 55.3.0 |
| [datafusion-55.3.0-silent-drop-plans.txt](datafusion-55.3.0-silent-drop-plans.txt) | Logical plans for the statements whose clause disappears during planning |

Parser TSV columns: `id`, the `SnowflakeDialect` result (`OK:<Statement variant>`
or `ERR:<message>`), the display of the parsed AST, the `GenericDialect`
result, and the `GenericDialect` display.

## Method

1. Each statement was parsed with `SnowflakeDialect` and `GenericDialect`,
   the top-level `Statement` variant was recorded, and the display output was
   parsed again to check that the round trip is stable.
2. The query and DML subset was planned with
   `SessionState::create_logical_plan` on DataFusion 55.3.0 with
   `sql_parser.dialect = Snowflake` against in-memory tables.
3. For statements that parsed but looked suspicious, the `Debug` AST was read
   by hand to see whether a clause's meaning was lost.

The small Rust harnesses that produced these files live in the analysis
workspace, not in this repository, because this change is documentation
only. They run offline against the local cargo registry.

## Results

- `SnowflakeDialect` parsed 99 of 126 statements on 0.64.0 and 98 on 0.62.0.
  The only difference between the versions on this corpus is
  `CREATE FILE FORMAT` (fails on 0.62.0, parses on 0.64.0). `GenericDialect`
  parsed 68 on 0.64.0.
- Five parsed statements lose meaning: `CREATE OR ALTER TABLE` is displayed
  and represented as a plain `CREATE TABLE`; `EXECUTE TASK t` becomes a
  prepared-statement `Execute` named `TASK`; three `SHOW` forms
  (`SHOW GRANTS`, `SHOW STREAMS`, `SHOW PARAMETERS`) become a raw token list.
- DataFusion 55.3.0 returns a plan without error, and without the clause,
  for `SAMPLE`, `TABLESAMPLE`, `AT`/`BEFORE`, `CHANGES` and `CONNECT BY`:
  each plan is a projection over a plain `TableScan` (see the plans file).
  A time travel query would therefore return current data without an error.
- Parse is not support: many forms parse but fail in planning (for example
  `PIVOT`, `ASOF JOIN`, `UPDATE ... FROM`, `DELETE ... USING`, `* RENAME`,
  the `NUMBER` type, `IFF`). `GROUP BY ALL` failed only because the test table
  summed a text column; the planner code supports it.

## Limits

- The corpus is a representative sample, not a complete grammar.
- Ballista was not tested.
- Reference-dialect behavior was taken from its public documentation and was
  not checked on a live account.
