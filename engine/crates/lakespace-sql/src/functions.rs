//! The canonical function registry (ADR-002 §4).
//!
//! One name per function. A rejected spelling maps to the canonical call for
//! its hint. Signatures, result types and overload resolution belong to the
//! planner and are added with the DataFusion hooks; this registry owns names,
//! kinds, volatility and the policy allowlist.

/// How a function is evaluated.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Scalar,
    Aggregate,
    Window,
    /// Used in `FROM` (`FLATTEN`).
    Table,
}

/// Whether repeated calls with the same arguments return the same value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Volatility {
    Immutable,
    /// One value per statement (`CURRENT_TIMESTAMP`, context functions).
    Stable,
    Volatile,
}

/// A canonical function.
#[derive(Debug, Clone, Copy)]
pub struct Function {
    /// `UPPER_SNAKE` name.
    pub name: &'static str,
    pub kind: Kind,
    pub volatility: Volatility,
    /// Allowed in a policy branch (§4 rule 6: deterministic, reads only its
    /// arguments).
    pub policy: bool,
    /// The first argument is a date unit keyword (§4 rule 3).
    pub unit_first: bool,
}

const fn f(
    name: &'static str,
    kind: Kind,
    volatility: Volatility,
    policy: bool,
    unit_first: bool,
) -> Function {
    Function {
        name,
        kind,
        volatility,
        policy,
        unit_first,
    }
}

const fn scalar(name: &'static str) -> Function {
    f(name, Kind::Scalar, Volatility::Immutable, true, false)
}

const fn unit(name: &'static str) -> Function {
    f(name, Kind::Scalar, Volatility::Immutable, true, true)
}

const fn agg(name: &'static str) -> Function {
    f(name, Kind::Aggregate, Volatility::Immutable, false, false)
}

const fn window(name: &'static str) -> Function {
    f(name, Kind::Window, Volatility::Immutable, false, false)
}

const fn stable(name: &'static str) -> Function {
    f(name, Kind::Scalar, Volatility::Stable, false, false)
}

const fn volatile(name: &'static str) -> Function {
    f(name, Kind::Scalar, Volatility::Volatile, false, false)
}

