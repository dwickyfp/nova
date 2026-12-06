//! `LakeSpaceDialect`: the tokenizer and upstream-parser settings of LakeSpace SQL
//! (ADR-002 §6.1).
//!
//! It wraps `sqlparser`'s `SnowflakeDialect` without a fork. `dialect()`
//! returns the wrapped dialect's type ID, so the upstream `dialect_of!` checks
//! treat LakeSpace as that dialect (stage references, `$$` strings, the `:` variant
//! path). Every method the wrapped dialect overrides is delegated here
//! explicitly; LakeSpace changes only the settings listed under "LakeSpace differences".
//! Forms the settings cannot turn off are rejected by the admission validator.

use std::any::TypeId;

use sqlparser::ast::{ColumnOption, Ident, ObjectNamePart, Statement};
use sqlparser::dialect::{Dialect, SnowflakeDialect};
use sqlparser::keywords::Keyword;
use sqlparser::parser::{Parser, ParserError};

/// The LakeSpace SQL dialect.
#[derive(Debug, Default, Clone, Copy)]
pub struct LakeSpaceDialect {
    inner: SnowflakeDialect,
}

impl LakeSpaceDialect {
    pub fn new() -> Self {
        LakeSpaceDialect {
            inner: SnowflakeDialect,
        }
    }
}

impl Dialect for LakeSpaceDialect {
    fn dialect(&self) -> TypeId {
        TypeId::of::<SnowflakeDialect>()
    }

    // ---- LakeSpace differences -------------------------------------------------

    /// Unquoted identifiers start with an ASCII letter or `_`; never `$`.
    fn is_identifier_start(&self, ch: char) -> bool {
        ch.is_ascii_alphabetic() || ch == '_'
    }

    /// Letters, digits, `_` and `$` after the first character.
    fn is_identifier_part(&self, ch: char) -> bool {
        ch.is_ascii_alphanumeric() || ch == '_' || ch == '$'
    }

    /// A backslash in a string is a literal character (NSQL-LEX-003).
    fn supports_string_literal_backslash_escape(&self) -> bool {
        false
    }

    /// No trailing commas: one spelling for a list.
    fn supports_projection_trailing_commas(&self) -> bool {
        false
    }

    fn supports_from_trailing_commas(&self) -> bool {
        false
    }

    /// `db..table` is not a LakeSpace name.
    fn supports_object_name_double_dot_notation(&self) -> bool {
        false
    }

    /// `(+)` outer joins are not LakeSpace syntax.
    fn supports_outer_join_operator(&self) -> bool {
        false
    }

    fn supports_execute_immediate(&self) -> bool {
        false
    }

    /// `{...}` object literals are rejected (use `OBJECT_CONSTRUCT`).
    fn supports_dictionary_syntax(&self) -> bool {
        false
    }

    fn supports_parenthesized_set_variables(&self) -> bool {
        false
    }

    /// `COMMENT ON` is parsed by LakeSpace and rejected with a hint (NSQL-DDL-018).
    fn supports_comment_on(&self) -> bool {
        false
    }

    /// `EXTRACT(part, x)` is not LakeSpace syntax; `DATE_PART(unit, x)` is.
    fn supports_extract_comma_syntax(&self) -> bool {
        false
    }

    /// `ARRAY` without an element type is rejected (use `ARRAY(T)`).
    fn supports_array_typedef_without_element_type(&self) -> bool {
        false
    }

    fn supports_values_as_table_factor(&self) -> bool {
        false
    }

    fn supports_partiql(&self) -> bool {
        false
    }

    fn supports_lambda_functions(&self) -> bool {
        false
    }

    /// WINDOW and QUALIFY can follow the select list without a FROM clause.
    fn is_column_alias(&self, kw: &Keyword, parser: &mut Parser) -> bool {
        !matches!(kw, Keyword::WINDOW | Keyword::QUALIFY) && self.inner.is_column_alias(kw, parser)
    }

    /// A named WINDOW can follow the last table directly.
    fn is_table_alias(&self, kw: &Keyword, parser: &mut Parser) -> bool {
        *kw != Keyword::WINDOW && self.inner.is_table_alias(kw, parser)
    }

    /// LakeSpace parses its own statements in `LakeSpaceParser`; the upstream path only
    /// sees queries and DML, so Snowflake's statement hook is not used.
    fn parse_statement(&self, _parser: &mut Parser) -> Option<Result<Statement, ParserError>> {
        None
    }

    // ---- Delegated to the wrapped dialect ---------------------------------

    fn identifier_quote_style(&self, identifier: &str) -> Option<char> {
        self.inner.identifier_quote_style(identifier)
    }

    fn supports_within_after_array_aggregation(&self) -> bool {
        self.inner.supports_within_after_array_aggregation()
    }

    /// Parsed so the validator can reject it with a hint (NSQL-VAL-006).
    fn supports_connect_by(&self) -> bool {
        self.inner.supports_connect_by()
    }

    /// Parsed so the validator can reject it (phase 3).
    fn supports_match_recognize(&self) -> bool {
        self.inner.supports_match_recognize()
    }

    fn supports_window_function_null_treatment_arg(&self) -> bool {
        self.inner.supports_window_function_null_treatment_arg()
    }

    fn supports_subquery_as_function_arg(&self) -> bool {
        self.inner.supports_subquery_as_function_arg()
    }

    fn supports_create_view_comment_syntax(&self) -> bool {
        self.inner.supports_create_view_comment_syntax()
    }

    /// `t SAMPLE (...) AS a`: the sample clause comes before the alias
    /// (grammar/query.md §2.1).
    fn supports_table_sample_before_alias(&self) -> bool {
        true
    }

