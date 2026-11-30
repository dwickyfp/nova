# NOVA SQL LANGUAGE AND TYPE SYSTEM SPECIFICATION

**ID:** NOVA-SQL-002 | **Version:** 2.0-draft | **Date:** 2026-11-27  
**Status:** Normative target, not implemented functionality. Master RFC-001 V2 Section 25 governs precedence. Owner: SQL/compiler team. Dependencies: M0, catalog, security, plan codecs. Gates: LANG-001..006.

## 1. Goals and boundaries

Nova owns the public language, not DataFusion or Ballista. A statement is supported only if grammar, binding, types, authorization, execution and storage capabilities are all implemented and tested. Standard SQL is parsed using the pinned sqlparser-rs/DataFusion integration; Nova custom statements have typed AST nodes and deterministic lowering. Avoid string rewrites, undocumented implicit casts, silent fallback, engine-specific types escaping the public interface, and fork-first development. SQL v1 remains compatible where documented; incompatible changes require a language version/ADR and migration tool.

## 2. Compilation and extension lifecycle

```mermaid
flowchart TD
 A[UTF-8 SQL plus typed parameters] --> B[Lexer and parser with spans]
 B --> C[Nova AST]
 C --> D[Bind names and type expressions]
 D --> E[Authorize and inject policy]
 E --> F[Capability and semantic checks]
 F --> G{Command or relation}
 G -->|DDL/admin| H[Durable platform command]
 G -->|Query/DML| I[DataFusion logical plan]
 I --> J[Optimizer and physical planner]
 J --> K[Local or Ballista stage plan]
 K --> L[Codec capability handshake]
 L --> M[Execute and return typed result]
```

- Input: original SQL, language version, parameter type/value vector, session namespace, timezone, effective identity/policy revision, request ID. Bind identifiers by catalog UUID/object UUID/field ID; names are for display. Track source spans through AST lowering to report errors. Do not expose secrets in error excerpts.
- Lexing: quoted identifiers use double quotes, strings single quotes with doubled escapes, line/block comments, parameter placeholders `?` or `$n` by protocol. Never interpolate values into text. Define Unicode normalization policy and reject ambiguous normalized duplicate names. Unquoted identifiers fold to lowercase; quoted names preserve exact spelling; resolve qualified names from explicit catalog/schema or session search path, not arbitrary fallback.
- Binder resolves CTE/alias scope, correlated subqueries, aggregate/window scope, function signatures, table schema and dependent object versions. Ambiguous references fail; no implicit shadowing across search path after a match. Policy enforcement follows binding and remains attached through optimization.
- Registry entry: `feature_id`, `dialect_version`, AST matcher, binder, required table formats, supported execution modes, `function/codec_version`, privilege requirements, planner, error code, docs, test IDs. Check registry before admission and again at worker handshake. Disabled feature returns `FEATURE_NOT_SUPPORTED` and optional supported alternative. No silently local execution or approximation of unsupported operations.
- Extension ladder: command dispatch -> standard relational lowering -> typed UDF/ExprPlanner/RelationPlanner -> custom logical/physical node -> versioned Ballista codec -> upstream patch as last resort. Registration must agree on scheduler and executors, including schema, partitioning/order, serialization and memory/cancellation behavior.

### Illustrative registry/AST contracts (not compiled Rust)

```rust
struct BoundStatement { ast: NovaAst, object_versions: Vec<ObjectVersion>,
                        parameters: Vec<TypedParameter>, policy_revision: u64 }
enum NovaPlan { Command(DurableCommand), Query(LogicalPlan), Write(WritePlan) }
struct FeatureCapability { feature_id: String, semantic_version: String,
                           codecs: Vec<CodecVersion>, storage_modes: Vec<StorageMode> }
```

## 3. Initial public type contract

The table is a proposed normative baseline to validate against pinned Arrow, DataFusion and Iceberg implementations. Unsupported mappings fail at bind time; do not serialize to strings merely to force roundtrip. Read-only external types may be broader than managed Iceberg v2.

| Nova type | Arrow / logical runtime | Iceberg v2 managed representation | Rules |
|---|---|---|---|
| BOOLEAN | Boolean | boolean | Three-valued logic; NULL distinct from false |
| SMALLINT, INT, BIGINT | Int16/32/64 | int or long | Narrow types use checked conversion; no wraparound |
| UNSIGNED integer | UInt* | no direct unsigned logical type | External only or explicit checked widening; UInt64 requires decimal if supported |
| DECIMAL(p,s) | Decimal128 within supported precision | decimal, max precision 38 | Validate p/s, checked casts, explicit rounding rules |
| REAL, DOUBLE | Float32/64 | float/double | Define NaN/Inf comparisons, grouping and hashing; reject unsupported key types |
| VARCHAR/STRING | Utf8 | string | UTF-8; binary Unicode comparison baseline; lengths not enforced unless declared and tested |
| BINARY | Binary | binary | Byte equality, not character collation |
| DATE | Date32 | date | Calendar dates, checked range |
| TIME | Time64 microseconds | time | No implicit timezone; reject out-of-range values |
| TIMESTAMP | Timestamp(us) no timezone | timestamp | Civil timestamp without offset; no implicit UTC conversion |
| TIMESTAMPTZ | Timestamp(us, UTC) | timestamptz | Instant normalized to UTC; display in session zone |
| UUID | FixedSizeBinary(16) with logical tag | uuid | Preserve semantics across codec; explicit parse/format |
| ARRAY | List | list | Typed element and element-nullability; field IDs |
| STRUCT | Struct | struct | Stable nested field IDs; evolve by ID not name |
| MAP | Map | map | Non-null keys; reject duplicate keys on write |
| JSON | Utf8 plus validated logical JSON type | string in v2 | Distinguish SQL NULL vs JSON null; parse explicitly; no untested VARIANT semantics |
| INTERVAL | Arrow interval | not directly persistent v2 | Expression-only until a documented mapping exists |