/// The v1 canonical list. Expression forms (`CASE`, `CAST`, `TRY_CAST`,
/// `POSITION`, `SUBSTRING`, `TRIM`, `CEIL`, `FLOOR`) are parsed as expressions
/// and checked by the validator, but are listed here too so the list matches
/// the ADR.
pub const FUNCTIONS: &[Function] = &[
    // Conditional
    scalar("COALESCE"),
    scalar("IFF"),
    scalar("NULLIF"),
    scalar("GREATEST"),
    scalar("LEAST"),
    scalar("EQUAL_NULL"),
    // String
    scalar("LENGTH"),
    scalar("UPPER"),
    scalar("LOWER"),
    scalar("INITCAP"),
    scalar("SUBSTRING"),
    scalar("CONCAT"),
    scalar("TRIM"),
    scalar("LTRIM"),
    scalar("RTRIM"),
    scalar("POSITION"),
    scalar("REPLACE"),
    scalar("REVERSE"),
    scalar("REPEAT"),
    scalar("LPAD"),
    scalar("RPAD"),
    scalar("LEFT"),
    scalar("RIGHT"),
    scalar("SPLIT"),
    scalar("SPLIT_PART"),
    scalar("STARTS_WITH"),
    scalar("ENDS_WITH"),
    scalar("CONTAINS"),
    scalar("REGEXP_LIKE"),
    scalar("REGEXP_REPLACE"),
    scalar("REGEXP_SUBSTR"),
    scalar("REGEXP_COUNT"),
    // Numeric
    scalar("ABS"),
    scalar("SIGN"),
    scalar("ROUND"),
    scalar("TRUNC"),
    scalar("CEIL"),
    scalar("FLOOR"),
    scalar("MOD"),
    scalar("POWER"),
    scalar("SQRT"),
    scalar("EXP"),
    scalar("LN"),
    scalar("LOG"),
    volatile("RANDOM"),
    // Date and time
    stable("CURRENT_DATE"),
    stable("CURRENT_TIMESTAMP"),
    unit("DATE_TRUNC"),
    unit("DATE_ADD"),
    unit("DATE_DIFF"),
    unit("DATE_PART"),
    scalar("LAST_DAY"),
    scalar("DATE_FROM_PARTS"),
    scalar("TIMESTAMP_FROM_PARTS"),
    scalar("CONVERT_TIMEZONE"),
    // Conversion
    scalar("CAST"),
    scalar("TRY_CAST"),
    scalar("TO_VARCHAR"),
    scalar("TO_DATE"),
    scalar("TO_TIMESTAMP"),
    scalar("TO_TIMESTAMPTZ"),
    scalar("TRY_TO_DATE"),
    scalar("TRY_TO_TIMESTAMP"),
    scalar("TRY_TO_TIMESTAMPTZ"),
    // Variant and nested
    scalar("PARSE_JSON"),
    scalar("TRY_PARSE_JSON"),
    scalar("TO_JSON"),
    scalar("GET_PATH"),
    scalar("OBJECT_CONSTRUCT"),
    scalar("OBJECT_KEYS"),
    scalar("OBJECT_INSERT"),
    scalar("OBJECT_DELETE"),
    scalar("STRUCT_CONSTRUCT"),
    scalar("ARRAY_CONSTRUCT"),
    scalar("ARRAY_SIZE"),
    scalar("ARRAY_CONTAINS"),
    scalar("ARRAY_APPEND"),
    scalar("ARRAY_CONCAT"),
    scalar("ARRAY_SLICE"),
    scalar("ARRAY_DISTINCT"),
    scalar("ARRAY_SORT"),
    scalar("ARRAY_TO_STRING"),
    // Vector distance over numeric arrays of one length (AI Search)
    scalar("VECTOR_COSINE_SIMILARITY"),
    scalar("VECTOR_L2_DISTANCE"),
    scalar("VARIANT_TYPE"),
    scalar("IS_ARRAY"),
    scalar("IS_OBJECT"),
    scalar("IS_VARIANT_NULL"),
    f("FLATTEN", Kind::Table, Volatility::Immutable, false, false),
    // Aggregate
    agg("COUNT"),
    agg("SUM"),
    agg("AVG"),
    agg("MIN"),
    agg("MAX"),
    agg("COUNT_IF"),
    agg("ARRAY_AGG"),
    agg("OBJECT_AGG"),
    agg("LISTAGG"),
    agg("STDDEV_SAMP"),
    agg("STDDEV_POP"),
    agg("VAR_SAMP"),
    agg("VAR_POP"),
    agg("MEDIAN"),
    agg("PERCENTILE_CONT"),
    agg("PERCENTILE_DISC"),
    agg("APPROX_COUNT_DISTINCT"),
    agg("APPROX_PERCENTILE"),
    agg("ANY_VALUE"),
    agg("BOOL_AND"),
    agg("BOOL_OR"),
    agg("MIN_BY"),
    agg("MAX_BY"),
    agg("GROUPING"),
    // Window
    window("ROW_NUMBER"),
    window("RANK"),
    window("DENSE_RANK"),
    window("PERCENT_RANK"),
    window("CUME_DIST"),
    window("NTILE"),
    window("LAG"),
    window("LEAD"),
    window("FIRST_VALUE"),
    window("LAST_VALUE"),
    window("NTH_VALUE"),
    // Hash and mask
    scalar("MD5"),
    scalar("SHA2"),
    scalar("MASK_SHAPE"),
    scalar("MASK_HASH"),
    scalar("MASK_YEAR"),
    // Context (CURRENT_ROLE appears in policies only in the role tests)
    stable("CURRENT_ROLE"),
    stable("CURRENT_USER"),
    stable("CURRENT_DATABASE"),
    stable("CURRENT_SCHEMA"),
    stable("CURRENT_QUERY_ID"),
    // Generation
    volatile("UUID_RANDOM"),
];

const PART: &str = "DATE_PART(unit, t)";

