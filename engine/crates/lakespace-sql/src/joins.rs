//! Join discovery (R11): the column equalities between two named tables that
//! a statement writes, read by the engine's grammar so the app's join
//! discovery needs no parser of its own.
//!
//! `FROM a JOIN b ON a.x = b.y` and the implicit `FROM a, b WHERE a.x = b.y`
//! both say that people join `a.x` with `b.y`. Only an `=` whose two sides
//! are two-part column references (`q.column`) naming two different tables
//! counts. A qualifier that names a subquery, a CTE, a stage or a table
//! function does not. A one-part table name takes the given default database;
//! without one, it does not count. A three-part name drops its catalog.
//!
//! This reads syntax only. It binds no name, reads no catalog or data and
//! answers the same under any role.

use std::collections::{BTreeSet, HashMap};
use std::ops::ControlFlow;

use sqlparser::ast::{
    BinaryOperator, Expr, Ident, ObjectName, ObjectNamePart, Query, TableFactor, Visit, Visitor,
};

use crate::ast::Statement;
use crate::error::Result;
use crate::parser::LakeSpaceParser;

/// `left_table.left_column = right_table.right_column`, tables as `database.table`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JoinPair {
    pub left_table: String,
    pub left_column: String,
    pub right_table: String,
    pub right_column: String,
}

/// Every equality of two qualified columns from two different named tables,
/// in the order written, for each statement of `sql`.
pub fn join_pairs(sql: &str, database: Option<&str>) -> Result<Vec<JoinPair>> {
    let parsed = LakeSpaceParser::new().parse(sql)?;
    let mut pairs = Vec::new();
    for stmt in &parsed {
        let mut ctes = Ctes::default();
        visit_upstream(&stmt.statement, &mut ctes);
        let mut walk = Walk {
            database,
            ctes: &ctes.0,
            tables: HashMap::new(),
            equalities: Vec::new(),
        };
        visit_upstream(&stmt.statement, &mut walk);
        for (left, right) in &walk.equalities {
            let (Some(left_table), Some(right_table)) = (
                walk.tables.get(&left[0].value.to_lowercase()),
                walk.tables.get(&right[0].value.to_lowercase()),
            ) else {
                continue;
            };
            if left_table == right_table {
                continue;
            }
            pairs.push(JoinPair {
                left_table: left_table.clone(),
                left_column: left[1].value.clone(),
                right_table: right_table.clone(),
                right_column: right[1].value.clone(),
            });
        }
    }
    Ok(pairs)
}

/// Visits the query or DML a statement holds in the upstream AST; other
/// statements hold no join.
fn visit_upstream<V: Visitor<Break = ()>>(statement: &Statement, visitor: &mut V) {
    let _ = match statement {
        Statement::Query(query) => query.visit(visitor),
        Statement::Dml(dml) => dml.visit(visitor),
        Statement::InsertByName { source, .. } => source.visit(visitor),
        _ => ControlFlow::Continue(()),
    };
}

/// The names of every CTE in a statement, lowercased.
#[derive(Default)]
struct Ctes(BTreeSet<String>);

impl Visitor for Ctes {
    type Break = ();

    fn pre_visit_query(&mut self, query: &Query) -> ControlFlow<()> {
        if let Some(with) = &query.with {
            for cte in &with.cte_tables {
                self.0.insert(cte.alias.name.value.to_lowercase());
            }
        }
        ControlFlow::Continue(())
    }
}

struct Walk<'a> {
    database: Option<&'a str>,
    ctes: &'a BTreeSet<String>,
    /// A table's name and its alias, lowercased, to `database.table`.
    tables: HashMap<String, String>,
    equalities: Vec<(Vec<Ident>, Vec<Ident>)>,
}

impl Walk<'_> {
    /// `database.table` of a named table, or None for a CTE, a stage or a
    /// one-part name without a default database.
    fn table(&self, name: &ObjectName) -> Option<(String, String)> {
        let parts: Option<Vec<&str>> = name
            .0
            .iter()
            .map(|p| match p {
                ObjectNamePart::Identifier(i) => Some(i.value.as_str()),
                _ => None,
            })
            .collect();
        let (database, table) = match parts?.as_slice() {
            [table] => {
                if self.ctes.contains(&table.to_lowercase()) {
                    return None;
                }
                (self.database?.to_string(), table.to_string())
            }
            [database, table] | [_, database, table] => (database.to_string(), table.to_string()),
            _ => return None,
        };
        if database.is_empty() || table.contains('$') {
            return None;
        }
        Some((table.clone(), format!("{database}.{table}")))
    }
}

