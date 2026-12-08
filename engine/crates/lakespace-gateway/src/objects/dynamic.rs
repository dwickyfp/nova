//! Durable claims and publication receipts for dynamic-table refresh.
use super::*;
use crate::dynamic_refresh::PreparedRefresh;
use lakespace_iceberg_write::producer::RefreshBase;

#[derive(Debug, Clone)]
pub struct Definition {
    pub creator: String,
    pub role: String,
    pub service_purpose: Option<String>,
    pub query: String,
    pub columns: serde_json::Value,
    pub target_template: serde_json::Value,
    pub sources: std::collections::BTreeMap<String, String>,
    pub lag_seconds: Option<i64>,
    pub requested_mode: String,
    pub chosen_mode: String,
    pub initialize: String,
}

pub(super) async fn reject_live_readers(
    tx: &Transaction<'_>,
    schema: &str,
    source: &str,
) -> Result<()> {
    let sql=format!("SELECT o.database_name,o.schema_name,o.object_name FROM {schema}.engine_dynamic_sources dep
        JOIN {schema}.engine_objects o ON o.object_id=dep.object_id WHERE dep.source_id=$1::text::uuid AND o.dropped_at IS NULL
        ORDER BY o.database_name,o.schema_name,o.object_name LIMIT 1");
    if let Some(row) = tx.query_opt(&sql, &[&source]).await.map_err(pg)? {
        let name = ObjectName::new(row.get(0), row.get(1), row.get(2));
        return Err(LakeSpaceError::new(
            ErrorCode::DependentObjects,
            format!("dynamic table {name} still reads this source"),
        ));
    }
    Ok(())
}

pub(super) async fn reserve_definition(
    tx: &Transaction<'_>,
    schema: &str,
    id: &str,
    definition: &Definition,
) -> Result<()> {
    let insert=format!("INSERT INTO {schema}.engine_dynamic_tables
        (object_id,creator,run_role,service_purpose,definition,output_columns,lifecycle,target_lag_seconds,
         requested_mode,chosen_mode,initialize,target_template)
        VALUES ($1::text::uuid,$2,$3,$4,$5,$6,'provisioning',$7,$8,$9,$10,$11)");
    tx.execute(
        &insert,
        &[
            &id,
            &definition.creator,
            &definition.role,
            &definition.service_purpose,
            &definition.query,
            &definition.columns,
            &definition.lag_seconds,
            &definition.requested_mode,
            &definition.chosen_mode,
            &definition.initialize,
            &definition.target_template,
        ],
    )
    .await
    .map_err(pg)?;
    for (written, source) in &definition.sources {
        let sql=format!("WITH bound AS (SELECT object_id FROM {schema}.engine_objects WHERE object_id=$3::text::uuid AND dropped_at IS NULL AND (kind='table' OR (kind='dynamic_table' AND NOT EXISTS
            (SELECT 1 FROM {schema}.engine_dynamic_tables d WHERE d.object_id=$3::text::uuid AND d.lifecycle='dropping'))) FOR SHARE)
            INSERT INTO {schema}.engine_dynamic_sources(object_id,written_name,source_id) SELECT $1::text::uuid,$2,bound.object_id FROM bound");
        if tx
            .execute(&sql, &[&id, &written, &source])
            .await
            .map_err(pg)?
            != 1
        {
            return Err(not_found("a bound dynamic table source"));
        }
    }
    Ok(())
}

pub struct RefreshClaim {
    pub id: String,
    pub object_id: String,
    pub revision: i64,
    pub fence: i64,
    pub owner: String,
    pub role: String,
    pub purpose: Option<String>,
    pub name: ObjectName,
}

pub struct RefreshDefinition {
    pub query: String,
    pub columns: serde_json::Value,
    pub sources: std::collections::BTreeMap<String, String>,
    pub requested: String,
}

pub struct UncertainRefresh {
    pub claim: RefreshClaim,
    pub target_name: ObjectName,
    pub target_uuid: String,
}

impl ObjectCatalog {
    fn refreshes(&self) -> String {
        format!("{}.engine_dynamic_refreshes", self.schema)
    }
    pub(super) fn dynamic_tables(&self) -> String {
        format!("{}.engine_dynamic_tables", self.schema)
    }

