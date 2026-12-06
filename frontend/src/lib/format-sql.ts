import { formatDialect, mysql } from "sql-formatter";

/**
 * SQL laid out one clause per line with upper-case keywords. Only the MySQL
 * dialect (the closest to StarRocks) is loaded, not every dialect the library
 * ships. Throws when the formatter cannot parse the statement.
 */
export function formatSql(sql: string): string {
  return formatDialect(sql, { dialect: mysql, keywordCase: "upper", tabWidth: 2 });
}