impl Visitor for Walk<'_> {
    type Break = ();

    fn pre_visit_table_factor(&mut self, factor: &TableFactor) -> ControlFlow<()> {
        if let TableFactor::Table {
            name,
            alias,
            args: None,
            ..
        } = factor
            && let Some((table, full)) = self.table(name)
        {
            self.tables.insert(table.to_lowercase(), full.clone());
            if let Some(alias) = alias {
                self.tables.insert(alias.name.value.to_lowercase(), full);
            }
        }
        ControlFlow::Continue(())
    }

    fn pre_visit_expr(&mut self, e: &Expr) -> ControlFlow<()> {
        if let Expr::BinaryOp {
            left,
            op: BinaryOperator::Eq,
            right,
        } = e
            && let (Expr::CompoundIdentifier(l), Expr::CompoundIdentifier(r)) =
                (left.as_ref(), right.as_ref())
            && l.len() == 2
            && r.len() == 2
        {
            self.equalities.push((l.clone(), r.clone()));
        }
        ControlFlow::Continue(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ordered(pairs: &[JoinPair]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|p| {
                let l = format!("{}.{}", p.left_table, p.left_column);
                let r = format!("{}.{}", p.right_table, p.right_column);
                if l <= r { (l, r) } else { (r, l) }
            })
            .collect()
    }

    #[test]
    fn on_and_where_equalities_between_named_tables_count() {
        let explicit = join_pairs(
            "SELECT 1 FROM db.orders o JOIN db.customer AS c ON o.o_custkey = c.c_custkey AND c.x > 1",
            None,
        )
        .unwrap();
        assert_eq!(
            ordered(&explicit),
            [(
                "db.customer.c_custkey".to_string(),
                "db.orders.o_custkey".to_string()
            )]
        );
        let implicit = join_pairs(
            "select 1 from orders o, customer c where o.o_custkey = c.c_custkey",
            Some("tp"),
        )
        .unwrap();
        assert_eq!(implicit[0].left_table, "tp.orders");
        assert_eq!(implicit[0].right_table, "tp.customer");
        // A table name qualifies as well as its alias; a catalog is dropped.
        let named = join_pairs("select 1 from cat.db.a join db.b on a.id = b.a_id", None).unwrap();
        assert_eq!(
            ordered(&named),
            [("db.a.id".to_string(), "db.b.a_id".to_string())]
        );
    }

    #[test]
    fn subqueries_ctes_and_unqualified_tables_do_not_count() {
        let sql =
            "select 1 from (select a v from db.x) s join (select b v from db.y) t on s.v = t.v";
        assert!(join_pairs(sql, None).unwrap().is_empty());
        let cte = "with c as (select 1 id) select 1 from c join db.t on c.id = t.id";
        assert!(join_pairs(cte, Some("db")).unwrap().is_empty());
        // A one-part name without a default database, the same table twice, and
        // anything but `=` between two qualified columns.
        assert!(
            join_pairs("select 1 from a join b on a.x = b.y", None)
                .unwrap()
                .is_empty()
        );
        let same = "select 1 from db.t x join db.t y on x.id = y.parent";
        assert!(join_pairs(same, None).unwrap().is_empty());
        let other = "select 1 from db.a join db.b on a.x < b.y or a.x = 1 or (a.x) = b.y";
        assert!(join_pairs(other, None).unwrap().is_empty());
    }

    #[test]
    fn equalities_in_nested_queries_count() {
        let sql =
            "select * from db.a where a.k in (select b.k from db.b join db.c on b.id = c.b_id)";
        assert_eq!(
            ordered(&join_pairs(sql, None).unwrap()),
            [("db.b.id".to_string(), "db.c.b_id".to_string())]
        );
    }

    #[test]
    fn a_statement_that_does_not_parse_is_an_error() {
        assert!(join_pairs("not sql at all", None).is_err());
    }
}
