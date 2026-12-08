//! Views (grammar/ddl.md §4): `CREATE VIEW`, reading a view and `DROP VIEW`,
//! with invoker rights. A plain view never widens access: reading one needs a
//! grant on the view and on every object it reads, and those objects' row
//! filters and masks apply to the reader's role exactly as in a direct
//! query. Owner-rights sharing is `SECURE VIEW` (phase 2).
//!
//! - **Bound by ID (NSQL-NAME-004).** `CREATE VIEW` stores its query with each
//!   object it reads written as `"lakespace$object"."<object id>"."s"`; reading the
//!   view puts each object's current name back, so a renamed source keeps the
//!   view working and a dropped one is never replaced by a new object of the
//!   same name.
//! - **Columns fixed at CREATE (NSQL-DDL-019).** The view records the names
//!   and types its query returned. When its query no longer returns those
//!   types, or reads an object that is gone, the view is marked invalid and
//!   reading or describing it fails; it is never silently retyped.
//! - **Expansion.** Before a query is planned, each view it names becomes a
//!   derived table of its stored query, views inside views included, at most
//!   [`MAX_DEPTH`] deep.

use std::collections::{HashMap, HashSet};
use std::ops::ControlFlow;

use datafusion::common::TableReference;
use sqlparser::ast::{
    Ident, ObjectName, ObjectNamePart, Query, TableAlias, TableAliasColumnDef, TableFactor, Visit,
    VisitMut, Visitor, VisitorMut,
};

/// The catalog name of a source in a stored view query.
pub const SOURCE_CATALOG: &str = "lakespace$object";
/// How deep views may read views.
pub const MAX_DEPTH: usize = 16;

/// One output column of a view: its name and LakeSpace type name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViewColumn {
    pub name: String,
    pub data_type: String,
}

/// A view `CREATE VIEW` defines, ready to record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewView {
    /// The query, its sources written as [`source_name`].
    pub definition: String,
    pub columns: Vec<ViewColumn>,
    /// The object IDs the query reads.
    pub sources: Vec<String>,
    /// The creating role.
    pub owner_role: Option<String>,
    pub comment: Option<String>,
}

/// A recorded view, as reading it needs it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViewDefinition {
    pub id: String,
    pub definition: String,
    pub columns: Vec<ViewColumn>,
    /// The current full name of each live source, by object ID.
    pub sources: HashMap<String, TableReference>,
    /// Why the view can no longer be read, once it was found invalid.
    pub invalid_reason: Option<String>,
}

/// The stored name of the source with object ID `id`.
pub fn source_name(id: &str) -> ObjectName {
    ObjectName(
        [SOURCE_CATALOG, id, "s"]
            .into_iter()
            .map(|p| ObjectNamePart::Identifier(Ident::with_quote('"', p)))
            .collect(),
    )
}

/// The object ID of a stored source name.
pub fn source_id(name: &ObjectName) -> Option<String> {
    let parts: Vec<&Ident> = name
        .0
        .iter()
        .map(|p| match p {
            ObjectNamePart::Identifier(i) => Some(i),
            _ => None,
        })
        .collect::<Option<_>>()?;
    match parts.as_slice() {
        [c, id, _] if c.value == SOURCE_CATALOG => Some(id.value.clone()),
        _ => None,
    }
}

/// The names of the CTEs a query defines, anywhere in it.
pub(crate) fn cte_names(query: &Query) -> HashSet<String> {
    struct Ctes(HashSet<String>);
    impl Visitor for Ctes {
        type Break = ();
        fn pre_visit_query(&mut self, q: &Query) -> ControlFlow<()> {
            if let Some(with) = &q.with {
                for cte in &with.cte_tables {
                    self.0.insert(folded(&cte.alias.name));
                }
            }
            ControlFlow::Continue(())
        }
    }
    let mut c = Ctes(HashSet::new());
    let _ = query.visit(&mut c);
    c.0
}

pub(crate) fn is_cte(name: &ObjectName, ctes: &HashSet<String>) -> bool {
    match name.0.as_slice() {
        [ObjectNamePart::Identifier(i)] => ctes.contains(&folded(i)),
        _ => false,
    }
}

/// The table names a query reads, as written, once each: not its CTEs,
/// table functions or `information_schema` views.
pub fn table_names(query: &Query) -> Vec<ObjectName> {
    struct Names<'a> {
        ctes: &'a HashSet<String>,
        seen: HashSet<String>,
        out: Vec<ObjectName>,
    }
    impl Visitor for Names<'_> {
        type Break = ();
        fn pre_visit_table_factor(&mut self, t: &TableFactor) -> ControlFlow<()> {
            if let TableFactor::Table {
                name, args: None, ..
            } = t
                && !is_cte(name, self.ctes)
                && !name.0.iter().any(|p| {
                    matches!(p, ObjectNamePart::Identifier(i)
                        if i.value.eq_ignore_ascii_case("information_schema"))
                })
                && self.seen.insert(name.to_string())
            {
                self.out.push(name.clone());
            }
            ControlFlow::Continue(())
        }
    }
    let ctes = cte_names(query);
    let mut n = Names {
        ctes: &ctes,
        seen: HashSet::new(),
        out: vec![],
    };
    let _ = query.visit(&mut n);
    n.out
}

