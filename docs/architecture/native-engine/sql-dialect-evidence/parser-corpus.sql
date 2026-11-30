-- @ddl.create_or_replace_table
CREATE OR REPLACE TABLE db.s.t (id NUMBER(38,0) NOT NULL, v VARCHAR, ts TIMESTAMP_NTZ(9)) CLUSTER BY (id) DATA_RETENTION_TIME_IN_DAYS = 7 COMMENT = 'x'
-- @ddl.create_table_if_not_exists
CREATE TABLE IF NOT EXISTS t (a INT)
-- @ddl.create_table_with_tag
CREATE TABLE t (a INT) WITH TAG (cost_center = 'sales')
-- @ddl.create_table_copy_grants
CREATE OR REPLACE TABLE t COPY GRANTS AS SELECT 1 AS a
-- @ddl.create_transient_table
CREATE TRANSIENT TABLE t (a INT)
-- @ddl.create_table_clone
CREATE TABLE t2 CLONE t
-- @ddl.create_table_clone_at
CREATE TABLE t2 CLONE t AT (OFFSET => -3600)
-- @ddl.create_schema_clone
CREATE SCHEMA s2 CLONE s
-- @ddl.create_database
CREATE OR REPLACE DATABASE d DATA_RETENTION_TIME_IN_DAYS = 1
-- @ddl.create_or_alter_table
CREATE OR ALTER TABLE t (a INT, b VARCHAR)
-- @ddl.alter_table_set
ALTER TABLE t SET DATA_RETENTION_TIME_IN_DAYS = 3 CHANGE_TRACKING = TRUE COMMENT = 'c'
-- @ddl.alter_table_unset
ALTER TABLE t UNSET DATA_RETENTION_TIME_IN_DAYS, COMMENT
-- @ddl.alter_table_swap
ALTER TABLE t SWAP WITH t2
-- @ddl.alter_table_rename
ALTER TABLE IF EXISTS t RENAME TO t3
-- @ddl.alter_table_cluster_by
ALTER TABLE t CLUSTER BY (a)
-- @ddl.alter_table_set_tag
ALTER TABLE t SET TAG cost_center = 'x'
-- @ddl.alter_column_set_masking
ALTER TABLE t MODIFY COLUMN email SET MASKING POLICY email_mask
-- @ddl.alter_table_add_rap
ALTER TABLE t ADD ROW ACCESS POLICY rap ON (region)
-- @ddl.drop_table
DROP TABLE IF EXISTS t CASCADE
-- @ddl.undrop_table
UNDROP TABLE t
-- @ddl.show_tables
SHOW TERSE TABLES LIKE '%ord%' IN SCHEMA db.s STARTS WITH 'O' LIMIT 10 FROM 'A'
-- @ddl.show_schemas
SHOW SCHEMAS IN DATABASE db
-- @ddl.show_objects
SHOW OBJECTS IN ACCOUNT
-- @ddl.show_grants
SHOW GRANTS TO ROLE analyst
-- @ddl.show_streams
SHOW STREAMS IN SCHEMA s
-- @ddl.describe_table
DESCRIBE TABLE t
-- @ddl.desc_stream
DESC STREAM s1
-- @ddl.use_database
USE DATABASE db
-- @ddl.use_schema
USE SCHEMA db.s
-- @ddl.use_role
USE ROLE analyst
-- @ddl.use_secondary_roles
USE SECONDARY ROLES NONE
-- @ddl.comment_on
COMMENT ON TABLE t IS 'orders'
-- @ddl.alter_session_set
ALTER SESSION SET TIMEZONE = 'Asia/Jakarta' QUERY_TAG = 'x'
-- @ddl.alter_session_unset
ALTER SESSION UNSET TIMEZONE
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
-- @dml.insert_multi_all
INSERT ALL INTO t1 VALUES (a) INTO t2 VALUES (b) SELECT a, b FROM s
-- @dml.insert_multi_first
INSERT FIRST WHEN a > 10 THEN INTO t1 WHEN a > 5 THEN INTO t2 ELSE INTO t3 SELECT a FROM s
-- @dml.update_from
UPDATE t SET a = s.a FROM s WHERE t.id = s.id
-- @dml.delete_using
DELETE FROM t USING s WHERE t.id = s.id
-- @dml.merge
MERGE INTO t USING s ON t.id = s.id WHEN MATCHED AND s.del THEN DELETE WHEN MATCHED THEN UPDATE SET a = s.a WHEN NOT MATCHED THEN INSERT (id, a) VALUES (s.id, s.a)
-- @dml.merge_all_by_name
MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE ALL BY NAME WHEN NOT MATCHED THEN INSERT ALL BY NAME
-- @tx.begin_name
BEGIN TRANSACTION NAME t1
-- @tx.start
START TRANSACTION
-- @tx.commit
COMMIT
-- @tx.rollback
ROLLBACK
-- @de.create_stream
CREATE OR REPLACE STREAM s1 ON TABLE t APPEND_ONLY = TRUE SHOW_INITIAL_ROWS = FALSE COMMENT = 'c'
-- @de.create_stream_at
CREATE STREAM s1 ON TABLE t AT (OFFSET => -3600)
-- @de.create_task
CREATE OR REPLACE TASK tk WAREHOUSE = wh SCHEDULE = '5 MINUTES' WHEN SYSTEM$STREAM_HAS_DATA('s1') AS INSERT INTO t2 SELECT * FROM s1
-- @de.create_task_after
CREATE TASK child AFTER parent1, parent2 AS INSERT INTO t2 SELECT 1
-- @de.create_task_cron
CREATE TASK tk SCHEDULE = 'USING CRON 0 3 * * * Asia/Jakarta' AS CALL p()
-- @de.alter_task_resume
ALTER TASK tk RESUME
-- @de.execute_task
EXECUTE TASK tk
-- @de.create_dynamic_table
CREATE OR REPLACE DYNAMIC TABLE dt TARGET_LAG = '5 minutes' WAREHOUSE = wh REFRESH_MODE = INCREMENTAL AS SELECT a, SUM(b) AS s FROM t GROUP BY a
-- @de.alter_dynamic_table_refresh
ALTER DYNAMIC TABLE dt REFRESH
-- @de.create_stage
CREATE STAGE st URL = 's3://bucket/path/' STORAGE_INTEGRATION = si FILE_FORMAT = (TYPE = PARQUET)
-- @de.create_file_format
CREATE FILE FORMAT ff TYPE = CSV FIELD_DELIMITER = ',' SKIP_HEADER = 1
-- @de.copy_into_table
COPY INTO t FROM @st/path/ FILE_FORMAT = (TYPE = CSV SKIP_HEADER = 1) PATTERN = '.*[.]csv' ON_ERROR = CONTINUE
-- @de.copy_into_table_transform
COPY INTO t (a, b) FROM (SELECT $1, $2 FROM @st) FILE_FORMAT = (FORMAT_NAME = 'ff')
-- @de.copy_into_location
COPY INTO @st/out/ FROM (SELECT * FROM t) FILE_FORMAT = (TYPE = PARQUET) HEADER = TRUE
-- @de.list_stage
LIST @st/path/
-- @de.remove_stage
REMOVE @st/path/old.csv
-- @de.put
PUT file:///tmp/a.csv @st
-- @de.create_external_table
CREATE EXTERNAL TABLE et (a VARCHAR AS (value:c1::VARCHAR)) LOCATION = @st/x/ FILE_FORMAT = (TYPE = PARQUET) AUTO_REFRESH = FALSE
-- @de.create_iceberg_table
CREATE ICEBERG TABLE it (a INT, b STRING) CATALOG = 'SNOWFLAKE' EXTERNAL_VOLUME = 'vol' BASE_LOCATION = 'it/'
-- @de.create_pipe
CREATE PIPE p AUTO_INGEST = TRUE AS COPY INTO t FROM @st
-- @gov.create_role
CREATE ROLE IF NOT EXISTS analyst COMMENT = 'x'
-- @gov.grant_select
GRANT SELECT ON TABLE db.s.t TO ROLE analyst
-- @gov.grant_future
GRANT SELECT ON FUTURE TABLES IN SCHEMA db.s TO ROLE analyst
-- @gov.grant_all_in_schema
GRANT SELECT ON ALL TABLES IN SCHEMA db.s TO ROLE analyst
-- @gov.grant_role_to_role
GRANT ROLE analyst TO ROLE sysadmin
-- @gov.grant_role_to_user
GRANT ROLE analyst TO USER alice
-- @gov.grant_ownership
GRANT OWNERSHIP ON TABLE t TO ROLE r COPY CURRENT GRANTS
-- @gov.revoke
REVOKE SELECT ON TABLE t FROM ROLE analyst
-- @gov.create_rap
CREATE OR REPLACE ROW ACCESS POLICY rap AS (region VARCHAR) RETURNS BOOLEAN -> CURRENT_ROLE() = 'ADMIN' OR region = 'ID'
-- @gov.create_masking
CREATE OR REPLACE MASKING POLICY email_mask AS (val STRING) RETURNS STRING -> CASE WHEN CURRENT_ROLE() IN ('ANALYST') THEN val ELSE '*****' END
-- @gov.create_tag
CREATE TAG IF NOT EXISTS pii ALLOWED_VALUES 'email', 'phone' COMMENT = 'x'
-- @gov.alter_tag_set_masking
ALTER TAG pii SET MASKING POLICY email_mask
-- @gov.create_secure_view
CREATE OR REPLACE SECURE VIEW v COMMENT = 'x' AS SELECT * FROM t
-- @gov.create_semantic_view
CREATE SEMANTIC VIEW sv TABLES (orders AS db.s.orders PRIMARY KEY (id)) METRICS (orders.total AS SUM(amount))
-- @misc.explain
EXPLAIN USING TEXT SELECT * FROM t
-- @misc.set_var
SET x = 10
-- @misc.dollar_quoted
CREATE OR REPLACE FUNCTION f(a INT) RETURNS INT LANGUAGE SQL AS $$ a + 1 $$
-- @misc.call
CALL p(1, 'a')
-- @misc.show_parameters
SHOW PARAMETERS IN SESSION
