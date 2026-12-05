//! Staged files read as a table: `SELECT ... FROM @stage[/path] [(FORMAT =>
//! (...))]` (grammar/pipelines.md §1, NSQL-STG-001).
//!
//! - **Privileges.** `READ` on the stage (or its ownership), checked when
//!   the statement is planned; a stage the role may not see is
//!   `LAKESPACE_OBJECT_NOT_FOUND`. The files are the stage's, not a table's:
//!   no table grant, row filter or mask applies to them.
//! - **Files.** The reference's path names one file or a folder (every file
//!   below it); without one, the stage's `PATH` or the whole stage. At most
//!   [`super::copy::MAX_FILES`]; a path without files is
//!   `LAKESPACE_OBJECT_NOT_FOUND`.
//! - **Format.** The read's `FORMAT`, else the stage's; CSV, Parquet and
//!   JSON (one object per line), with the format options `COPY INTO` reads.
//!   CSV columns are text named by position, `$1`, `$2`, ...; Parquet and
//!   JSON columns keep their names. In a statement that reads a stage, `$n`
//!   names a column and is not a parameter.
//! - Only queries and the statements that run one (DML, `CREATE TABLE ...
//!   AS`, `COPY INTO @stage FROM (query)`, `EXPLAIN`) read a stage; a view,
//!   task or dynamic table that reads one is `LAKESPACE_FEATURE_UNSUPPORTED`.

use std::any::Any;
use std::collections::BTreeMap;
use std::ops::ControlFlow;
use std::sync::Arc;

use arrow::datatypes::SchemaRef;
use async_trait::async_trait;
use datafusion::catalog::Session;
use datafusion::datasource::{TableProvider, TableType, ViewTable};
use datafusion::execution::object_store::ObjectStoreUrl;
use datafusion::logical_expr::{Expr, TableProviderFilterPushDown, col};
use datafusion::physical_plan::ExecutionPlan;
use sqlparser::ast::{
    Ident, ObjectName, ObjectNamePart, Query, TableFactor, Value, VisitMut, VisitorMut,
};

use crate::ast::{StageRead, Statement};
use crate::error::{ErrorCode, LakeSpaceError, Result};
use crate::parser::STAGE_PREFIX;

use super::copy::{self, MAX_FILES};
use super::stages::{self, FormatType, ResolvedStage, StageAccess};
use super::{LakeSpaceSession, engine_error};

const CATALOG: &str = "lakespace$stage";
const SCHEMA: &str = "s";

/// A stage's files as a table. Its stage's `READ` was checked when it was
/// made, so table policies never apply to it.
#[derive(Debug)]
pub(crate) struct StagedFiles(Arc<dyn TableProvider>);

impl StagedFiles {
    pub(crate) fn is(provider: &dyn TableProvider) -> bool {
        (provider as &dyn Any).is::<StagedFiles>()
    }
}

#[async_trait]
impl TableProvider for StagedFiles {
    fn schema(&self) -> SchemaRef {
        self.0.schema()
    }

    fn table_type(&self) -> TableType {
        TableType::Temporary
    }

    async fn scan(
        &self,
        state: &dyn Session,
        projection: Option<&[usize]>,
        filters: &[Expr],
        limit: Option<usize>,
    ) -> datafusion::error::Result<Arc<dyn ExecutionPlan>> {
        self.0.scan(state, projection, filters, limit).await
    }

    fn supports_filters_pushdown(
        &self,
        filters: &[&Expr],
    ) -> datafusion::error::Result<Vec<TableProviderFilterPushDown>> {
        self.0.supports_filters_pushdown(filters)
    }
}

/// Removes the statement's stage tables once it is planned; its plan holds
/// them.
pub(crate) fn clear(ctx: &datafusion::prelude::SessionContext) {
    if let Some(schema) = ctx.catalog(CATALOG).and_then(|c| c.schema(SCHEMA)) {
        for name in schema.table_names() {
            let _ = schema.deregister_table(&name);
        }
    }
}

/// The index of the stage read a table name stands for.
fn read_index(name: &ObjectName) -> Option<usize> {
    match name.0.as_slice() {
        [ObjectNamePart::Identifier(i)] if i.quote_style.is_none() => {
            i.value.strip_prefix(STAGE_PREFIX)?.parse().ok()
        }
        _ => None,
    }
}

/// Whether `statement` reads a stage.
pub(crate) fn reads_stage(statement: &Statement) -> bool {
    statement.to_string().contains(STAGE_PREFIX)
}

/// Whether a stage read in `statement` reaches the planner.
pub(crate) fn served_in(statement: &Statement) -> bool {
    use crate::ast::{Copy, CreateBody, UnloadSource};
    match statement {
        Statement::Query(_)
        | Statement::Dml(_)
        | Statement::InsertByName { .. }
        | Statement::Explain(_) => true,
        Statement::Copy(c) => matches!(
            c.as_ref(),
            Copy::Unload {
                from: UnloadSource::Query(_),
                ..
            }
        ),
        Statement::Create(c) => {
            matches!(&c.body, CreateBody::Table(t) if t.as_query.is_some())
        }
        _ => false,
    }
}

