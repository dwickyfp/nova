use std::sync::Arc;
use ballista::prelude::SessionConfigExt;
// Type-level probe: compiles only when every crate agrees on one DataFusion/Arrow major.
pub fn ballista_config_into_df_ctx() -> datafusion::prelude::SessionContext {
    datafusion::prelude::SessionContext::new_with_config(datafusion::prelude::SessionConfig::new_with_ballista())
}
pub fn iceberg_schema_is_df_arrow(s: &iceberg::spec::Schema) -> datafusion::arrow::datatypes::Schema {
    iceberg::arrow::schema_to_arrow_schema(s).unwrap()
}
pub fn iceberg_provider_is_df_provider(p: iceberg_datafusion::IcebergStaticTableProvider) -> Arc<dyn datafusion::catalog::TableProvider> {
    Arc::new(p)
}
fn main() { let _ = ballista_config_into_df_ctx(); let _ = Arc::new(0); }
