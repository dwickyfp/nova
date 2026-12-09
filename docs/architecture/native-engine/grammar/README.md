# LakeSpace SQL grammar

This folder holds the normative grammar for the LakeSpace SQL dialect decided in
[ADR-002](../ADR-002-lakespace-sql-dialect.md). It is a **target**: no parser in the
product path implements it yet, and today's StarRocks dialect stays the only
product dialect until the cutover in [ADR-001](../ADR-001-engine-strategy.md)
is approved.

| File | Statement family |
|---|---|
| [ddl.md](ddl.md) | Common object forms, database, schema, table, view, connection, model, semantic view, `SHOW`, `DESCRIBE`, `USE`, session, `EXPLAIN` |
| [query.md](query.md) | `SELECT`, expressions, variant paths, `LATERAL FLATTEN`, `ASOF JOIN`, `PIVOT`, time travel, `CHANGES`, `FORECAST` and `PREDICT` |
| [dml.md](dml.md) | `INSERT [OVERWRITE]`, `UPDATE`, `DELETE`, `MERGE`, transactions |
| [pipelines.md](pipelines.md) | Stage, `COPY INTO`, pipe, stream, task, dynamic table |
| [governance.md](governance.md) | Roles, users, grants, row access and masking policies, tags |
| [ai_functions.md](ai_functions.md) | The registered AI functions (`AI_COMPLETE` and the others): what they do, the gateway's calls to the app and the limits per statement |
| [maintenance.md](maintenance.md) | `ALTER TABLE ... OPTIMIZE`, `EXPIRE SNAPSHOTS`, table health |
| [conformance.md](conformance.md) | Conformance test IDs per family |

The grammar was written for LakeSpace from the owner decisions and LakeSpace's own
contracts. It does not reproduce or translate any vendor's documentation.

## Notation

The grammar uses an EBNF variant:

| Form | Meaning |
|---|---|
| `rule ::= ...` | Production |
| `KEYWORD` | Terminal keyword, matched case-insensitively |
| `'('`, `'=>'` | Literal punctuation or operator |
| `a b` | Sequence |
| `a \| b` | Alternative |
| `[ a ]` | Optional |
| `a*` / `a+` | Zero or more / one or more |
| `( ... )` | Grouping |
| `list(a)` | Shorthand for `a ( ',' a )*` |
| `-- text` | Comment; not part of the rule |

Each top-level production carries a phase tag:

| Tag | Meaning |
|---|---|
| `[v1]` | First release of the dialect (gates M0 to M3) |
| `[v1.x]` | Follow-up release (gate M5) |
| `[P2]`, `[P3]` | Phase 2 or phase 3 |

A production tagged later than the running release is **reserved**: the
parser recognizes it and the admission validator rejects it with
`LAKESPACE_FEATURE_UNSUPPORTED` and a hint. It is never ignored and never
partially executed.

## Lexical structure `[v1]`

```ebnf
identifier        ::= unquoted_identifier | quoted_identifier
unquoted_identifier ::= letter_or_underscore ( letter_or_underscore | digit | '$' )*
                      -- folded to lowercase (ADR-002 Q1)
quoted_identifier ::= '"' ( any_char_except_double_quote | '""' )+ '"'
                      -- kept exactly as written, case-sensitive
letter_or_underscore ::= 'a'..'z' | 'A'..'Z' | '_'

string_literal    ::= "'" ( any_char_except_single_quote | "''" )* "'"
                      -- no backslash escapes
dollar_string     ::= '$$' any_text_without_double_dollar '$$'
                      -- only for task and model bodies written in another language
integer_literal   ::= digit+
decimal_literal   ::= digit+ '.' digit* | '.' digit+
float_literal     ::= ( integer_literal | decimal_literal ) ( 'e' | 'E' ) [ '+' | '-' ] digit+
boolean_literal   ::= TRUE | FALSE
null_literal      ::= NULL
typed_literal     ::= ( DATE | TIME | TIMESTAMP | TIMESTAMPTZ | UUID ) string_literal
                    | DECIMAL '(' integer_literal ',' integer_literal ')' string_literal

parameter         ::= '?' | '$' digit+          -- chosen by the client protocol
named_parameter   ::= ':' identifier            -- scripting and IDENTIFIER() only

line_comment      ::= '--' any_text_to_end_of_line
block_comment     ::= '/*' any_text '*/'        -- not nested

statement_list    ::= statement ( ';' statement )* [ ';' ]
```