/// Rejected spellings and the canonical call named in the hint (§4).
pub const SYNONYMS: &[(&str, &str)] = &[
    ("NVL", "COALESCE"),
    ("IFNULL", "COALESCE"),
    ("ISNULL", "COALESCE"),
    ("ZEROIFNULL", "COALESCE(x, 0)"),
    ("IF", "IFF"),
    ("NVL2", "IFF"),
    ("NULLIFZERO", "NULLIF(x, 0)"),
    ("DECODE", "CASE ... END"),
    ("LEN", "LENGTH"),
    ("CHAR_LENGTH", "LENGTH"),
    ("CHARACTER_LENGTH", "LENGTH"),
    ("UCASE", "UPPER"),
    ("LCASE", "LOWER"),
    ("SUBSTR", "SUBSTRING"),
    ("MID", "SUBSTRING"),
    ("CONCAT_WS", "ARRAY_TO_STRING"),
    ("BTRIM", "TRIM"),
    ("CHARINDEX", "POSITION"),
    ("INSTR", "POSITION"),
    ("STRPOS", "POSITION"),
    ("LOCATE", "POSITION"),
    ("REPLICATE", "REPEAT"),
    ("STRING_SPLIT", "SPLIT"),
    ("STRTOK", "SPLIT_PART"),
    ("STARTSWITH", "STARTS_WITH"),
    ("ENDSWITH", "ENDS_WITH"),
    ("RLIKE", "REGEXP_LIKE"),
    ("REGEXP", "REGEXP_LIKE"),
    ("REGEXP_EXTRACT", "REGEXP_SUBSTR"),
    ("REGEXP_MATCHES", "REGEXP_LIKE"),
    ("TRUNCATE", "TRUNC"),
    ("CEILING", "CEIL"),
    ("POW", "POWER"),
    ("LOG10", "LOG(10, x)"),
    ("LOG2", "LOG(2, x)"),
    ("RAND", "RANDOM"),
    ("DIV0", "IFF(d = 0, 0, n / d)"),
    ("DIV0NULL", "n / NULLIF(d, 0)"),
    ("NOW", "CURRENT_TIMESTAMP"),
    ("GETDATE", "CURRENT_TIMESTAMP"),
    ("SYSDATE", "CURRENT_TIMESTAMP"),
    ("SYSTIMESTAMP", "CURRENT_TIMESTAMP"),
    ("LOCALTIMESTAMP", "CURRENT_TIMESTAMP"),
    ("TODAY", "CURRENT_DATE"),
    ("DATEADD", "DATE_ADD"),
    ("TIMEADD", "DATE_ADD"),
    ("TIMESTAMPADD", "DATE_ADD"),
    ("ADD_MONTHS", "DATE_ADD(MONTH, n, t)"),
    ("DATEDIFF", "DATE_DIFF"),
    ("TIMEDIFF", "DATE_DIFF"),
    ("TIMESTAMPDIFF", "DATE_DIFF"),
    ("MONTHS_BETWEEN", "DATE_DIFF(MONTH, a, b)"),
    ("EXTRACT", PART),
    ("YEAR", PART),
    ("QUARTER", PART),
    ("MONTH", PART),
    ("WEEK", PART),
    ("DAY", PART),
    ("HOUR", PART),
    ("MINUTE", PART),
    ("SECOND", PART),
    ("DAYOFWEEK", PART),
    ("DAYOFMONTH", PART),
    ("DAYOFYEAR", PART),
    ("WEEKOFYEAR", PART),
    ("EOMONTH", "LAST_DAY"),
    ("MAKE_DATE", "DATE_FROM_PARTS"),
    ("DATEFROMPARTS", "DATE_FROM_PARTS"),
    ("FROM_UTC_TIMESTAMP", "CONVERT_TIMEZONE"),
    ("CONVERT", "CAST"),
    ("TO_NUMBER", "CAST(x AS DECIMAL(p,s))"),
    ("TO_DECIMAL", "CAST(x AS DECIMAL(p,s))"),
    ("TO_NUMERIC", "CAST(x AS DECIMAL(p,s))"),
    ("TRY_TO_NUMBER", "TRY_CAST(x AS DECIMAL(p,s))"),
    ("TRY_TO_DECIMAL", "TRY_CAST(x AS DECIMAL(p,s))"),
    ("TO_CHAR", "TO_VARCHAR"),
    ("DATE_FORMAT", "TO_VARCHAR"),
    ("STRFTIME", "TO_VARCHAR"),
    ("STR_TO_DATE", "TO_DATE"),
    ("PARSE_DATE", "TO_DATE"),
    ("TO_TIMESTAMP_NTZ", "TO_TIMESTAMP"),
    ("TO_TIMESTAMP_LTZ", "TO_TIMESTAMPTZ"),
    ("JSON_PARSE", "PARSE_JSON"),
    ("JSON_FORMAT", "TO_JSON"),
    ("GET", "GET_PATH"),
    ("JSON_EXTRACT", "GET_PATH"),
    ("JSON_EXTRACT_PATH_TEXT", "GET_PATH"),
    ("GET_JSON_OBJECT", "GET_PATH"),
    ("JSON_VALUE", "GET_PATH"),
    ("JSON_QUERY", "GET_PATH"),
    ("OBJECT_CONSTRUCT_KEEP_NULL", "OBJECT_CONSTRUCT"),
    ("ROW", "STRUCT_CONSTRUCT"),
    ("NAMED_STRUCT", "STRUCT_CONSTRUCT"),
    ("CARDINALITY", "ARRAY_SIZE"),
    ("ARRAY_LENGTH", "ARRAY_SIZE"),
    ("ARRAY_CAT", "ARRAY_CONCAT"),
    ("ARRAY_JOIN", "ARRAY_TO_STRING"),
    ("TYPEOF", "VARIANT_TYPE"),
    ("IS_NULL_VALUE", "IS_VARIANT_NULL"),
    ("UNNEST", "FLATTEN"),
    ("EXPLODE", "FLATTEN"),
    ("MEAN", "AVG"),
    ("COUNTIF", "COUNT_IF"),
    ("ARRAYAGG", "ARRAY_AGG"),
    ("LIST", "ARRAY_AGG"),
    ("COLLECT_LIST", "ARRAY_AGG"),
    ("STRING_AGG", "LISTAGG"),
    ("GROUP_CONCAT", "LISTAGG"),
    ("STDDEV", "STDDEV_SAMP"),
    ("VARIANCE", "VAR_SAMP"),
    ("PERCENTILE", "PERCENTILE_CONT"),
    ("QUANTILE", "PERCENTILE_CONT"),
    ("APPROX_DISTINCT", "APPROX_COUNT_DISTINCT"),
    ("NDV", "APPROX_COUNT_DISTINCT"),
    ("HLL", "APPROX_COUNT_DISTINCT"),
    ("ARBITRARY", "ANY_VALUE"),
    ("BOOLAND_AGG", "BOOL_AND"),
    ("BOOLOR_AGG", "BOOL_OR"),
    ("EVERY", "BOOL_AND"),
    ("ARG_MIN", "MIN_BY"),
    ("ARG_MAX", "MAX_BY"),
    ("SHA256", "SHA2(x, 256)"),
    ("SHA1", "SHA2(x, 256)"),
    ("IS_ROLE_IN_SESSION", "CURRENT_ROLE"),
    ("CURRENT_SECONDARY_ROLES", "CURRENT_ROLE"),
    ("USER", "CURRENT_USER"),
    ("SESSION_USER", "CURRENT_USER"),
    ("LAST_QUERY_ID", "CURRENT_QUERY_ID"),
    ("UUID", "UUID_RANDOM"),
    ("UUID_STRING", "UUID_RANDOM"),
    ("GEN_RANDOM_UUID", "UUID_RANDOM"),
    ("NEWID", "UUID_RANDOM"),
];