/// Replaces each table name `query` reads that `names` maps (by the name as
/// written) with the mapped name.
pub fn rename(query: &mut Query, names: &HashMap<String, ObjectName>) {
    struct Rename<'a> {
        ctes: HashSet<String>,
        names: &'a HashMap<String, ObjectName>,
    }
    impl VisitorMut for Rename<'_> {
        type Break = ();
        fn pre_visit_table_factor(&mut self, t: &mut TableFactor) -> ControlFlow<()> {
            if let TableFactor::Table {
                name, args: None, ..
            } = t
                && !is_cte(name, &self.ctes)
                && let Some(to) = self.names.get(&name.to_string())
            {
                *name = to.clone();
            }
            ControlFlow::Continue(())
        }
    }
    let mut r = Rename {
        ctes: cte_names(query),
        names,
    };
    let _ = query.visit(&mut r);
}

/// Replaces each table name `query` reads that `views` maps (by the name as
/// written) with a derived table of the view's query, named as the view
/// was, with the view's columns.
pub fn expand(query: &mut Query, views: &HashMap<String, (Query, Vec<String>)>) {
    struct Expand<'a> {
        ctes: HashSet<String>,
        views: &'a HashMap<String, (Query, Vec<String>)>,
    }
    impl VisitorMut for Expand<'_> {
        type Break = ();
        fn post_visit_table_factor(&mut self, t: &mut TableFactor) -> ControlFlow<()> {
            let TableFactor::Table {
                name,
                alias,
                args: None,
                ..
            } = t
            else {
                return ControlFlow::Continue(());
            };
            if is_cte(name, &self.ctes) {
                return ControlFlow::Continue(());
            }
            let Some((subquery, columns)) = self.views.get(&name.to_string()) else {
                return ControlFlow::Continue(());
            };
            let alias = alias.clone().unwrap_or_else(|| TableAlias {
                explicit: true,
                at: None,
                name: match name.0.last() {
                    Some(ObjectNamePart::Identifier(i)) => i.clone(),
                    _ => Ident::new("v"),
                },
                columns: vec![],
            });
            let alias = TableAlias {
                columns: if alias.columns.is_empty() {
                    columns
                        .iter()
                        .map(|c| TableAliasColumnDef {
                            name: Ident::with_quote('"', c),
                            data_type: None,
                        })
                        .collect()
                } else {
                    alias.columns
                },
                ..alias
            };
            *t = TableFactor::Derived {
                lateral: false,
                subquery: Box::new(subquery.clone()),
                alias: Some(alias),
                sample: None,
            };
            ControlFlow::Continue(())
        }
    }
    let mut e = Expand {
        ctes: cte_names(query),
        views,
    };
    let _ = query.visit(&mut e);
}

use crate::ast::{Create, CreateBody, folded};
use crate::error::{ErrorCode, LakeSpaceError, Result};
use crate::parser::LakeSpaceParser;

use super::{LakeSpaceSession, policy};

fn unsupported(what: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!("{what} is not served yet"),
    )
}

/// The query a stored definition holds.
fn parse_definition(definition: &str) -> Result<Query> {
    match LakeSpaceParser::new().parse_one(definition)?.statement {
        crate::ast::Statement::Query(q) => Ok(*q),
        _ => Err(LakeSpaceError::new(
            ErrorCode::Internal,
            "a stored view does not hold a query",
        )),
    }
}

impl LakeSpaceSession {
    /// Replaces every view `query` reads with its stored query, after
    /// checking the role's grant on the view. Views inside views expand too.
    pub(crate) async fn expand_views(&self, query: &mut Query) -> Result<()> {
        self.expand_views_at(query, 0).await
    }

