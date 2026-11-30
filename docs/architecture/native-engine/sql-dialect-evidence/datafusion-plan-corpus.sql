-- @ddl.identifier_fn
SELECT * FROM IDENTIFIER('db.s.t')
-- @q.qualify
SELECT a, ROW_NUMBER() OVER (PARTITION BY a ORDER BY b) AS rn FROM t QUALIFY rn = 1
-- @q.pivot
SELECT * FROM sales PIVOT (SUM(amount) FOR quarter IN ('Q1', 'Q2')) AS p
-- @q.pivot_any
SELECT * FROM sales PIVOT (SUM(amount) FOR quarter IN (ANY ORDER BY quarter))
-- @q.unpivot
SELECT * FROM m UNPIVOT INCLUDE NULLS (sales FOR month IN (jan, feb))
-- @q.match_recognize
SELECT * FROM stock MATCH_RECOGNIZE (PARTITION BY sym ORDER BY ts MEASURES MATCH_NUMBER() AS m ONE ROW PER MATCH AFTER MATCH SKIP PAST LAST ROW PATTERN (a b+) DEFINE b AS price > LAG(price))
-- @q.lateral_flatten
SELECT f.value:name::STRING AS n FROM t, LATERAL FLATTEN(INPUT => t.src:items, OUTER => TRUE) f
-- @q.table_flatten
SELECT * FROM TABLE(FLATTEN(INPUT => PARSE_JSON('[1,2]')))
-- @q.cte_recursive
WITH RECURSIVE r (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 5) SELECT * FROM r
-- @q.minus
SELECT a FROM t MINUS SELECT a FROM u
-- @q.union_by_name
SELECT a, b FROM t UNION ALL BY NAME SELECT b, a FROM u
-- @q.sample_rows
SELECT * FROM t SAMPLE (10 ROWS)
-- @q.sample_block_seed
SELECT * FROM t TABLESAMPLE SYSTEM (5) SEED (42)
-- @q.select_exclude
SELECT * EXCLUDE (a, b) FROM t
-- @q.select_rename
SELECT * RENAME (a AS x) FROM t
-- @q.select_replace
SELECT * REPLACE (UPPER(b) AS b) FROM t
-- @q.select_ilike
SELECT * ILIKE '%id%' FROM t
-- @q.select_exclude_rename
SELECT * EXCLUDE a RENAME b AS c FROM t
-- @q.group_by_all
SELECT a, SUM(b) FROM t GROUP BY ALL
-- @q.rollup
SELECT a, b, SUM(c) FROM t GROUP BY ROLLUP (a, b)
-- @q.cube
SELECT a, b, SUM(c) FROM t GROUP BY CUBE (a, b)
-- @q.grouping_sets
SELECT a, b, SUM(c) FROM t GROUP BY GROUPING SETS ((a), (b), ())
-- @q.asof_join
SELECT * FROM trades t ASOF JOIN quotes q MATCH_CONDITION (t.ts >= q.ts) ON t.sym = q.sym
-- @q.cast_colon
SELECT '1'::NUMBER(10,2), v:a.b[0]::VARCHAR FROM t
-- @q.try_cast
SELECT TRY_CAST('x' AS INT)
-- @q.at_offset
SELECT * FROM t AT (OFFSET => -60*5)
-- @q.at_timestamp
SELECT * FROM t AT (TIMESTAMP => '2026-11-01 00:00:00'::TIMESTAMP_LTZ)
-- @q.before_statement
SELECT * FROM t BEFORE (STATEMENT => '8e5d0ca9-005e-44e6-b858-a8f5b37c5726')
-- @q.changes
SELECT * FROM t CHANGES (INFORMATION => DEFAULT) AT (OFFSET => -3600)
-- @q.semi_path_bracket
SELECT src['vehicle'][0]['price'] FROM t
-- @q.semi_path_quoted
SELECT src:"my key".x FROM t
-- @q.iff_nvl
SELECT IFF(a > 0, 'p', 'n'), NVL(b, 0), ZEROIFNULL(c), DATEADD(day, 1, d), DATE_TRUNC('month', d) FROM t
-- @q.named_args
SELECT * FROM TABLE(my_udtf(a => 1, b => 'x'))
-- @q.top
SELECT TOP 5 * FROM t
-- @q.window_ignore_nulls
SELECT LAG(a) IGNORE NULLS OVER (ORDER BY b) FROM t
-- @q.stage_select
SELECT $1, $2 FROM @my_stage/path/ (FILE_FORMAT => 'csv_fmt', PATTERN => '.*[.]csv')
-- @q.semantic_view_query
SELECT * FROM SEMANTIC_VIEW(sv DIMENSIONS customer.segment METRICS orders.total)
-- @q.pipe_flow
SHOW TABLES ->> SELECT "name" FROM $1
-- @q.connect_by
SELECT id FROM emp START WITH mgr IS NULL CONNECT BY PRIOR id = mgr
-- @q.like_any
SELECT * FROM t WHERE a LIKE ANY ('a%', 'b%')
-- @q.array_literal_object_literal
SELECT [1, 2, 3], {'a': 1, 'b': [2]}
-- @q.lambda
SELECT FILTER(arr, x -> x > 1) FROM t
-- @dml.insert_overwrite
INSERT OVERWRITE INTO t SELECT * FROM s
-- @dml.update_from
UPDATE t SET a = s.a FROM s WHERE t.id = s.id
-- @dml.delete_using
DELETE FROM t USING s WHERE t.id = s.id
-- @dml.merge
MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET a = s.a WHEN NOT MATCHED THEN INSERT (id, a) VALUES (s.id, s.a)
-- @dml.insert_multi_all
INSERT ALL INTO t (a) VALUES (a) INTO u (a) VALUES (a) SELECT a FROM s
-- @dml.update_simple
UPDATE t SET a = 1 WHERE id = 2
-- @dml.delete_simple
DELETE FROM t WHERE id = 2
-- @q.ident_case
SELECT ID, "id" FROM T