/// Date and time units, written as bare keywords (§4 rule 3).
pub const DATE_UNITS: &[&str] = &[
    "YEAR",
    "QUARTER",
    "MONTH",
    "WEEK",
    "DAY",
    "HOUR",
    "MINUTE",
    "SECOND",
    "MILLISECOND",
    "MICROSECOND",
    "NANOSECOND",
];

/// The canonical function named `name` (case-insensitive).
pub fn lookup(name: &str) -> Option<&'static Function> {
    FUNCTIONS.iter().find(|f| f.name.eq_ignore_ascii_case(name))
}

/// The canonical call for a rejected spelling.
pub fn synonym(name: &str) -> Option<&'static str> {
    SYNONYMS
        .iter()
        .find(|(s, _)| s.eq_ignore_ascii_case(name))
        .map(|(_, c)| *c)
}

/// The canonical unit for a written unit: `Ok` when canonical, `Err(Some)`
/// for a plural, `Err(None)` when it is not a unit.
pub fn date_unit(word: &str) -> Result<&'static str, Option<&'static str>> {
    let upper = word.to_ascii_uppercase();
    if let Some(u) = DATE_UNITS.iter().find(|u| **u == upper) {
        return Ok(u);
    }
    match upper
        .strip_suffix('S')
        .and_then(|s| DATE_UNITS.iter().find(|u| **u == s))
    {
        Some(u) => Err(Some(u)),
        None => Err(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn names_are_unique_and_disjoint() {
        let canonical: HashSet<&str> = FUNCTIONS.iter().map(|f| f.name).collect();
        assert_eq!(canonical.len(), FUNCTIONS.len(), "duplicate canonical name");
        let synonyms: HashSet<&str> = SYNONYMS.iter().map(|(s, _)| *s).collect();
        assert_eq!(synonyms.len(), SYNONYMS.len(), "duplicate synonym");
        for s in &synonyms {
            assert!(!canonical.contains(s), "{s} is both canonical and rejected");
        }
        for (s, c) in SYNONYMS {
            let head = c.split(['(', ' ']).next().unwrap_or_default();
            assert!(
                lookup(head).is_some() || ["CASE", "n"].contains(&head),
                "{s} points to {c}, which is not canonical"
            );
        }
    }

    #[test]
    fn units() {
        assert_eq!(date_unit("month"), Ok("MONTH"));
        assert_eq!(date_unit("MONTHS"), Err(Some("MONTH")));
        assert_eq!(date_unit("mm"), Err(None));
    }
}