    pub async fn dynamic_status(
        &self,
        database: &str,
        name: Option<&ObjectName>,
    ) -> Result<Vec<lakespace_sql::plan::dynamic::DynamicStatus>> {
        let sql=format!("SELECT o.object_id::text,o.schema_name,o.object_name,d.lifecycle,d.suspended,d.requested_mode,d.chosen_mode,
            d.target_lag_seconds,d.visible_snapshot,CASE WHEN d.source_changed_at IS NULL AND d.visible_snapshot IS NULL THEN NULL WHEN d.source_changed_at IS NULL THEN 0 ELSE greatest(0,extract(epoch FROM clock_timestamp()-d.source_changed_at)::bigint) END,
            d.sla_breach_count,last.state,last.reason,last.refresh_mode FROM {definitions} d JOIN {objects} o ON o.object_id=d.object_id
            LEFT JOIN LATERAL (SELECT state,reason,refresh_mode FROM {runs} r WHERE r.object_id=d.object_id ORDER BY created_at DESC,run_id DESC LIMIT 1) last ON true
            WHERE o.database_name=$1 AND o.dropped_at IS NULL AND ($2::text IS NULL OR (o.schema_name=$2 AND o.object_name=$3)) ORDER BY o.schema_name,o.object_name",
            definitions=self.dynamic_tables(),objects=self.objects(),runs=self.refreshes());
        let client = self.client().await?;
        Ok(client
            .query(
                &sql,
                &[
                    &database,
                    &name.map(|n| n.schema.as_str()),
                    &name.map(|n| n.name.as_str()),
                ],
            )
            .await
            .map_err(pg)?
            .into_iter()
            .map(|r| lakespace_sql::plan::dynamic::DynamicStatus {
                id: r.get(0),
                name: datafusion::common::TableReference::full(
                    database,
                    r.get::<_, String>(1),
                    r.get::<_, String>(2),
                ),
                lifecycle: r.get(3),
                suspended: r.get(4),
                requested: r.get(5),
                chosen: r.get(6),
                target_lag: r.get(7),
                visible: r.get(8),
                effective_lag: r.get(9),
                breaches: r.get(10),
                last_state: r.get(11),
                last_reason: r.get(12),
                last_mode: r.get(13),
            })
            .collect())
    }