Rules:

- Unquoted identifiers are stored and compared in lowercase. `Orders`,
  `ORDERS`, `orders` and `"orders"` name the same object. `"Orders"` names a
  distinct object. These rules also apply to CTE declarations and references.
- Identifiers are Unicode NFC-normalized before comparison. Two names that
  differ only after normalization are rejected as duplicates.
- A `$` may not start an identifier. Names that start with `lakespace$` are reserved
  for system metadata columns (stream and row lineage columns).
- Values are always bound through parameters. The engine never interpolates
  parameter values into SQL text.

## Names `[v1]`

```ebnf
object_name   ::= identifier
                | identifier '.' identifier
                | identifier '.' identifier '.' identifier
                -- name | schema.name | database.schema.name
schema_name   ::= identifier | identifier '.' identifier
database_name ::= identifier
column_name   ::= identifier
role_name     ::= identifier
user_name     ::= identifier
dynamic_name  ::= IDENTIFIER '(' named_parameter ')'
                -- binds a name from a parameter; never from a string literal
stage_ref     ::= '@' object_name [ '/' stage_path ]
stage_path    ::= path_segment ( '/' path_segment )* [ '/' ]
```

- Hierarchy: `database > schema > object`. Roles, users, connections and
  compute pools are account-level objects.
- Every new database gets a schema named `public` (ADR-002 Q7).
- A partial name is completed with the session's current database and schema
  (`USE`). There is no search path, and a name that does not resolve is an
  error, not a fallback.
- Names inside the stored definition of a view, dynamic table, task, policy,
  semantic view, stream or pipe are bound to object IDs at `CREATE` time, so a
  later rename of the source does not change the definition's meaning and the
  caller's session does not affect resolution.
- Object names are always identifiers, never strings (`AFTER t1`, not
  `AFTER 't1'`).

## Common value forms `[v1]`

```ebnf
duration      ::= integer_literal duration_unit
duration_unit ::= SECOND | SECONDS | MINUTE | MINUTES | HOUR | HOURS | DAY | DAYS
                -- singular and plural are one spelling: the number decides
signed_duration ::= [ '-' ] duration

property      ::= property_key '=' property_value
property_key  ::= identifier                    -- checked against the kind's property table
property_value ::= literal
                 | identifier                   -- object name or enum keyword
                 | duration
                 | '(' list(property_value) ')' -- list
                 | '(' property+ ')'            -- nested properties
literal       ::= string_literal | integer_literal | decimal_literal | float_literal
                | boolean_literal | null_literal | typed_literal
```

- Structural clauses (`ON`, `AFTER`, `WHEN`, `AS`, `FROM`, `AT`, `CLONE`,
  `PARTITION BY`, `CLUSTER BY`) never take `=`. Properties always take `=`.
- `SECONDS` after `1` and `SECOND` after `5` are both accepted, because the
  pair is one keyword with a number agreement rule, not a synonym.
- An unknown property key is `LAKESPACE_INVALID_PROPERTY`. A property given twice is
  `LAKESPACE_PROPERTY_CONFLICT`.

## Reserved words

Reserved words are the SQL core keywords that would make a statement ambiguous:
`ALL AND ANY AS ASC AT BEFORE BETWEEN BY CASE CAST CHANGES CREATE CROSS
CURRENT_DATE CURRENT_ROLE CURRENT_TIMESTAMP CURRENT_USER DEFAULT DELETE DESC
DISTINCT DROP ELSE END EXCEPT EXISTS FALSE FOR FROM FULL GRANT GROUP HAVING
ILIKE IN INNER INSERT INTERSECT INTO IS JOIN LATERAL LEFT LIKE LIMIT MERGE
NATURAL NOT NULL OFFSET ON OR ORDER OUTER QUALIFY RECURSIVE RIGHT SAMPLE SELECT
SET TABLE THEN TRUE TRY_CAST UNION UPDATE USING VALUES WHEN WHERE WINDOW WITH`.

Every LakeSpace keyword outside this list (`STREAM`, `TASK`, `TARGET_LAG`,
`SNAPSHOT`, `OPTIMIZE`, ...) is non-reserved and can be used as a column or
object name without quotes.
