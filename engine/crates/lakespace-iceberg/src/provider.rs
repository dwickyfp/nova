//! A DataFusion `TableProvider` bound to one Iceberg snapshot.
//!
//! The client binds the table (pins the snapshot) and registers the provider.
//! Ballista ships the binding to the scheduler through [`crate::codec`]; the
//! scheduler's `scan` plans the distributed scan with its own storage profile.

use std::fmt;
use std::sync::Arc;

use async_trait::async_trait;
use datafusion::arrow::datatypes::SchemaRef;
use datafusion::catalog::{Session, TableProvider};
use datafusion::datasource::TableType;
use datafusion::error::Result;
use datafusion::logical_expr::{Expr, TableProviderFilterPushDown};
use datafusion::physical_plan::ExecutionPlan;

use crate::descriptor::TableBinding;
use crate::exec::LakeSpaceDistributedIcebergScanExec;
use crate::filters;
use crate::planner::{self, BindOptions};
use crate::storage::StorageProfiles;

/// Iceberg table provider pinned to one snapshot.
pub struct LakeSpaceIcebergTableProvider {
    catalog_object_id: Option<String>,
    binding: TableBinding,
    schema: SchemaRef,
}

impl LakeSpaceIcebergTableProvider {
    /// Binds `metadata_location` for one query (pins the snapshot).
    pub async fn bind(
        profiles: &StorageProfiles,
        storage_profile: &str,
        table_ident: &str,
        metadata_location: &str,
        options: &BindOptions,
    ) -> Result<Self> {
        let table =
            planner::load_table(profiles, storage_profile, metadata_location, table_ident).await?;
        let binding = planner::bind(&table, metadata_location, storage_profile, options)?;
        let schema = planner::binding_schema(&table, &binding)?;
        Ok(Self {
            binding,
            schema,
            catalog_object_id: None,
        })
    }

    /// Resolves `table_ident` through a catalog, then binds its current
    /// metadata file. The catalog is not needed again for this query.
    pub async fn bind_from_catalog(
        catalog: &dyn iceberg::Catalog,
        profiles: &StorageProfiles,
        storage_profile: &str,
        table_ident: &str,
        options: &BindOptions,
    ) -> Result<Self> {
        let location = crate::catalog::current_metadata_location(catalog, table_ident).await?;
        Self::bind(profiles, storage_profile, table_ident, &location, options).await
    }

    /// Rebuilds a provider from a decoded binding (scheduler side).
    pub fn from_binding(binding: TableBinding, schema: SchemaRef) -> Self {
        Self {
            binding,
            schema,
            catalog_object_id: None,
        }
    }

    pub fn with_catalog_object_id(mut self, id: String) -> Self {
        self.catalog_object_id = Some(id);
        self
    }

    pub fn catalog_object_id(&self) -> Option<&str> {
        self.catalog_object_id.as_deref()
    }

    pub fn binding(&self) -> &TableBinding {
        &self.binding
    }
}

impl fmt::Debug for LakeSpaceIcebergTableProvider {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LakeSpaceIcebergTableProvider")
            .field("table", &self.binding.table_ident)
            .field("snapshot_id", &self.binding.snapshot_id)
            .finish()
    }
}

#[async_trait]
impl TableProvider for LakeSpaceIcebergTableProvider {
    fn schema(&self) -> SchemaRef {
        self.schema.clone()
    }

    fn table_type(&self) -> TableType {
        TableType::Base
    }

    async fn scan(
        &self,
        state: &dyn Session,
        projection: Option<&[usize]>,
        filters: &[Expr],
        _limit: Option<usize>,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        let profiles = StorageProfiles::from_config(state.config())?;
        let table = planner::load_table(
            &profiles,
            &self.binding.storage_profile,
            &self.binding.metadata_location,
            &self.binding.table_ident,
        )
        .await?;
        let columns: Option<Vec<String>> = projection.map(|p| {
            p.iter()
                .map(|&i| self.schema.field(i).name().clone())
                .collect()
        });
        // Filters stay above the scan (`Inexact`); the predicate only prunes.
        let schema = planner::snapshot_schema(&table, &self.binding)?;
        let predicate = if self.binding.data_files.is_empty() {
            filters::to_predicate(filters, schema.as_ref())
        } else {
            None
        };
        let planned = planner::plan_scan_filtered(
            &table,
            &self.binding,
            columns.as_deref(),
            predicate.as_ref(),
        )
        .await?;
        log::info!(
            "planned {} for snapshot {}: {:?}",
            self.binding.table_ident,
            self.binding.snapshot_id,
            planned.metrics
        );
        Ok(Arc::new(
            LakeSpaceDistributedIcebergScanExec::try_new(planned.descriptor)?
                .with_statistics(planned.statistics)?,
        ))
    }

    fn supports_filters_pushdown(
        &self,
        filters: &[&Expr],
    ) -> Result<Vec<TableProviderFilterPushDown>> {
        Ok(filters
            .iter()
            .map(|f| {
                if filters::can_prune(f, self.schema.as_ref()) {
                    TableProviderFilterPushDown::Inexact
                } else {
                    TableProviderFilterPushDown::Unsupported
                }
            })
            .collect())
    }
}
