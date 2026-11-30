//! Iceberg tables read through the catalog (Polaris) with vended,
//! table-scoped storage credentials.
//!
//! The gateway connects as one read-only catalog principal and holds no
//! storage key: each table load returns short-lived credentials for that
//! table's location only (`nova_iceberg::StorageProfile::vended`). A query
//! binds the table's current snapshot when it is planned, so every query
//! sees the latest commit and every node of one query reads the same
//! snapshot. A table whose columns changed since the gateway started fails
//! the query rather than being read with columns its grants were not
//! compiled for.

use std::fmt;
use std::sync::Arc;

use arrow::datatypes::SchemaRef;
use async_trait::async_trait;
use datafusion::catalog::{Session, TableProvider};
use datafusion::error::{DataFusionError, Result};
use datafusion::logical_expr::{Expr, TableProviderFilterPushDown, TableType};
use datafusion::physical_plan::ExecutionPlan;
use iceberg_catalog_rest::RestCatalog;
use nova_iceberg::catalog::{self, RestCatalogConfig};
use nova_iceberg::{BindOptions, NovaIcebergTableProvider, StorageProfile, StorageProfiles};

use crate::config::IcebergConfig;

/// The storage profile name Iceberg tables are read with.
pub const PROFILE: &str = "lake";

/// The catalog connection and storage profiles shared by every session.
pub struct IcebergSource {
    catalog: Arc<RestCatalog>,
    pub profiles: Arc<StorageProfiles>,
}

impl IcebergSource {
    /// Connects to the catalog. The error never quotes the credential.
    pub async fn connect(config: &IcebergConfig) -> Result<Self, String> {
        let rest = RestCatalogConfig {
            uri: config.uri.clone(),
            warehouse: config.warehouse.clone(),
            credential: config.credential.clone(),
            scope: config.scope.clone(),
        };
        let catalog = catalog::connect(&rest)
            .await
            .map_err(|_| "the iceberg catalog cannot be reached or refused the credential")?;
        let mut profile = StorageProfile::vended(config.lake_root.clone(), rest);
        for (k, v) in &config.storage {
            profile = profile.with_private_prop(k.clone(), v.clone());
        }
        Ok(IcebergSource {
            catalog,
            profiles: Arc::new(StorageProfiles::new().with_profile(PROFILE, profile)),
        })
    }

    async fn bind(&self, ident: &str, options: &BindOptions) -> Result<NovaIcebergTableProvider> {
        NovaIcebergTableProvider::bind_from_catalog(
            self.catalog.as_ref(),
            &self.profiles,
            PROFILE,
            ident,
            options,
        )
        .await
    }
}

/// One Iceberg table; each scan binds its current snapshot.
pub struct IcebergTable {
    source: Arc<IcebergSource>,
    ident: String,
    /// The columns at gateway start, which grants were compiled against.
    schema: SchemaRef,
    /// Answers filter pushdown, which depends only on the columns.
    probe: NovaIcebergTableProvider,
}

impl fmt::Debug for IcebergTable {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("IcebergTable")
            .field("ident", &self.ident)
            .finish_non_exhaustive()
    }
}

impl IcebergTable {
    pub async fn open(source: Arc<IcebergSource>, ident: &str) -> Result<Self> {
        let probe = source.bind(ident, &BindOptions::default()).await?;
        Ok(IcebergTable {
            schema: probe.schema(),
            source,
            ident: ident.to_owned(),
            probe,
        })
    }
}

#[async_trait]
impl TableProvider for IcebergTable {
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
        limit: Option<usize>,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        let options = BindOptions {
            target_partitions: state.config().target_partitions() as u32,
            ..BindOptions::default()
        };
        let current = self.source.bind(&self.ident, &options).await?;
        if current.schema() != self.schema {
            return Err(DataFusionError::Plan(
                "the table's columns changed since the gateway started; it serves the \
                 table again after a restart"
                    .into(),
            ));
        }
        current.scan(state, projection, filters, limit).await
    }

    fn supports_filters_pushdown(
        &self,
        filters: &[&Expr],
    ) -> Result<Vec<TableProviderFilterPushDown>> {
        self.probe.supports_filters_pushdown(filters)
    }
}
