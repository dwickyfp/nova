# Module 07: Function Manager

> Browse, search, and manage built-in functions, UDFs, SQL UDFs, and AI functions.

---

## Built-in Functions

> **Note.** The category lists below come from the earlier StarRocks-based
> specification and are not a list of what the LakeSpace engine serves (for
> example `FILES()`, bitmap and `inspect_task_runs()` were StarRocks functions).
> `SHOW FUNCTIONS` lists the built-in functions of the current engine.

### Function Categories

| Category | Examples |
|----------|---------|
| **Aggregate** | `sum`, `avg`, `count`, `min`, `max`, `min_n`, `max_n`, `group_concat`, `STRING_AGG`, `percentile_approx`, `approx_count_distinct`, `bitmap_union`, `hll_union` |
| **Array** | `array_map`, `array_filter`, `array_sort` (with lambda), `array_top_n`, `arrays_zip`, `array_agg`, `array_flatten`, `array_contains`, `array_position`, `array_slice`, `array_length`, `array_concat` |
| **JSON** | `json_query`, `json_value`, `json_exists`, `json_each`, `json_keys`, `json_object`, `json_array`, `json_pretty`, `json_set`, `is_json_scalar`, `get_json_scalar`, `parse_json`, `to_json` |
| **String** | `concat`, `substr`, `length`, `upper`, `lower`, `trim`, `ltrim`, `rtrim`, `replace`, `split_part`, `regexp_replace`, `regexp_extract`, `regexp_position`, `initcap`, `md5`, `sha2`, `to_base64`, `from_base64` |
| **Date/Time** | `current_date`, `current_timestamp`, `date_trunc`, `date_add`, `date_sub`, `datediff`, `date_format`, `year`, `month`, `day`, `hour`, `minute`, `second`, `unix_timestamp`, `from_unixtime`, `str_to_date`, `sec_to_time` |
| **Math** | `abs`, `ceil`, `floor`, `round`, `sqrt`, `pow`, `log`, `exp`, `rand`, `sign`, `truncate`, `pi` |
| **Conditional** | `if`, `ifnull`, `nullif`, `coalesce`, `case when`, `nullif` |
| **Type Conversion** | `cast`, `convert`, `STRUCT_CAST_BY_NAME` |
| **Map** | `map_keys`, `map_values`, `map_from_arrays`, `sum_map`, `map_filter`, `map_apply` |
| **Struct** | `row`, `named_struct`, `struct_element` |
| **Binary** | `to_binary`, `from_binary`, `hex`, `unhex` |
| **Bitmap** | `bitmap_count`, `bitmap_and`, `bitmap_or`, `bitmap_xor`, `bitmap_to_array`, `to_bitmap` |
| **Hash** | `murmur_hash3_32`, `xx_hash3_64`, `city_hash64` |
| **Cryptographic** | `aes_encrypt`, `aes_decrypt`, `md5`, `sha1`, `sha2` |
| **Pattern Matching** | `like`, `rlike`, `regexp`, `regexp_extract_all` |
| **Spatial** | `st_point`, `st_distance`, `st_contains`, `st_as_text`, `st_from_wkt` |
| **Percentile** | `percentile_approx`, `percentile_cont`, `percentile_disc` |
| **Utility** | `uuid`, `uuid_v7`, `inet_aton`, `inet_ntoa`, `get_json_object`, `sleep`, `raise_error`, `query_id` |
| **Window** | `row_number`, `rank`, `dense_rank`, `ntile`, `lead`, `lag`, `first_value`, `last_value`, `nth_value`, `sum/avg/count/min/max OVER (...)` |
| **Table Functions** | `FILES()`, `unnest()`, `generate_series()` |
| **AI Functions** | `AI_COMPLETE`, `AI_CLASSIFY`, `AI_FILTER` and the rest — see [AI Functions](#ai-functions) |
| **Meta Functions** | `inspect_task_runs()`, `query_id()`, `last_query_id()` |

### Window Functions

| Function | Description |
|----------|-------------|
| `ROW_NUMBER()` | Sequential row number |
| `RANK()` | Rank with gaps |
| `DENSE_RANK()` | Rank without gaps |
| `NTILE(n)` | Divide into n buckets |
| `LEAD(col, n)` | Next row value |
| `LAG(col, n)` | Previous row value |
| `FIRST_VALUE(col)` | First value in frame |
| `LAST_VALUE(col)` | Last value in frame |
| `NTH_VALUE(col, n)` | Nth value in frame |
| `SUM/AVG/COUNT/MIN/MAX OVER` | Aggregate over window |
| `COUNT(DISTINCT) OVER` (v4.1) | Distinct aggregate over window |
| `ARRAY types in window` (v4.1) | lead/lag/first_value/last_value with ARRAY |

### Lambda Expressions

```sql
-- array_sort with lambda comparator (v4.1)
SELECT array_sort(arr, (x, y) -> x - y);

-- array_map
SELECT array_map(x -> x * 2, arr);

-- array_filter
SELECT array_filter(x -> x > 10, arr);
```

---

## User-Defined Functions

### SQL Function

A LakeSpace SQL function names one scalar expression of its arguments. It is a
schema object with an owner and a revision
([SQL function grammar](architecture/native-engine/grammar/ddl.md)):

```sql
CREATE FUNCTION sales.public.net_price(price DECIMAL(12,2), tax DECIMAL(4,2))
  RETURNS DECIMAL(12,2)
  COMMENT = 'price with tax'
  AS 'price * (1 + tax)';

SELECT order_id, net_price(price, tax) AS net FROM sales.public.orders;

SHOW USER FUNCTIONS IN SCHEMA sales.public;
DROP FUNCTION sales.public.net_price;
```

**Characteristics:**
- The body is one expression: arguments, literals, built-in functions and
  other SQL functions (at most 8 deep, never recursive). No table reads,
  subqueries, aggregates, window functions or AI functions.
- Creating needs `CREATE FUNCTION` on the schema; calling needs `USAGE` on the
  function. The body is planned again under the caller's active role at every
  call, so a function never carries its creator's rights.
- An unqualified built-in name always calls the built-in.

### Java and Python UDFs

Java UDFs (JAR files with a `symbol`), Python UDFs and loading UDFs from S3
were StarRocks features and were removed with StarRocks in the W5 cutover.
LakeSpace serves `LANGUAGE SQL` only; Python, Java and JavaScript functions,
`RETURNS TABLE` and overloading are deferred and answer
`LAKESPACE_FEATURE_UNSUPPORTED`.

---

## AI Functions

The LakeSpace dialect registers `AI_COMPLETE`, `AI_SENTIMENT`, `AI_CLASSIFY`,
`AI_SUMMARIZE`, `AI_EXTRACT`, `AI_TRANSLATE` and `AI_FILTER`
([AI function grammar](architecture/native-engine/grammar/ai_functions.md)):

```sql
SELECT id, AI_CLASSIFY(body, 'billing,delivery,other') AS topic
FROM support.public.tickets
WHERE AI_FILTER(body, 'the customer is unhappy');
```

**Features:**
- The gateway evaluates them in batches and asks the app's AI service with the
  caller's user, active role and query ID. The model, prompt and provider key
  are chosen by an administrator in LakeStudio (AI providers, Functions); no
  endpoint or key appears in SQL.
- Each statement has its own limits on concurrent requests, rows and tokens;
  past one it fails with `LAKESPACE_RESOURCE_EXHAUSTED`.
- They are never served from the result cache, and a SQL function body may
  not call one.

The earlier `ai_query(prompt, config)` with an endpoint URL in the config was a
StarRocks function and no longer exists.

