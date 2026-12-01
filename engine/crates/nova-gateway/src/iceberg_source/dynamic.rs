use super::*;
use crate::dynamic_refresh::unverifiable;
use nova_iceberg_write::producer::DYNAMIC_OBJECT;
use nova_sql::plan::materialized::{PublishedTable, SourceAccess};

impl IcebergSource {
    async fn published(
        &self,
        namespace: &str,
        name: &str,
        loaded: &iceberg::table::Table,
        id: &str,
    ) -> NovaResult<Arc<dyn TableProvider>> {
        let catalog = &self.writer.as_ref().ok_or_else(unverifiable)?.objects;
        let clock = catalog.change_counter().await?;
        let target = catalog
            .get(&ObjectName::new(&self.database, namespace, name))
            .await?
            .filter(|o| o.kind == Kind::DynamicTable && o.id == id)
            .ok_or_else(unverifiable)?;
        let uuid = loaded.metadata().uuid().to_string();
        let (snapshot, mut pending) = catalog.publication(&target.id, &uuid, None).await?;
        let location = loaded.metadata_location().ok_or_else(unverifiable)?;
        let pinned = self
            .bind_at(
                &format!("{namespace}.{name}"),
                location,
                &BindOptions {
                    snapshot_id: Some(snapshot),
                    ..Default::default()
                },
            )
            .await
            .map_err(|_| unverifiable())?;
        if pinned.binding().table_uuid != uuid || pinned.binding().snapshot_id != snapshot {
            return Err(unverifiable());
        }
        let mut sources = vec![];
        let mut seen = BTreeSet::new();
        while let Some(stamp) = pending.pop() {
            if !seen.insert((
                stamp.object_id.clone(),
                stamp.snapshot_id,
                stamp.policy_digest.clone(),
            )) {
                continue;
            }
            let object = catalog
                .by_id(&stamp.object_id)
                .await?
                .filter(|o| o.dropped_at.is_none() && o.name.database == self.database)
                .ok_or_else(unverifiable)?;
            let current = self
                .load(&object.name.schema, &object.name.name)
                .await
                .map_err(|_| unverifiable())?
                .ok_or_else(unverifiable)?;
            let metadata = current.metadata();
            if metadata.uuid().to_string() != stamp.table_uuid
                || metadata.current_schema_id() != stamp.schema_id
            {
                return Err(unverifiable());
            }
            match object.kind {
                Kind::DynamicTable
                    if metadata.properties().get(DYNAMIC_OBJECT) == Some(&object.id) =>
                {
                    let nested = stamp.snapshot_id.ok_or_else(unverifiable)?;
                    let (_, dependencies) = catalog
                        .publication(&object.id, &stamp.table_uuid, Some(nested))
                        .await?;
                    pending.extend(dependencies);
                }
                Kind::Table
                    if object.table_uuid.as_deref() == Some(stamp.table_uuid.as_str())
                        && !metadata.properties().contains_key(DYNAMIC_OBJECT) => {}
                _ => return Err(unverifiable()),
            }
            let schema = iceberg::arrow::schema_to_arrow_schema(metadata.current_schema())
                .map_err(|_| unverifiable())?;
            let name =
                TableReference::full(object.name.database, object.name.schema, object.name.name);
            self.readable
                .see(&name.to_string(), &Arc::new(schema.clone()));
            sources.push(SourceAccess {
                name,
                schema: Arc::new(schema),
                digest: stamp.policy_digest,
                dynamic: object.kind == Kind::DynamicTable,
            });
        }
        if clock != catalog.change_counter().await? {
            return Err(unverifiable());
        }
        self.readable.see(
            &format!("{}.{namespace}.{name}", self.database),
            &pinned.schema(),
        );
        Ok(Arc::new(PublishedTable::new(Arc::new(pinned), sources)))
    }
}