    fn expand_views_at<'a>(
        &'a self,
        query: &'a mut Query,
        depth: usize,
    ) -> futures::future::BoxFuture<'a, Result<()>> {
        Box::pin(async move {
            let Some(hook) = self.table_ddl.clone() else {
                return Ok(());
            };
            let mut found: HashMap<String, (Query, Vec<String>)> = HashMap::new();
            for written in table_names(query) {
                if source_id(&written).is_some() {
                    continue;
                }
                let Ok(reference) = self.full_name(&written) else {
                    continue;
                };
                let Some(view) = hook.view(&reference).await? else {
                    continue;
                };
                if depth >= MAX_DEPTH {
                    return Err(LakeSpaceError::new(
                        ErrorCode::FeatureUnsupported,
                        format!("view {reference} reads views more than {MAX_DEPTH} deep"),
                    ));
                }
                let body = self.view_query(&reference, &view, depth).await?;
                let columns = view.columns.iter().map(|c| c.name.clone()).collect();
                found.insert(written.to_string(), (body, columns));
            }
            expand(query, &found);
            Ok(())
        })
    }

    /// The role may read the view itself: a grant without a row filter or
    /// masks (those belong on the objects the view reads).
    async fn check_view_grant(&self, view: &TableReference) -> Result<()> {
        let Some(provider) = &self.policy else {
            return Ok(());
        };
        let role = self.role.as_deref().ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                "the session has no active role",
            )
            .with_hint("USE ROLE <role> first")
        })?;
        let p = super::policy::read_policy(provider.as_ref(), view, role).await?;
        if !p.is_empty() {
            return Err(unsupported("a row filter or mask on a view")
                .with_hint("put the policy on the tables the view reads"));
        }
        Ok(())
    }

    /// The view's stored query with its sources' current names, expanded,
    /// after checking that it still returns the recorded columns.
    async fn view_query(
        &self,
        reference: &TableReference,
        view: &ViewDefinition,
        depth: usize,
    ) -> Result<Query> {
        self.check_view_grant(reference).await?;
        let invalid = |why: &str| {
            LakeSpaceError::new(
                ErrorCode::TypeMismatch,
                format!("view {reference} is invalid: {why}"),
            )
            .with_hint("drop the view and create it again")
        };
        if let Some(why) = &view.invalid_reason {
            return Err(invalid(why));
        }
        let mut body = parse_definition(&view.definition)?;
        let mut names = HashMap::new();
        for written in table_names(&body) {
            let Some(id) = source_id(&written) else {
                continue;
            };
            let Some(current) = view.sources.get(&id) else {
                let why = "an object it reads no longer exists";
                self.invalidate(&view.id, why).await;
                return Err(LakeSpaceError::new(
                    ErrorCode::ObjectNotFound,
                    format!("view {reference} is invalid: {why}"),
                )
                .with_hint("drop the view and create it again"));
            };
            names.insert(written.to_string(), object_name(current));
        }
        rename(&mut body, &names);
        self.expand_views_at(&mut body, depth + 1).await?;
        let plan = match self.plan_query(body.clone()).await {
            Ok(plan) => plan,
            Err(e) if e.code == ErrorCode::ColumnNotFound => {
                let why = "a column it reads no longer exists";
                self.invalidate(&view.id, why).await;
                return Err(invalid(why));
            }
            Err(e) => return Err(e),
        };
        let now: Vec<ViewColumn> = plan
            .schema()
            .fields()
            .iter()
            .map(|f| ViewColumn {
                name: f.name().clone(),
                data_type: super::types::type_name(f),
            })
            .collect();
        let types = |cs: &[ViewColumn]| cs.iter().map(|c| c.data_type.clone()).collect::<Vec<_>>();
        if types(&now) != types(&view.columns) {
            let why = "an object it reads changed the type of a column it returns";
            self.invalidate(&view.id, why).await;
            return Err(invalid(why));
        }
        Ok(body)
    }

    async fn invalidate(&self, id: &str, why: &str) {
        if let Some(hook) = &self.table_ddl {
            // Reading still fails without the mark; it only records why.
            let _ = hook.invalidate_view(id, why).await;
        }
    }

    /// The columns a read of `view` returns under the role's policies.
    pub(crate) async fn view_columns(
        &self,
        reference: &TableReference,
        view: &ViewDefinition,
    ) -> Result<arrow::datatypes::SchemaRef> {
        let body = self.view_query(reference, view, 0).await?;
        let plan = self.plan_query(body).await?;
        let (plan, _) = self.govern(plan).await?;
        // The view's own names, not its query's.
        let fields: Vec<arrow::datatypes::Field> = plan
            .schema()
            .fields()
            .iter()
            .zip(&view.columns)
            .map(|(f, c)| f.as_ref().clone().with_name(c.name.clone()))
            .collect();
        Ok(std::sync::Arc::new(arrow::datatypes::Schema::new(fields)))
    }

    /// `CREATE VIEW v [(columns)] [COMMENT = '...'] AS query`, with
    /// `CREATE` on the schema, planned under the creating role: a role that
    /// cannot read every object the query reads cannot create the view.
    pub(crate) async fn create_view(&self, c: &Create) -> Result<()> {
        let CreateBody::View {
            secure,
            columns,
            properties,
            query,
        } = &c.body
        else {
            return Err(LakeSpaceError::new(ErrorCode::Internal, "not a view"));
        };
        if *secure {
            return Err(unsupported("SECURE VIEW"));
        }
        let reference = self.full_name(&c.name)?;
        self.authorize(
            policy::Privilege::Create,
            &policy::Securable::Schema {
                database: reference.catalog().unwrap_or_default().to_owned(),
                schema: reference.schema().unwrap_or_default().to_owned(),
            },
        )
        .await?;
        let Some(hook) = self.table_ddl.clone() else {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                format!("the database of view {reference} does not take DDL"),
            ));
        };
        // OR REPLACE of an existing view replaces it in place, which needs
        // OWNERSHIP of it; without one it creates the view.
        let replace = c.or_replace && hook.view(&reference).await?.is_some();
        if replace {
            self.authorize(
                policy::Privilege::Ownership,
                &policy::Securable::Table(reference.clone()),
            )
            .await?;
        }
        let mut comment = None;
        for p in properties {
            match (p.key.as_str(), &p.value) {
                ("COMMENT", crate::ast::PropertyValue::String(s)) => comment = Some(s.clone()),
                (key, _) => return Err(unsupported(&format!("the view property {key}"))),
            }
        }
        if columns.iter().any(|c| c.comment.is_some()) {
            return Err(unsupported("a view column COMMENT"));
        }
        let query = query.as_ref().clone();
        // Only plain queries: a point in time or a discovery view would not
        // be bound to the objects it reads.
        let (database, _) = self.current();
        if !super::discovery::lower(&mut query.clone(), &database)?.is_empty() {
            return Err(unsupported("a view of information_schema"));
        }
        if !super::travel::lower(&mut query.clone())?.is_empty() {
            return Err(unsupported("AT or BEFORE in a view"));
        }
        let mut sources = vec![];
        for written in table_names(&query) {
            let full = self.full_name(&written)?;
            if full.catalog() != reference.catalog() {
                return Err(unsupported("a view of another database"));
            }
            if hook.stream(&full).await?.is_some() {
                return Err(unsupported("a view of a stream"));
            }
            sources.push((written, full));
        }
        // Planned and authorized as the creating role reads it.
        let mut planned = query.clone();
        self.expand_views(&mut planned).await?;
        let plan = self.plan_query(planned).await?;
        let _ = self.govern(plan.clone()).await?;
        let fields = plan.schema().fields().clone();
        if !columns.is_empty() && columns.len() != fields.len() {
            return Err(LakeSpaceError::new(
                ErrorCode::SyntaxError,
                format!(
                    "the view names {} columns and its query returns {}",
                    columns.len(),
                    fields.len()
                ),
            ));
        }
        let mut out: Vec<ViewColumn> = vec![];
        for (i, f) in fields.iter().enumerate() {
            let name = match columns.get(i) {
                Some(c) => super::ddl::column_name(&c.name),
                None => f.name().clone(),
            };
            if out.iter().any(|c| c.name == name) {
                return Err(LakeSpaceError::new(
                    ErrorCode::AmbiguousName,
                    format!("the view returns column {name} twice"),
                )
                .with_hint("name the columns: CREATE VIEW v (a, b) AS ..."));
            }
            out.push(ViewColumn {
                name,
                data_type: super::types::type_name(f),
            });
        }
        let fulls: Vec<TableReference> = sources.iter().map(|(_, f)| f.clone()).collect();
        let ids = hook.object_ids(&fulls).await?;
        let mut stored = query;
        let names: HashMap<String, ObjectName> = sources
            .iter()
            .zip(&ids)
            .map(|((written, _), id)| (written.to_string(), source_name(id)))
            .collect();
        rename(&mut stored, &names);
        let mut unique = ids.clone();
        unique.sort();
        unique.dedup();
        let new = NewView {
            definition: stored.to_string(),
            columns: out,
            sources: unique,
            owner_role: self.role.clone(),
            comment,
        };
        if replace {
            return hook.replace_view(&reference, &new).await;
        }
        match hook.create_view(&reference, &new).await {
            Err(e) if e.code == ErrorCode::ObjectExists && c.if_not_exists => {
                self.leave_notice(format!(
                    "view {reference} already exists; nothing was created"
                ));
                Ok(())
            }
            other => other,
        }
    }
}

/// A full name as an object name, each part quoted as stored.
pub(super) fn object_name(t: &TableReference) -> ObjectName {
    let parts = [t.catalog(), t.schema(), Some(t.table())];
    ObjectName(
        parts
            .into_iter()
            .flatten()
            .map(|p| ObjectNamePart::Identifier(Ident::with_quote('"', p)))
            .collect(),
    )
}
