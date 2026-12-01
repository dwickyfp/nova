use super::*;
use crate::dynamic_refresh::unverifiable;
use nova_iceberg_write::producer::DYNAMIC_OBJECT;
use nova_sql::plan::materialized::{PublishedTable, SourceAccess};

impl IcebergSource {
    pub(super) async fn published(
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

impl IcebergDdl {
    async fn refresh_bindings(
        &self,
        names: &BTreeMap<String, TableReference>,
    ) -> NovaResult<(
        BTreeMap<String, String>,
        BTreeMap<TableReference, crate::dynamic_refresh::BoundSource>,
    )> {
        let mut ids = BTreeMap::new();
        let mut expected = BTreeMap::new();
        for (written, name) in names {
            let (writer, ident) = self.writer(name)?;
            let (object, uuid) = match writer.objects.get(&object_name(name)).await? {
                Some(o) if o.kind == Kind::DynamicTable => {
                    let target = writer
                        .coordinator
                        .load(&ident)
                        .await
                        .map_err(|_| unverifiable())?;
                    if target.metadata().properties().get(DYNAMIC_OBJECT) != Some(&o.id) {
                        return Err(unverifiable());
                    }
                    (o, target.metadata().uuid().to_string())
                }
                _ => {
                    let o = record(writer, name, &ident).await?;
                    let uuid = o.table_uuid.clone().ok_or_else(unverifiable)?;
                    (o, uuid)
                }
            };
            ids.insert(written.clone(), object.id.clone());
            expected.insert(
                name.clone(),
                crate::dynamic_refresh::BoundSource {
                    object_id: object.id,
                    table_uuid: uuid,
                    dynamic: object.kind == Kind::DynamicTable,
                },
            );
        }
        Ok((ids, expected))
    }

    pub(super) async fn reserve_dynamic(
        &self,
        target: &TableReference,
        session: &nova_sql::plan::NovaSession,
        new: nova_sql::plan::dynamic::DynamicDefinition,
        if_absent: bool,
    ) -> NovaResult<()> {
        let (writer, ident) = self.writer(target)?;
        if let Some(existing) = writer.objects.get(&object_name(target)).await? {
            if if_absent && existing.kind == Kind::DynamicTable {
                return Ok(());
            }
            return Err(NovaError::new(
                ErrorCode::ObjectExists,
                format!("{target} already exists"),
            ));
        }
        if writer
            .catalog
            .table_exists(&ident)
            .await
            .map_err(|_| unavailable("check the dynamic table name"))?
        {
            return Err(NovaError::new(
                ErrorCode::ObjectExists,
                format!("{target} already exists"),
            ));
        }
        let (sources, expected) = self.refresh_bindings(&new.sources).await?;
        crate::dynamic_refresh::prepare(session, &new.query, &expected).await?;
        let mut physical = creation(writer, &ident, ident.name(), &new.table)?;
        let columns=serde_json::Value::Array(new.table.columns.iter().map(|c|serde_json::json!({"name":c.name,"type":c.data_type.to_string(),"nullable":c.nullable})).collect());
        let initialize = new.initialize.clone();
        let object = writer
            .objects
            .create(&NewObject {
                name: object_name(target),
                kind: NewKind::DynamicTable(Box::new(nova_objects::dynamic::Definition {
                    creator: new.owner,
                    role: new.role.clone(),
                    service_purpose: new.purpose,
                    query: new.query,
                    columns,
                    sources,
                    lag_seconds: new.lag,
                    requested_mode: new.mode,
                    chosen_mode: "full".into(),
                    initialize: new.initialize,
                })),
                owner_role: Some(new.role.clone()),
                comment: new.table.comment,
                retention_days: retention(new.table.retention_days),
                created_at: None,
            })
            .await?;
        physical.location = Some(format!(
            "{}/{}/dynamic-{}",
            writer.lake_root.trim_end_matches('/'),
            ident.namespace().join("/"),
            object.id
        ));
        physical
            .properties
            .insert(DYNAMIC_OBJECT.into(), object.id.clone());
        let loaded = match writer
            .catalog
            .create_table(ident.namespace(), physical)
            .await
        {
            Ok(t) => t,
            Err(_) => writer
                .catalog
                .load_table(&ident)
                .await
                .map_err(|_| unavailable("verify the reserved dynamic table"))?,
        };
        if loaded.metadata().properties().get(DYNAMIC_OBJECT) != Some(&object.id) {
            return Err(unverifiable());
        }
        writer
            .objects
            .attach_dynamic_target(&object, &loaded.metadata().uuid().to_string())
            .await?;
        writer.grant_on_create(&object.id, Some(&new.role)).await;
        if initialize == "on_create" {
            writer
                .objects
                .request_refresh(&object, None, "create", &session.refresh_context()?.2)
                .await?;
        }
        Ok(())
    }

    pub(crate) async fn write_refresh(
        &self,
        session: &nova_sql::plan::NovaSession,
        claim: &nova_objects::dynamic::RefreshClaim,
    ) -> NovaResult<()> {
        let name = &claim.name;
        let target = TableReference::full(
            name.database.clone(),
            name.schema.clone(),
            name.name.clone(),
        );
        session.authorize_refresh_owner(&target).await?;
        let (writer, ident) = self.writer(&target)?;
        let (query, columns, bindings) = writer.objects.refresh_definition(claim).await?;
        let mut current = BTreeMap::new();
        for (written, id) in &bindings {
            let o = writer
                .objects
                .by_id(id)
                .await?
                .filter(|o| o.dropped_at.is_none())
                .ok_or_else(unverifiable)?;
            current.insert(
                written.clone(),
                TableReference::full(o.name.database, o.name.schema, o.name.name),
            );
        }
        let (actual, expected) = self.refresh_bindings(&current).await?;
        if actual != bindings {
            return Err(unverifiable());
        }
        let query =
            nova_sql::plan::tasks::render_statement(&query, &current.into_iter().collect())?;
        let prepared = crate::dynamic_refresh::prepare(session, &query, &expected).await?;
        let table = writer
            .coordinator
            .load(&ident)
            .await
            .map_err(|_| unavailable("load the refresh target"))?;
        if table.metadata().properties().get(DYNAMIC_OBJECT) != Some(&claim.object_id) {
            return Err(unverifiable());
        }
        let base = nova_iceberg_write::producer::RefreshBase {
            table_uuid: table.metadata().uuid().to_string(),
            schema_id: table.metadata().current_schema_id(),
            snapshot_id: table.metadata().current_snapshot_id(),
        };
        let output = Arc::new(
            iceberg::arrow::schema_to_arrow_schema(table.metadata().current_schema())
                .map_err(|_| unverifiable())?,
        );
        if output.fields().len() != prepared.plan.schema().fields().len()
            || columns.as_array().map(Vec::len) != Some(output.fields().len())
            || output
                .fields()
                .iter()
                .zip(prepared.plan.schema().fields())
                .any(|(target, value)| target.data_type() != value.data_type())
        {
            return Err(NovaError::new(
                ErrorCode::TypeMismatch,
                "the dynamic table query no longer produces its declared schema",
            ));
        }
        if writer.objects.skip_unchanged(claim, &prepared).await? {
            return Ok(());
        }
        let previous = writer
            .objects
            .previous_inputs(&claim.object_id)
            .await?
            .unwrap_or_default();
        let mut oldest = None;
        for (name, source) in &expected {
            let stamp = prepared
                .sources
                .get(&source.object_id)
                .ok_or_else(unverifiable)?;
            let prior = previous.get(&source.object_id).and_then(|s| s.snapshot_id);
            if stamp.snapshot_id == prior {
                continue;
            }
            let (_, id) = self.writer(name)?;
            let input = writer
                .coordinator
                .load(&id)
                .await
                .map_err(|_| unavailable("read the refresh source watermark"))?;
            let metadata = input.metadata();
            if metadata.uuid().to_string() != stamp.table_uuid {
                return Err(unverifiable());
            }
            let mut cursor = stamp.snapshot_id;
            while let Some(id) = cursor.filter(|id| Some(*id) != prior) {
                let Some(snapshot) = metadata.snapshot_by_id(id) else {
                    // Expired ancestry leaves the first observed change as an upper bound.
                    break;
                };
                oldest = Some(oldest.map_or(snapshot.timestamp_ms(), |t: i64| {
                    t.min(snapshot.timestamp_ms())
                }));
                cursor = snapshot.parent_snapshot_id();
            }
        }
        if let Some(ms) = oldest {
            writer.objects.observe_change(claim, ms).await?;
        }
        writer
            .objects
            .prepare_refresh_write(claim, &prepared, &base)
            .await?;
        let ctx = prepared.context;
        let stream = session
            .context()
            .execute_logical_plan(prepared.plan)
            .await
            .map_err(engine_error)?
            .execute_stream()
            .await
            .map_err(engine_error)?;
        let rows = stream.map(|batch| {
            let err = || {
                iceberg::Error::new(
                    iceberg::ErrorKind::DataInvalid,
                    "the refresh input or its authorization changed",
                )
            };
            if session.refresh_context().map_err(|_| err())? != ctx {
                return Err(err());
            }
            let batch = batch.map_err(|_| err())?;
            arrow::record_batch::RecordBatch::try_new(output.clone(), batch.columns().to_vec())
                .map_err(|_| err())
        });
        let occurrence = uuid::Uuid::parse_str(&claim.id).map_err(|_| unverifiable())?;
        let report = nova_iceberg_write::actions::refresh_overwrite(
            &writer.coordinator,
            &format!("{}.{}", ident.namespace().join("."), ident.name()),
            base,
            occurrence,
            rows,
        )
        .await
        .map_err(|e| write_failed(&e))?;
        if session.refresh_context()? != ctx {
            return Err(unverifiable());
        }
        if !matches!(
            report.state,
            nova_iceberg_write::intent::TxnState::Done
                | nova_iceberg_write::intent::TxnState::Committed
        ) {
            return Err(unavailable("verify the refresh commit"));
        }
        writer
            .objects
            .publish_refresh(
                claim,
                &report.txn_id,
                report.snapshot_id.ok_or_else(unverifiable)?,
            )
            .await
    }
    pub(crate) async fn reconcile_dynamic(
        &self,
        store: &ObjectCatalog,
        run: &nova_objects::dynamic::UncertainRefresh,
    ) -> NovaResult<bool> {
        let n = &run.target_name;
        let (writer, _) = self.writer(&TableReference::full(
            n.database.clone(),
            n.schema.clone(),
            n.name.clone(),
        ))?;
        store.resolve_refresh(run, &writer.coordinator).await
    }
}
