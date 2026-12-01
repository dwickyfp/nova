//! Table resolution through an Iceberg REST catalog (Polaris).
//!
//! Only the client talks to the catalog. It resolves a table name to the
//! table's current, immutable metadata file and binds a snapshot from it; the
//! plan then carries that metadata location, so the scheduler and executors
//! need no catalog access and every node reads the same table version.

use std::collections::HashMap;
use std::fmt;
use std::sync::Arc;

use datafusion::error::{DataFusionError, Result};
use iceberg::{Catalog, CatalogBuilder, TableIdent};
use iceberg_catalog_rest::{RestCatalog, RestCatalogBuilder};
use iceberg_storage_opendal::OpenDalStorageFactory;

use crate::planner::ice;
use crate::tokens::{CatalogTokens, TokenAuth};

/// How to reach a REST catalog. `credential` is `client_id:client_secret`;
/// it stays in this process and is never printed.
#[derive(Clone)]
pub struct RestCatalogConfig {
    pub uri: String,
    pub warehouse: String,
    pub credential: String,
    pub scope: String,
}

impl fmt::Debug for RestCatalogConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RestCatalogConfig")
            .field("uri", &self.uri)
            .field("warehouse", &self.warehouse)
            .field("scope", &self.scope)
            .finish_non_exhaustive()
    }
}

/// Connects to the catalog.
pub async fn connect(config: &RestCatalogConfig) -> Result<Arc<RestCatalog>> {
    connect_with(config, None, tokens_for(config)?).await
}

/// Connects to the catalog asking for vended, table-scoped storage
/// credentials on every table load.
pub async fn connect_vending(config: &RestCatalogConfig) -> Result<Arc<RestCatalog>> {
    connect_with(config, Some("vended-credentials"), tokens_for(config)?).await
}

/// Connects to the catalog with `tokens`, which the caller also uses for
/// its own requests and to drop a token the catalog rejected.
pub async fn connect_with_tokens(
    config: &RestCatalogConfig,
    tokens: Arc<CatalogTokens>,
) -> Result<Arc<RestCatalog>> {
    connect_with(config, None, tokens).await
}

fn tokens_for(config: &RestCatalogConfig) -> Result<Arc<CatalogTokens>> {
    CatalogTokens::new(config).map_err(ice)
}

async fn connect_with(
    config: &RestCatalogConfig,
    delegation: Option<&str>,
    tokens: Arc<CatalogTokens>,
) -> Result<Arc<RestCatalog>> {
    // Authentication goes through `tokens`, which refreshes before expiry;
    // the credential is therefore not passed as a catalog property.
    let mut props = HashMap::from([
        ("uri".to_string(), config.uri.clone()),
        ("warehouse".to_string(), config.warehouse.clone()),
    ]);
    if let Some(mode) = delegation {
        props.insert(
            "header.X-Iceberg-Access-Delegation".to_string(),
            mode.to_string(),
        );
    }
    let catalog = RestCatalogBuilder::default()
        .with_auth_manager(TokenAuth(tokens))
        .with_storage_factory(Arc::new(OpenDalStorageFactory::S3 {
            customized_credential_load: None,
        }))
        .load(config.warehouse.clone(), props)
        .await
        .map_err(ice)?;
    Ok(Arc::new(catalog))
}

/// The current metadata file of `table` (`namespace.name`).
pub async fn current_metadata_location(catalog: &dyn Catalog, table: &str) -> Result<String> {
    let ident = TableIdent::from_strs(table.split('.'))
        .map_err(|e| DataFusionError::Plan(format!("invalid table name '{table}': {e}")))?;
    let loaded = catalog.load_table(&ident).await.map_err(ice)?;
    loaded
        .metadata_location()
        .map(str::to_string)
        .ok_or_else(|| {
            DataFusionError::Plan(format!("catalog returned no metadata file for {table}"))
        })
}
