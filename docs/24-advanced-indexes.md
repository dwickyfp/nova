# Module 24: Advanced Indexes

> Status of secondary indexes (inverted, bitmap, N-Gram bloom filter) on
> LakeSpace, and what to use instead.

---

## Status: removed

The indexes this page used to describe were StarRocks features: the
CLucene/built-in inverted index (`USING GIN`) with the `MATCH`, `MATCH_ANY`
and `MATCH_ALL` predicates, bitmap indexes, and N-Gram bloom filters
(`USING NGRAM_BF`), together with the FE setting `enable_experimental_gin`
and the `replicated_storage` table property. They were removed with
StarRocks at the W5 cutover and have no LakeSpace form.

LakeSpace tables are managed Iceberg v3 tables, and the LakeSpace SQL
grammar has no index DDL: `CREATE INDEX`, `ALTER TABLE … ADD INDEX` /
`DROP INDEX`, `DROP INDEX … ON` and `SHOW INDEX` are not LakeSpace
statements, and there is no full-text search predicate.

## What LakeSpace uses instead

| Need | On LakeSpace |
|------|--------------|
| Prune data on a column | Partition the table with an Iceberg partition transform; queries skip files by partition and by the column statistics Iceberg keeps per file. |
| Keep related rows together | `CLUSTER BY (columns)` sets the table's sort order, used by writers and by `ALTER TABLE … OPTIMIZE` ([DDL grammar](architecture/native-engine/grammar/ddl.md), section 3). |
| Re-sort or compact existing files | `ALTER TABLE … OPTIMIZE [STRATEGY = SORT]` ([Compaction Manager](26-compaction-manager.md)). |
| Keyword or substring search | `LIKE` / `ILIKE` and string functions in the `WHERE` clause. There is no relevance ranking. |

## Index API

`/api/v1/indexes` (`backend/app/modules/indexes/router.py`) is still
mounted, but it builds StarRocks DDL, so on LakeSpace:

| Method | Path | On LakeSpace |
|--------|------|--------------|
| `POST` | `/api/v1/indexes/create` | `501` *This operation is not available on LakeSpace; run the SQL in a worksheet* |
| `POST` | `/api/v1/indexes/drop` | `501`, as above |
| `GET`  | `/api/v1/indexes/{database}/{table}` | `501`, as above |
| `POST` | `/api/v1/indexes/validate-predicate` | Checks a `MATCH*` predicate shape only; the gateway does not run such a predicate |
| `GET`  | `/api/v1/indexes/capabilities` | Still reports the StarRocks preconditions and values; they do not apply to LakeSpace |

No index management page exists in the Console.