/// Renames each stage read of `query` to its table in the scratch catalog
/// and gives `$n` the meaning of column `n`; returns the reads, by index.
fn rename_reads(query: &mut Query) -> Vec<usize> {
    struct Rename(Vec<usize>);
    impl VisitorMut for Rename {
        type Break = ();
        fn pre_visit_table_factor(&mut self, t: &mut TableFactor) -> ControlFlow<()> {
            if let TableFactor::Table { name, .. } = t
                && let Some(n) = read_index(name)
            {
                *name = ObjectName::from(vec![
                    Ident::new(CATALOG),
                    Ident::new(SCHEMA),
                    Ident::new(format!("t{n}")),
                ]);
                if !self.0.contains(&n) {
                    self.0.push(n);
                }
            }
            ControlFlow::Continue(())
        }
    }
    struct Positional;
    impl VisitorMut for Positional {
        type Break = ();
        fn pre_visit_expr(&mut self, e: &mut sqlparser::ast::Expr) -> ControlFlow<()> {
            if let sqlparser::ast::Expr::Value(v) = e
                && let Value::Placeholder(p) = &v.value
                && p.strip_prefix('$')
                    .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
            {
                *e = sqlparser::ast::Expr::Identifier(Ident::with_quote('"', p.clone()));
            }
            ControlFlow::Continue(())
        }
    }
    let mut r = Rename(vec![]);
    let _ = query.visit(&mut r);
    if !r.0.is_empty() {
        let _ = query.visit(&mut Positional);
    }
    r.0
}

impl LakeSpaceSession {
    /// Registers a table of staged files for each stage `query` reads and
    /// names them in the query; returns whether it read any. Every `$n` of
    /// such a query is a column.
    pub(super) async fn lower_stage_reads(
        &self,
        query: &mut Query,
        reads: &[StageRead],
    ) -> Result<bool> {
        if reads.is_empty() {
            return Ok(false);
        }
        let indices = rename_reads(query);
        let mut tables = BTreeMap::new();
        for n in &indices {
            let read = reads.get(*n).ok_or_else(|| {
                LakeSpaceError::new(ErrorCode::Internal, "a stage read is missing")
            })?;
            tables.insert(*n, self.staged_files(read).await?);
        }
        let schema = super::travel::scratch_schema(&self.ctx, CATALOG, SCHEMA);
        for (n, table) in tables {
            schema
                .register_table(format!("t{n}"), table)
                .map_err(engine_error)?;
        }
        Ok(!indices.is_empty())
    }

    /// The files `read` names, as a table.
    async fn staged_files(&self, read: &StageRead) -> Result<Arc<dyn TableProvider>> {
        let stage = self.resolve_stage(&read.stage, StageAccess::Read).await?;
        let format = match &read.format {
            Some(f) => stages::file_format(f)?,
            None => stage.format.clone().ok_or_else(|| {
                LakeSpaceError::new(
                    ErrorCode::InvalidProperty,
                    format!("stage {} has no FORMAT; give one", stage.name),
                )
                .with_hint("@stage (FORMAT => (TYPE = CSV))")
            })?,
        };
        copy::readable(&format)?;

        // The path is one file or a folder: list its folder and keep both.
        let wanted = stage.path.clone();
        let listing = ResolvedStage {
            path: wanted
                .as_deref()
                .and_then(|p| p.rsplit_once('/'))
                .map(|(folder, _)| folder.to_owned()),
            ..stage.clone()
        };
        let mut files: Vec<_> = self
            .stage_files(&listing)
            .await?
            .into_iter()
            .filter(|f| {
                wanted
                    .as_deref()
                    .is_none_or(|w| f.path == w || f.path.starts_with(&format!("{w}/")))
            })
            .collect();
        files.sort_by(|a, b| a.path.cmp(&b.path));
        if files.is_empty() {
            return Err(LakeSpaceError::new(
                ErrorCode::ObjectNotFound,
                format!("{} holds no files", read.stage),
            ));
        }
        if files.len() > MAX_FILES {
            return Err(LakeSpaceError::new(
                ErrorCode::ResourceExhausted,
                format!(
                    "a query reads at most {MAX_FILES} files of a stage; {} holds {}",
                    read.stage,
                    files.len()
                ),
            )
            .with_hint("name a folder or a file in the path"));
        }

        let store = self.stage_store(&listing).await?;
        let url = ObjectStoreUrl::parse(format!("lakespace-stage://read-{}", stage.id))
            .map_err(engine_error)?;
        self.ctx
            .runtime_env()
            .register_object_store(url.as_ref(), store.store.clone());
        let locations = files
            .iter()
            .map(|f| {
                format!(
                    "{}{}",
                    url.as_str(),
                    datafusion::object_store::path::Path::from(format!(
                        "{}/{}",
                        store.root, f.path
                    ))
                )
            })
            .collect();
        let df = self.read_files(locations, &format).await?;
        let df = copy::null_if(df, &format)?;
        let df = if format.format_type == FormatType::Csv {
            let positional: Vec<Expr> = df
                .schema()
                .fields()
                .iter()
                .enumerate()
                .map(|(i, f)| {
                    col(datafusion::common::Column::from_name(f.name().clone()))
                        .alias(format!("${}", i + 1))
                })
                .collect();
            df.select(positional).map_err(engine_error)?
        } else {
            df
        };
        Ok(Arc::new(StagedFiles(Arc::new(ViewTable::new(
            df.into_unoptimized_plan(),
            None,
        )))))
    }
}
