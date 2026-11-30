//! Iceberg tables read through the catalog (Polaris) with vended,
//! table-scoped storage credentials.
//!
//! The gateway connects as one read-only catalog principal and holds no
//! storage key: each table load returns short-lived credentials for that
//! table's location only (`nova_iceberg::StorageProfile::vended`). A query
//! binds the table's current snapshot when it is planned, so every query
//! sees the latest commit and every node of one query reads the same
//! snapshot, with the table's current columns. A table whose columns changed
//! since the gateway started (an ALTER, even before any new commit) is
//! refused with `NOVA_PERMISSION_DENIED` rather than read with columns its
//! grants were not compiled for. [`IcebergHistory`] serves `AT` and `BEFORE`.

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

use datafusion::common::TableReference;
use iceberg::{Catalog, TableIdent};
use nova_sql::error::{ErrorCode, NovaError, Result as NovaResult};
use nova_sql::plan::engine_error;
use nova_sql::plan::travel::{TimeTravel, TravelPoint};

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
            // Its grants (row filter, masks) were compiled against the
            // columns at start: refused, never read under new names.
            return Err(DataFusionError::External(Box::new(
                NovaError::new(
                    ErrorCode::PermissionDenied,
                    format!(
                        "the access policy for table {} cannot be applied",
                        self.ident
                    ),
                )
                .with_hint(
                    "the table's columns changed since the gateway started; it serves the \
                     table again after a restart",
                ),
            )));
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

/// Time travel on Iceberg tables (`AT`, `BEFORE`; grammar/query.md §2.1).
///
/// A point resolves against the table's own metadata: a snapshot ID must
/// still be in it, and an instant picks the last snapshot-log entry at or
/// before it (strictly before it for `BEFORE`). `BEFORE (SNAPSHOT => n)`
/// reads `n`'s parent. A point the metadata no longer holds is
/// `NOVA_SNAPSHOT_EXPIRED`: a newer snapshot is never read instead. Other
/// tables have no history.
#[derive(Debug, Default)]
pub struct IcebergHistory;

#[async_trait]
impl TimeTravel for IcebergHistory {
    async fn at(
        &self,
        table: &TableReference,
        provider: Arc<dyn TableProvider>,
        point: TravelPoint,
        before: bool,
    ) -> NovaResult<Arc<dyn TableProvider>> {
        let any: &dyn std::any::Any = provider.as_ref();
        let Some(iceberg) = any.downcast_ref::<IcebergTable>() else {
            return Err(NovaError::new(
                ErrorCode::FeatureUnsupported,
                format!("table {table} has no history to travel in"),
            ));
        };
        iceberg.at(point, before).await
    }
}

fn expired() -> NovaError {
    NovaError::new(
        ErrorCode::SnapshotExpired,
        "the table no longer holds that point in its history",
    )
    .with_hint("travel to a later point, within the table's retention")
}

impl IcebergTable {
    /// The table as of `point`, pinned to that snapshot.
    async fn at(&self, point: TravelPoint, before: bool) -> NovaResult<Arc<dyn TableProvider>> {
        let ident = TableIdent::from_strs(self.ident.split('.'))
            .map_err(|_| NovaError::new(ErrorCode::ObjectNotFound, "no such table"))?;
        let loaded = self
            .source
            .catalog
            .load_table(&ident)
            .await
            // The catalog's error may name storage locations: not quoted.
            .map_err(|_| {
                NovaError::new(
                    ErrorCode::StorageUnavailable,
                    "the table's history cannot be read from the catalog",
                )
            })?;
        let md = loaded.metadata();
        let snapshot = match point {
            TravelPoint::Snapshot(id) => {
                let s = md.snapshot_by_id(id).ok_or_else(expired)?;
                if before {
                    s.parent_snapshot_id().ok_or_else(expired)?
                } else {
                    id
                }
            }
            TravelPoint::Instant(ms) => md
                .history()
                .iter()
                .filter(|e| {
                    if before {
                        e.timestamp_ms() < ms
                    } else {
                        e.timestamp_ms() <= ms
                    }
                })
                .max_by_key(|e| e.timestamp_ms())
                .map(|e| e.snapshot_id)
                .ok_or_else(expired)?,
        };
        if md.snapshot_by_id(snapshot).is_none() {
            return Err(expired());
        }
        let location = loaded
            .metadata_location()
            .ok_or_else(|| NovaError::new(ErrorCode::StorageUnavailable, "no table metadata"))?;
        let bound = NovaIcebergTableProvider::bind(
            &self.source.profiles,
            PROFILE,
            &self.ident,
            location,
            &BindOptions {
                snapshot_id: Some(snapshot),
                ..BindOptions::default()
            },
        )
        .await
        .map_err(engine_error)?;
        // Grants were compiled against the table's columns at start.
        if bound.schema() != self.schema {
            return Err(NovaError::new(
                ErrorCode::FeatureUnsupported,
                "that snapshot has other columns than the table the gateway serves",
            ));
        }
        Ok(Arc::new(bound))
    }
}