    pub async fn suspend_dynamic(&self, object: &Object, suspend: bool) -> Result<()> {
        let definitions = self.dynamic_tables();
        let objects = self.objects();
        let runs = self.refreshes();
        let change=format!("UPDATE {definitions} d SET suspended=$2,next_check_at=CASE WHEN NOT $2 AND target_lag_seconds IS NOT NULL THEN clock_timestamp() END
            FROM {objects} o WHERE o.object_id=$1::text::uuid AND d.object_id=o.object_id AND o.dropped_at IS NULL AND o.revision=$3 AND d.lifecycle IN ('provisioning','active')");
        let mut client = self.client().await?;
        let tx = client.transaction().await.map_err(pg)?;
        if tx
            .execute(&change, &[&object.id, &suspend, &object.revision])
            .await
            .map_err(pg)?
            != 1
        {
            return Err(conflict());
        }
        if suspend {
            let cancel = format!(
                "UPDATE {runs} SET state='cancelled',finished_at=clock_timestamp() WHERE object_id=$1::text::uuid AND state='pending' AND reason IN ('lag','downstream')"
            );
            tx.execute(&cancel, &[&object.id]).await.map_err(pg)?;
        }
        tx.commit().await.map_err(pg)
    }

    pub async fn reserve_dynamic_drop(&self, object: &Object) -> Result<Option<String>> {
        let schema = self.schema.clone();
        let object = object.clone();
        self.serializable(|tx| {
            let schema=schema.clone();
            let object=object.clone();
            Box::pin(async move {
                let objects=format!("{schema}.engine_objects");
                let current=locked_live(tx,&objects,&object.id).await?;
                if current.kind != Kind::DynamicTable || current.revision != object.revision {
                    return Err(conflict());
                }
                reject_live_readers(tx,&schema,&object.id).await?;
                let views=format!("SELECT 1 FROM {schema}.engine_view_dependencies dep
                    JOIN {objects} o ON o.object_id=dep.view_id
                    WHERE dep.source_id=$1::text::uuid AND o.dropped_at IS NULL LIMIT 1");
                if tx.query_opt(&views,&[&object.id]).await.map_err(pg)?.is_some() {
                    return Err(LakeSpaceError::new(ErrorCode::DependentObjects,"a view still reads this dynamic table"));
                }
                let runs=format!("{schema}.engine_dynamic_refreshes");
                let reserve=format!("UPDATE {schema}.engine_dynamic_tables d
                    SET lifecycle='dropping',suspended=true,next_check_at=NULL
                    WHERE object_id=$1::text::uuid AND NOT EXISTS (
                        SELECT 1 FROM {runs} r WHERE r.object_id=d.object_id AND r.state IN ('running','reconciling'))
                    RETURNING target_uuid::text");
                // A running refresh holds the table: the caller waits for it.
                let row=tx.query_opt(&reserve,&[&object.id]).await.map_err(pg)?.ok_or_else(super::refreshing)?;
                let cancel=format!("UPDATE {runs} SET state='cancelled',finished_at=clock_timestamp()
                    WHERE object_id=$1::text::uuid AND state='pending'");
                tx.execute(&cancel,&[&object.id]).await.map_err(pg)?;
                Ok(row.get(0))
            })
        }).await
    }

    /// Selects the proof written by the occurrence that published this
    /// snapshot. Nested reads name the historical source snapshot explicitly.
    pub async fn publication(
        &self,
        id: &str,
        target: &str,
        snapshot: Option<i64>,
        schema_id: i32,
    ) -> Result<(i64, Vec<crate::dynamic_refresh::SourceSnapshot>)> {
        let sql=format!("SELECT r.published_snapshot,r.source_snapshots FROM {definitions} d JOIN {runs} r ON d.object_id=r.object_id
            JOIN {objects} o ON o.object_id=d.object_id
            WHERE d.object_id=$1::text::uuid AND d.target_uuid=$2::text::uuid AND o.dropped_at IS NULL AND d.lifecycle='active'
            AND r.definition_revision=o.revision AND r.target_uuid=d.target_uuid AND r.state='succeeded'
            AND r.published_snapshot=COALESCE($3,d.visible_snapshot) AND r.target_schema_id=$4
            AND NOT EXISTS (SELECT 1 FROM {sources} dep WHERE dep.object_id=d.object_id AND NOT r.source_snapshots ? dep.source_id::text)
            AND NOT EXISTS (SELECT 1 FROM jsonb_object_keys(r.source_snapshots) k WHERE NOT EXISTS
            (SELECT 1 FROM {sources} dep WHERE dep.object_id=d.object_id AND dep.source_id::text=k))",
            definitions=self.dynamic_tables(),runs=self.refreshes(),objects=self.objects(),sources=format_args!("{}.engine_dynamic_sources",self.schema));
        let client = self.client().await?;
        let row = client
            .query_opt(&sql, &[&id, &target, &snapshot, &schema_id])
            .await
            .map_err(pg)?
            .ok_or_else(crate::dynamic_refresh::unverifiable)?;
        let records: std::collections::BTreeMap<String, crate::dynamic_refresh::SourceSnapshot> =
            serde_json::from_value(row.get(1))
                .map_err(|_| crate::dynamic_refresh::unverifiable())?;
        if records
            .iter()
            .any(|(id, r)| id != &r.object_id || r.policy_digest.is_empty())
        {
            return Err(crate::dynamic_refresh::unverifiable());
        }
        Ok((row.get(0), records.into_values().collect()))
    }

    /// Claim one abandoned reservation for another provisioning attempt. An
    /// unavailable catalog delays only this object's next turn.
    pub async fn next_provision(&self, database: &str) -> Result<Option<String>> {
        let definitions = self.dynamic_tables();
        let objects = self.objects();
        let sql = format!("WITH due AS (
            SELECT d.object_id FROM {definitions} d JOIN {objects} o USING(object_id)
            WHERE o.database_name=$1 AND o.dropped_at IS NULL AND d.lifecycle='provisioning'
              AND d.target_uuid IS NULL AND COALESCE(d.next_check_at,o.created_at)<=clock_timestamp()
            ORDER BY COALESCE(d.next_check_at,o.created_at),d.object_id LIMIT 1 FOR UPDATE OF d SKIP LOCKED)
            UPDATE {definitions} d SET next_check_at=clock_timestamp()+interval '30 seconds'
            FROM due WHERE d.object_id=due.object_id RETURNING d.object_id::text");
        let client = self.client().await?;
        Ok(client
            .query_opt(&sql, &[&database])
            .await
            .map_err(pg)?
            .map(|r| r.get(0)))
    }

    /// Serialize creation against competing gateways and DROP. A lost catalog
    /// response leaves the reservation for verification under the same marker.
    pub async fn provision_target<F, Fut>(&self, object: &Object, verify: F) -> Result<bool>
    where
        F: FnOnce(serde_json::Value) -> Fut,
        Fut: std::future::Future<Output = Result<String>>,
    {
        let definitions = self.dynamic_tables();
        let runs = self.refreshes();
        let mut client = self.client().await?;
        let tx = client.transaction().await.map_err(pg)?;
        let live = locked_live(&tx, &self.objects(), &object.id).await?;
        if live.revision != object.revision || live.kind != Kind::DynamicTable {
            return Err(conflict());
        }
        let sql = format!(
            "SELECT target_uuid::text, target_template, initialize FROM {definitions} WHERE object_id=$1::text::uuid AND lifecycle IN ('provisioning','active') FOR UPDATE"
        );
        let row = tx
            .query_opt(&sql, &[&object.id])
            .await
            .map_err(pg)?
            .ok_or_else(conflict)?;
        let provisioned = row.get::<_, Option<String>>(0).is_none();
        if provisioned {
            let uuid = verify(row.get(1)).await?;
            let attach=format!("UPDATE {definitions} SET target_uuid=$2::text::uuid,
                next_check_at=CASE WHEN target_lag_seconds IS NOT NULL THEN clock_timestamp()+GREATEST(1,LEAST(target_lag_seconds/2,60))*interval '1 second' END
                WHERE object_id=$1::text::uuid");
            tx.execute(&attach, &[&object.id, &uuid])
                .await
                .map_err(pg)?;
            if row.get::<_, &str>(2) == "on_create" {
                let enqueue=format!("INSERT INTO {runs}(run_id,object_id,definition_revision,reason,owner_principal,run_role,policy_revision,state)
                    SELECT gen_random_uuid(),object_id,$2,'create',creator,run_role,'awaiting admission','pending' FROM {definitions} WHERE object_id=$1::text::uuid");
                tx.execute(&enqueue, &[&object.id, &object.revision])
                    .await
                    .map_err(pg)?;
            }
        }
        tx.commit().await.map_err(pg)?;
        Ok(provisioned)
    }

    /// A retry of a request joins the outstanding occurrence. No replacement
    /// starts while a prior publication still needs reconciliation.
    pub async fn request_refresh(
        &self,
        object: &Object,
        actor: Option<&str>,
        reason: &str,
        policy_revision: &str,
    ) -> Result<String> {
        let mut client = self.client().await?;
        let tx = client.transaction().await.map_err(pg)?;
        let objects = self.objects();
        let locked = locked_live(&tx, &objects, &object.id).await?;
        if locked.revision != object.revision || locked.kind != Kind::DynamicTable {
            return Err(conflict());
        }
        let runs = self.refreshes();
        let definitions = self.dynamic_tables();
        let sql = format!(
            "SELECT run_id::text FROM {runs} WHERE object_id=$1::text::uuid AND state IN ('pending','running','reconciling')"
        );
        if let Some(row) = tx.query_opt(&sql, &[&object.id]).await.map_err(pg)? {
            tx.commit().await.map_err(pg)?;
            return Ok(row.get(0));
        }
        let id = uuid::Uuid::now_v7().to_string();
        let sql=format!("INSERT INTO {runs}(run_id,object_id,definition_revision,reason,requested_by,owner_principal,run_role,policy_revision,state)
           SELECT $1::text::uuid,object_id,$3,$4,$5,creator,run_role,$6,'pending'
           FROM {definitions} WHERE object_id=$2::text::uuid AND target_uuid IS NOT NULL AND lifecycle IN ('active','provisioning')");
        if tx
            .execute(
                &sql,
                &[
                    &id,
                    &object.id,
                    &object.revision,
                    &reason,
                    &actor,
                    &policy_revision,
                ],
            )
            .await
            .map_err(pg)?
            != 1
        {
            return Err(conflict());
        }
        tx.commit().await.map_err(pg)?;
        Ok(id)
    }

    pub async fn claim_refresh(
        &self,
        database: &str,
        lease_seconds: i32,
    ) -> Result<Option<RefreshClaim>> {
        let runs = self.refreshes();
        let objects = self.objects();
        let mut client = self.client().await?;
        let tx = client.transaction().await.map_err(pg)?;
        let sql=format!("UPDATE {runs} r SET state=CASE WHEN r.target_uuid IS NULL THEN 'pending' ELSE 'reconciling' END,lease_until=NULL
             FROM {objects} o WHERE o.object_id=r.object_id AND o.database_name=$1 AND state='running' AND lease_until<=clock_timestamp()");
        tx.execute(&sql, &[&database]).await.map_err(pg)?;
        let sql=format!("UPDATE {runs} r SET state='cancelled',finished_at=clock_timestamp() FROM {objects} o
            WHERE o.object_id=r.object_id AND o.database_name=$1 AND r.state='pending' AND (o.dropped_at IS NOT NULL OR o.revision<>r.definition_revision)");
        tx.execute(&sql, &[&database]).await.map_err(pg)?;
        let definitions = self.dynamic_tables();
        let waits = format!("{}.engine_dynamic_waits", self.schema);
        let sources = format!("{}.engine_dynamic_sources", self.schema);
        let unmet=format!("FROM {runs} child JOIN {objects} co ON co.object_id=child.object_id
            JOIN {sources} dep ON dep.object_id=child.object_id JOIN {definitions} p ON p.object_id=dep.source_id
            JOIN {objects} po ON po.object_id=p.object_id WHERE co.database_name=$1 AND child.state='pending' AND p.target_lag_seconds IS NULL
              AND NOT EXISTS(SELECT 1 FROM {waits} w WHERE w.run_id=child.run_id AND w.source_object_id=p.object_id)");
        let sql=format!("INSERT INTO {runs}(run_id,object_id,definition_revision,reason,owner_principal,run_role,policy_revision,state)
            SELECT gen_random_uuid(),need.object_id,need.revision,'downstream',need.creator,need.run_role,'awaiting admission','pending'
            FROM (SELECT DISTINCT p.object_id,po.revision,p.creator,p.run_role {unmet} AND NOT p.suspended AND po.dropped_at IS NULL
              AND p.target_uuid IS NOT NULL AND p.lifecycle IN ('active','provisioning')) need ORDER BY need.object_id ON CONFLICT DO NOTHING");
        tx.execute(&sql, &[&database]).await.map_err(pg)?;
        let sql=format!("INSERT INTO {waits}(run_id,source_object_id,source_run_id) SELECT DISTINCT child.run_id,p.object_id,up.run_id
            FROM {runs} child JOIN {objects} co ON co.object_id=child.object_id JOIN {sources} dep ON dep.object_id=child.object_id
            JOIN {definitions} p ON p.object_id=dep.source_id JOIN {runs} up ON up.object_id=p.object_id AND up.state IN ('pending','running','reconciling')
            WHERE co.database_name=$1 AND child.state='pending' AND p.target_lag_seconds IS NULL ON CONFLICT DO NOTHING");
        tx.execute(&sql, &[&database]).await.map_err(pg)?;
        let sql=format!("UPDATE {runs} child SET state='failed',error_code='UPSTREAM_UNAVAILABLE',finished_at=clock_timestamp()
            FROM {objects} co WHERE co.object_id=child.object_id AND co.database_name=$1 AND child.state='pending' AND (
                EXISTS(SELECT 1 FROM {waits} w JOIN {runs} up ON up.run_id=w.source_run_id WHERE w.run_id=child.run_id AND up.state IN ('cancelled','failed'))
                OR EXISTS(SELECT 1 FROM {sources} dep JOIN {definitions} p ON p.object_id=dep.source_id JOIN {objects} po ON po.object_id=p.object_id
                   WHERE dep.object_id=child.object_id AND p.target_lag_seconds IS NULL AND (p.suspended OR po.dropped_at IS NOT NULL OR p.lifecycle='dropping')))");
        tx.execute(&sql, &[&database]).await.map_err(pg)?;
        let sql=format!("WITH candidate AS (SELECT r.run_id,o.schema_name,o.object_name,d.service_purpose FROM {runs} r JOIN {objects} o ON o.object_id=r.object_id JOIN {definitions} d ON d.object_id=o.object_id
            WHERE o.database_name=$1 AND r.state='pending' AND (NOT d.suspended OR r.reason IN ('manual','create')) AND o.dropped_at IS NULL AND o.revision=r.definition_revision AND d.lifecycle IN ('provisioning','active')
            AND NOT EXISTS(SELECT 1 FROM {sources} dep JOIN {definitions} p ON p.object_id=dep.source_id WHERE dep.object_id=r.object_id AND p.target_lag_seconds IS NULL
              AND NOT EXISTS(SELECT 1 FROM {waits} w JOIN {runs} up ON up.run_id=w.source_run_id WHERE w.run_id=r.run_id AND w.source_object_id=p.object_id AND up.state IN ('succeeded','up_to_date')))
            ORDER BY r.created_at,r.run_id LIMIT 1 FOR UPDATE OF r SKIP LOCKED)
            UPDATE {runs} r SET state='running',fence=fence+1,started_at=clock_timestamp(),
                lease_until=clock_timestamp()+$2::integer*interval '1 second' FROM candidate c WHERE r.run_id=c.run_id
            RETURNING r.run_id::text,r.object_id::text,r.definition_revision,r.fence,r.owner_principal,r.run_role,c.schema_name,c.object_name,c.service_purpose");
        let row = tx
            .query_opt(&sql, &[&database, &lease_seconds])
            .await
            .map_err(pg)?;
        tx.commit().await.map_err(pg)?;
        Ok(row.map(|r| RefreshClaim {
            id: r.get(0),
            object_id: r.get(1),
            revision: r.get(2),
            fence: r.get(3),
            owner: r.get(4),
            role: r.get(5),
            name: ObjectName::new(database, r.get(6), r.get(7)),
            purpose: r.get(8),
        }))
    }

    pub async fn refresh_definition(&self, claim: &RefreshClaim) -> Result<RefreshDefinition> {
        let definitions = self.dynamic_tables();
        let sql=format!("SELECT d.definition,d.output_columns,dep.written_name,dep.source_id::text,d.requested_mode FROM {definitions} d JOIN {objects} o ON o.object_id=d.object_id
            LEFT JOIN {schema}.engine_dynamic_sources dep ON dep.object_id=d.object_id WHERE d.object_id=$1::text::uuid AND o.dropped_at IS NULL AND o.revision=$2",
            objects=self.objects(),schema=self.schema);
        let client = self.client().await?;
        let rows = client
            .query(&sql, &[&claim.object_id, &claim.revision])
            .await
            .map_err(pg)?;
        let first = rows.first().ok_or_else(conflict)?;
        let bound = rows
            .iter()
            .filter_map(|row| {
                row.get::<_, Option<String>>(2)
                    .map(|name| (name, row.get(3)))
            })
            .collect();
        Ok(RefreshDefinition {
            query: first.get(0),
            columns: first.get(1),
            sources: bound,
            requested: first.get(4),
        })
    }

    pub async fn schedule_refreshes(&self, database: &str) -> Result<u64> {
        let sql=format!("WITH due AS (SELECT d.object_id,d.creator,d.run_role,o.revision FROM {definitions} d JOIN {objects} o ON o.object_id=d.object_id
             WHERE o.database_name=$1 AND o.dropped_at IS NULL AND NOT d.suspended AND d.target_uuid IS NOT NULL AND d.next_check_at<=clock_timestamp()
             AND NOT EXISTS(SELECT 1 FROM {runs} r WHERE r.object_id=d.object_id AND r.state IN ('pending','running','reconciling'))
             ORDER BY d.next_check_at LIMIT 32 FOR UPDATE OF d SKIP LOCKED),
             moved AS (UPDATE {definitions} d SET next_check_at=clock_timestamp()+GREATEST(1,LEAST(target_lag_seconds/2,60))*interval '1 second' FROM due WHERE d.object_id=due.object_id)
             INSERT INTO {runs}(run_id,object_id,definition_revision,reason,owner_principal,run_role,policy_revision,state)
             SELECT gen_random_uuid(),object_id,revision,'lag',creator,run_role,'awaiting admission','pending' FROM due ON CONFLICT DO NOTHING",definitions=self.dynamic_tables(),objects=self.objects(),runs=self.refreshes());
        let client = self.client().await?;
        client.execute(&sql, &[&database]).await.map_err(pg)
    }

    pub async fn previous_inputs(
        &self,
        object_id: &str,
    ) -> Result<Option<std::collections::BTreeMap<String, crate::dynamic_refresh::SourceSnapshot>>>
    {
        let sql=format!("SELECT r.source_snapshots FROM {runs} r JOIN {definitions} d ON d.object_id=r.object_id AND r.published_snapshot=d.visible_snapshot
            WHERE r.object_id=$1::text::uuid AND r.state='succeeded' AND r.target_uuid=d.target_uuid",runs=self.refreshes(),definitions=self.dynamic_tables());
        let client = self.client().await?;
        client
            .query_opt(&sql, &[&object_id])
            .await
            .map_err(pg)?
            .map(|r| serde_json::from_value(r.get(0)).map_err(|_| unreadable()))
            .transpose()
    }

    pub async fn observe_change(&self, claim: &RefreshClaim, source_ms: i64) -> Result<()> {
        let sql=format!("{held} UPDATE {definitions} d SET source_changed_at=least(d.source_changed_at,greatest(o.created_at,to_timestamp($3::bigint / 1000.0)))
            FROM held,{runs} r,{objects} o WHERE r.run_id=held.run_id AND r.lease_until>clock_timestamp() AND d.object_id=r.object_id AND o.object_id=d.object_id",held=self.lock_refresh(),runs=self.refreshes(),definitions=self.dynamic_tables(),objects=self.objects());
        let client = self.client().await?;
        if client
            .execute(&sql, &[&claim.id, &claim.fence, &source_ms])
            .await
            .map_err(pg)?
            != 1
        {
            return Err(conflict());
        }
        Ok(())
    }

    pub async fn skip_unchanged(
        &self,
        claim: &RefreshClaim,
        prepared: &PreparedRefresh,
    ) -> Result<bool> {
        let runs = self.refreshes();
        let stamps = serde_json::to_value(&prepared.sources).map_err(|_| unreadable())?;
        let sql=format!("{held} UPDATE {runs} r SET state='up_to_date',source_snapshots=$3,policy_revision=$4,finished_at=clock_timestamp(),lease_until=NULL
            FROM held,{definitions} d WHERE r.run_id=held.run_id AND r.lease_until>clock_timestamp() AND d.object_id=r.object_id AND r.reason IN ('lag','downstream')
            AND EXISTS(SELECT 1 FROM {runs} prior WHERE prior.object_id=r.object_id AND prior.state='succeeded' AND prior.definition_revision=r.definition_revision
              AND prior.published_snapshot=d.visible_snapshot AND prior.target_uuid=d.target_uuid AND prior.source_snapshots=$3 AND prior.policy_revision=$4)",
            held=self.lock_refresh(),definitions=self.dynamic_tables());
        let client = self.client().await?;
        Ok(client
            .execute(
                &sql,
                &[&claim.id, &claim.fence, &stamps, &prepared.context.2],
            )
            .await
            .map_err(pg)?
            == 1)
    }

    fn lock_refresh(&self) -> String {
        format!(
            "WITH held AS MATERIALIZED (SELECT run_id FROM {} WHERE run_id=$1::text::uuid AND fence=$2 AND state='running' FOR UPDATE SKIP LOCKED)",
            self.refreshes()
        )
    }

    pub async fn renew_refresh(&self, claim: &RefreshClaim, lease_seconds: i32) -> Result<bool> {
        let sql = format!(
            "{} UPDATE {} r SET lease_until=clock_timestamp()+$3::integer*interval '1 second'
            FROM held WHERE r.run_id=held.run_id AND r.lease_until>clock_timestamp()",
            self.lock_refresh(),
            self.refreshes()
        );
        let client = self.client().await?;
        Ok(client
            .execute(&sql, &[&claim.id, &claim.fence, &lease_seconds])
            .await
            .map_err(pg)?
            == 1)
    }

    /// A writer may already have dispatched once its expected parent was saved.
    pub async fn fail_refresh(&self, claim: &RefreshClaim, code: ErrorCode) -> Result<bool> {
        let sql=format!("{} UPDATE {} r SET state=CASE WHEN r.target_uuid IS NULL THEN 'failed' ELSE 'reconciling' END,
            lease_until=NULL,error_code=$3,finished_at=CASE WHEN r.target_uuid IS NULL THEN clock_timestamp() END
            FROM held WHERE r.run_id=held.run_id AND r.lease_until>clock_timestamp()",self.lock_refresh(),self.refreshes());
        let client = self.client().await?;
        Ok(client
            .execute(&sql, &[&claim.id, &claim.fence, &code.as_str()])
            .await
            .map_err(pg)?
            == 1)
    }

    /// Persist the exact read vector before the writer can publish any files.
    pub async fn prepare_refresh_write(
        &self,
        claim: &RefreshClaim,
        prepared: &PreparedRefresh,
        base: &RefreshBase,
        mode: lakespace_iceberg_write::actions::RefreshWrite,
    ) -> Result<()> {
        let (actor, role, revision) = &prepared.context;
        if actor != &claim.owner || role != &claim.role {
            return Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                "the refresh principal or role changed",
            ));
        }
        let snapshots = serde_json::to_value(&prepared.sources).map_err(|_| unreadable())?;
        let sql=format!("{held} UPDATE {runs} r SET source_snapshots=$3,target_uuid=$4::text::uuid,expected_snapshot=$5,target_schema_id=$6,policy_revision=$7,refresh_mode=$8
            FROM held,{definitions} d,{objects} o WHERE r.run_id=held.run_id AND r.lease_until>clock_timestamp() AND r.target_uuid IS NULL
              AND d.object_id=r.object_id AND o.object_id=r.object_id AND o.revision=r.definition_revision AND o.dropped_at IS NULL
              AND d.target_uuid=$4::text::uuid AND d.visible_snapshot IS NOT DISTINCT FROM $5 AND d.lifecycle IN ('active','provisioning')",
            held=self.lock_refresh(),runs=self.refreshes(),definitions=self.dynamic_tables(),objects=self.objects());
        let client = self.client().await?;
        if client
            .execute(
                &sql,
                &[
                    &claim.id,
                    &claim.fence,
                    &snapshots,
                    &base.table_uuid,
                    &base.snapshot_id,
                    &base.schema_id,
                    revision,
                    &match mode {
                        lakespace_iceberg_write::actions::RefreshWrite::Append => "incremental",
                        lakespace_iceberg_write::actions::RefreshWrite::Overwrite => "full",
                    },
                ],
            )
            .await
            .map_err(pg)?
            != 1
        {
            return Err(conflict());
        }
        Ok(())
    }

    pub async fn uncertain_refreshes(
        &self,
        database: &str,
        limit: i64,
    ) -> Result<Vec<UncertainRefresh>> {
        let sql = format!(
            "SELECT r.run_id::text,r.object_id::text,r.definition_revision,r.fence,
                r.owner_principal,r.run_role,r.target_uuid::text,o.schema_name,o.object_name
            FROM {runs} r JOIN {objects} o ON o.object_id=r.object_id
            WHERE o.database_name=$1 AND r.state='reconciling'
            ORDER BY r.started_at,r.run_id LIMIT $2",
            runs = self.refreshes(),
            objects = self.objects()
        );
        let client = self.client().await?;
        Ok(client
            .query(&sql, &[&database, &limit])
            .await
            .map_err(pg)?
            .into_iter()
            .map(|row| UncertainRefresh {
                claim: RefreshClaim {
                    id: row.get(0),
                    object_id: row.get(1),
                    revision: row.get(2),
                    fence: row.get(3),
                    owner: row.get(4),
                    role: row.get(5),
                    name: ObjectName::new(database, row.get(7), row.get(8)),
                    purpose: None,
                },
                target_uuid: row.get(6),
                target_name: ObjectName::new(database, row.get(7), row.get(8)),
            })
            .collect())
    }

    /// Only a terminal writer record can close an uncertain occurrence.
    pub async fn resolve_refresh(
        &self,
        run: &UncertainRefresh,
        writer: &lakespace_iceberg_write::txn::Coordinator,
    ) -> Result<bool> {
        use lakespace_iceberg_write::intent::TxnState;
        let name = format!("{}.{}", run.target_name.schema, run.target_name.name);
        let occurrence = uuid::Uuid::parse_str(&run.claim.id).map_err(|_| unreadable())?;
        let report = lakespace_iceberg_write::actions::reconcile_refresh(
            writer,
            &name,
            &run.target_uuid,
            occurrence,
        )
        .await
        .map_err(|_| {
            LakeSpaceError::new(
                ErrorCode::StorageUnavailable,
                "the refresh writer receipt could not be verified",
            )
        })?;
        match report.state {
            TxnState::Done | TxnState::Committed => {
                self.publish(
                    &run.claim,
                    &report.txn_id,
                    report.snapshot_id.ok_or_else(conflict)?,
                    true,
                )
                .await?;
                Ok(true)
            }
            TxnState::Aborted => {
                let sql=format!("UPDATE {} SET state='failed',write_txn_id=$3,finished_at=clock_timestamp(),error_code=COALESCE(error_code,'WRITER_ABORTED')
                    WHERE run_id=$1::text::uuid AND fence=$2 AND state='reconciling' AND target_uuid=$4::text::uuid",self.refreshes());
                let client = self.client().await?;
                Ok(client
                    .execute(
                        &sql,
                        &[
                            &run.claim.id,
                            &run.claim.fence,
                            &report.txn_id,
                            &run.target_uuid,
                        ],
                    )
                    .await
                    .map_err(pg)?
                    == 1)
            }
            TxnState::Open | TxnState::Committing | TxnState::Unknown => Ok(false),
        }
    }

    /// Record the writer's verified snapshot and expose it in one PG commit.
    pub async fn publish_refresh(
        &self,
        claim: &RefreshClaim,
        txn: &str,
        snapshot: i64,
    ) -> Result<()> {
        self.publish(claim, txn, snapshot, false).await
    }

    async fn publish(
        &self,
        claim: &RefreshClaim,
        txn: &str,
        snapshot: i64,
        reconciled: bool,
    ) -> Result<()> {
        let (runs, definitions, objects) =
            (self.refreshes(), self.dynamic_tables(), self.objects());
        let mut client = self.client().await?;
        let tx = client.transaction().await.map_err(pg)?;
        let row = locked_live(&tx, &objects, &claim.object_id).await?;
        if row.revision != claim.revision {
            return Err(conflict());
        }
        let sql=format!("SELECT state,fence,lease_until>clock_timestamp() AS live,target_uuid::text,expected_snapshot,write_txn_id,published_snapshot
            FROM {runs} WHERE run_id=$1::text::uuid AND object_id=$2::text::uuid AND source_snapshots IS NOT NULL FOR UPDATE");
        let row = tx
            .query_opt(&sql, &[&claim.id, &claim.object_id])
            .await
            .map_err(pg)?
            .ok_or_else(conflict)?;
        if row.get::<_, &str>("state") == "succeeded" {
            if row.get::<_, Option<&str>>("write_txn_id") == Some(txn)
                && row.get::<_, Option<i64>>("published_snapshot") == Some(snapshot)
            {
                tx.commit().await.map_err(pg)?;
                return Ok(());
            }
            return Err(conflict());
        }
        let required_state = if reconciled { "reconciling" } else { "running" };
        if row.get::<_, &str>("state") != required_state
            || row.get::<_, i64>("fence") != claim.fence
            || (!reconciled && row.get::<_, Option<bool>>("live") != Some(true))
        {
            return Err(conflict());
        }
        let target = row.get::<_, String>("target_uuid");
        let expected = row.get::<_, Option<i64>>("expected_snapshot");
        let sql=format!("UPDATE {definitions} SET lifecycle='active',visible_snapshot=$2,published_at=clock_timestamp(),
            sla_breach_count=sla_breach_count+CASE WHEN clock_timestamp()-source_changed_at > target_lag_seconds*interval '1 second' THEN 1 ELSE 0 END,source_changed_at=NULL
            WHERE object_id=$1::text::uuid AND target_uuid=$3::text::uuid AND visible_snapshot IS NOT DISTINCT FROM $4");
        if tx
            .execute(&sql, &[&claim.object_id, &snapshot, &target, &expected])
            .await
            .map_err(pg)?
            != 1
        {
            return Err(conflict());
        }
        let sql=format!("UPDATE {runs} SET state='succeeded',write_txn_id=$2,published_snapshot=$3,lease_until=NULL,finished_at=clock_timestamp()
            WHERE run_id=$1::text::uuid AND fence=$4 AND state=$5 AND (state='reconciling' OR lease_until>clock_timestamp())");
        if tx
            .execute(
                &sql,
                &[&claim.id, &txn, &snapshot, &claim.fence, &required_state],
            )
            .await
            .map_err(pg)?
            != 1
        {
            return Err(conflict());
        }
        tx.execute(&format!("UPDATE {} SET n=n+1", self.clock()), &[])
            .await
            .map_err(pg)?;
        tx.commit().await.map_err(pg)
    }
}