### Numeric, time and null semantics

- Integer arithmetic checked; choose result width at bind time. Overflow returns `NUMERIC_OUT_OF_RANGE`, not wrap or truncation. No implicit string-to-number coercion. Explicit `TRY_CAST` returns NULL only for conversion failure, never for unauthorized access or I/O failures.
- Decimal casts round half away from zero at the declared target scale (proposal to freeze by LANG-002); validate overflow after rounding. Arithmetic derives precision/scale from operator rule table; never silently downgrade money to float. For division choose result scale explicitly in language conformance table; divide by zero is an error. Aggregate SUM widens with checked overflow, AVG has explicit result type; worker partial/final states share exact same type.
- Timestamps use microsecond baseline; precision loss requires explicit cast and documented rounding/truncation. Timezone conversions require named IANA zone or offset; ambiguous/nonexistent local times fail unless explicit resolution is supplied. Freeze statement clock for `CURRENT_TIMESTAMP` and propagate same value to all workers. `CURRENT_DATE` uses session zone. No retry with a different clock for a logical write.
- SQL NULL participates in three-valued logic, `IS NULL`, `IS DISTINCT FROM`; `CHECK` passes true/unknown and fails false unless explicit NOT NULL. Grouping NULLs follows SQL grouping semantics. ORDER BY has explicit NULLS FIRST/LAST; default Nova baseline ASC NULLS LAST, DESC NULLS FIRST. Document NaN semantics after conformance; prohibit floating equality identifiers until validated.
- `SELECT *` expands against bound schema. Result metadata preserves column order, names, type/nullability. `ORDER BY` tie order unspecified unless extra key provided; LIMIT without ORDER BY not deterministic. Do not promise deterministic floating aggregation order across partitions; benchmark declared tolerance.

## 4. Function registry, dialect compatibility, and object SQL

Initial namespace: ANSI-compatible core plus registered Nova extensions. Each overload has signature, return type, null propagation, volatility (`IMMUTABLE`, statement `STABLE`, `VOLATILE`), privilege, pushdown permission, serialization version. Volatile functions disable deterministic result reuse and unsafe write retry. UDFs registered only through vetted artifact manifest; user-defined code isolated. Function resolution rejects ambiguous overloads. Implement date/time, strings, numeric, arrays/struct/maps/JSON, aggregate/window functions incrementally. Track StarRocks incompatibilities via machine-readable `compatibility.json`: source pattern, target rewrite, semantic difference, supported state, tests, migration warning. Do not advertise full ANSI/PostgreSQL compatibility.

### Proposed feature families

| Family | M0-M3 baseline | Later gated scope |
|---|---|---|
| Query | SELECT/CTE/join/window/aggregate/sort/limit, supported casts | PIVOT/UNPIVOT, pattern recognition, vector/geospatial extensions |
| Table | CREATE/ALTER/DROP, INSERT, supported DML, time travel | Clone, procedures, multi-table transaction |
| Platform | SHOW/DESCRIBE/EXPLAIN, GRANT/REVOKE where implemented | Stream, task, dynamic/materialized, pipe, quality, maintenance SQL |
| Admin | health, query lifecycle, structured capability listing | compute pool, policy, recovery syntax |

Generated reference docs derive from registry and grammar fixtures; unsupported syntax must not appear as implemented in Studio autocomplete or agent capability list. `EXPLAIN` returns logical/physical/distributed plans with redacted policy/secret values. `EXPLAIN ANALYZE` executes only when authorized; DML analyze is explicitly gated to avoid unintended writes.

## 5. Errors and protocol mapping

Return structured `code`, `sqlstate` (where meaningful), safe message, `span`, `query_id`, `retryable`, `feature_id`, `hint`, `outcome` (known/unknown commit). Representative mappings: syntax 42601, undefined table 42P01, column 42703, numeric range 22003, divide by zero 22012, constraint 23502/23505/23514, permission 42501, feature 0A000, serialization conflict 40001, cancellation 57014. Unknown commit uses Nova-specific `COMMIT_OUTCOME_UNKNOWN`, never a retryable generic error. JDBC adapter maps consistently; no fake SQLSTATE on Flight SQL if unsupported.

## 6. QA and acceptance

| ID | Test | Required result |
|---|---|---|
| LANG-001 | Grammar fuzzing, quoted/Unicode names, comments, bound values | Deterministic AST/spans; no injection or panic |
| LANG-002 | Decimal rounding/overflow, negative/NULL, division and partial aggregation | Same approved values/errors local, distributed, persisted and driver |
| LANG-003 | Timestamp DST boundaries, precision and session zone | Same instants and defined failures across all paths |
| LANG-004 | Nested field ID evolution, JSON null, MAP duplicate keys, UUID | Lossless supported roundtrip or explicit rejection |
| LANG-005 | Feature/codec mismatch, UDF volatility and unsupported operator | Rejected before unsafe execution; no hidden fallback/cache |
| LANG-006 | StarRocks migration query corpus, error and metadata conformance | Published compatibility report, no silent semantic changes |

Gate M0 language core before exposing SELECT. M1/M2 add storage roundtrips before accepting managed writes. Every feature adds parser, binder, local/distributed, storage/driver (if applicable) and authorization fixtures. Baseline references: https://datafusion.apache.org/library-user-guide/extending-sql.html ; https://iceberg.apache.org/spec/ ; https://arrow.apache.org/docs/format/Columnar.html . Exact upstream APIs and rounding behavior must be compiled and tested; proposed Nova rules override accidental upstream behavior.