    fn supports_parens_around_table_factor(&self) -> bool {
        self.inner.supports_parens_around_table_factor()
    }

    fn parse_column_option(
        &self,
        parser: &mut Parser,
    ) -> Result<Option<Result<Option<ColumnOption>, ParserError>>, ParserError> {
        self.inner.parse_column_option(parser)
    }

    fn get_next_precedence(&self, parser: &Parser) -> Option<Result<u8, ParserError>> {
        self.inner.get_next_precedence(parser)
    }

    fn describe_requires_table_keyword(&self) -> bool {
        self.inner.describe_requires_table_keyword()
    }

    fn allow_extract_custom(&self) -> bool {
        self.inner.allow_extract_custom()
    }

    fn allow_extract_single_quotes(&self) -> bool {
        self.inner.allow_extract_single_quotes()
    }

    fn supports_show_like_before_in(&self) -> bool {
        self.inner.supports_show_like_before_in()
    }

    fn supports_left_associative_joins_without_parens(&self) -> bool {
        self.inner.supports_left_associative_joins_without_parens()
    }

    fn is_reserved_for_identifier(&self, kw: Keyword) -> bool {
        self.inner.is_reserved_for_identifier(kw)
    }

    fn is_table_factor(&self, kw: &Keyword, parser: &mut Parser) -> bool {
        self.inner.is_table_factor(kw, parser)
    }

    fn supports_table_versioning(&self) -> bool {
        self.inner.supports_table_versioning()
    }

    fn supports_group_by_expr(&self) -> bool {
        self.inner.supports_group_by_expr()
    }

    fn get_reserved_keywords_for_select_item_operator(&self) -> &[Keyword] {
        self.inner.get_reserved_keywords_for_select_item_operator()
    }

    fn supports_space_separated_column_options(&self) -> bool {
        self.inner.supports_space_separated_column_options()
    }

    fn supports_comma_separated_drop_column_list(&self) -> bool {
        self.inner.supports_comma_separated_drop_column_list()
    }

    fn is_identifier_generating_function_name(
        &self,
        ident: &Ident,
        name_parts: &[ObjectNamePart],
    ) -> bool {
        self.inner
            .is_identifier_generating_function_name(ident, name_parts)
    }

    fn supports_select_expr_star(&self) -> bool {
        self.inner.supports_select_expr_star()
    }

    fn supports_select_wildcard_exclude(&self) -> bool {
        self.inner.supports_select_wildcard_exclude()
    }

    /// Parsed so the validator can reject it before phase 2.
    fn supports_semantic_view_table_factor(&self) -> bool {
        self.inner.supports_semantic_view_table_factor()
    }

    fn supports_select_wildcard_replace(&self) -> bool {
        self.inner.supports_select_wildcard_replace()
    }

    fn supports_select_wildcard_ilike(&self) -> bool {
        self.inner.supports_select_wildcard_ilike()
    }

    fn supports_select_wildcard_rename(&self) -> bool {
        self.inner.supports_select_wildcard_rename()
    }

    fn supports_comma_separated_trim(&self) -> bool {
        self.inner.supports_comma_separated_trim()
    }
}

#[cfg(test)]
mod tests {

    /// The wrapped dialect's overrides are all delegated or deliberately
    /// changed: a guard against a new override after an sqlparser upgrade.
    #[test]
    fn snowflake_override_inventory() {
        let src = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/src/dialect.rs"));
        let ours: std::collections::BTreeSet<&str> = src
            .lines()
            .filter_map(|l| l.trim().strip_prefix("fn "))
            .map(|l| l.split('(').next().unwrap_or(""))
            .collect();
        // Overrides of SnowflakeDialect in sqlparser 0.63.0.
        for name in SNOWFLAKE_OVERRIDES {
            assert!(
                ours.contains(name),
                "SnowflakeDialect::{name} is neither delegated nor changed"
            );
        }
    }

    const SNOWFLAKE_OVERRIDES: &[&str] = &[
        "is_identifier_start",
        "identifier_quote_style",
        "supports_projection_trailing_commas",
        "supports_from_trailing_commas",
        "supports_object_name_double_dot_notation",
        "is_identifier_part",
        "supports_string_literal_backslash_escape",
        "supports_within_after_array_aggregation",
        "supports_outer_join_operator",
        "supports_connect_by",
        "supports_execute_immediate",
        "supports_match_recognize",
        "supports_dictionary_syntax",
        "supports_window_function_null_treatment_arg",
        "supports_parenthesized_set_variables",
        "supports_comment_on",
        "supports_extract_comma_syntax",
        "supports_subquery_as_function_arg",
        "supports_create_view_comment_syntax",
        "supports_array_typedef_without_element_type",
        "supports_parens_around_table_factor",
        "supports_values_as_table_factor",
        "parse_statement",
        "parse_column_option",
        "get_next_precedence",
        "describe_requires_table_keyword",
        "allow_extract_custom",
        "allow_extract_single_quotes",
        "supports_show_like_before_in",
        "supports_left_associative_joins_without_parens",
        "is_reserved_for_identifier",
        "supports_partiql",
        "is_column_alias",
        "is_table_alias",
        "is_table_factor",
        "supports_table_versioning",
        "supports_group_by_expr",
        "get_reserved_keywords_for_select_item_operator",
        "supports_space_separated_column_options",
        "supports_comma_separated_drop_column_list",
        "is_identifier_generating_function_name",
        "supports_select_expr_star",
        "supports_select_wildcard_exclude",
        "supports_semantic_view_table_factor",
        "supports_select_wildcard_replace",
        "supports_select_wildcard_ilike",
        "supports_select_wildcard_rename",
        "supports_lambda_functions",
        "supports_comma_separated_trim",
    ];
}
