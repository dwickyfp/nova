//! Sources come from the physical bindings selected in this statement. External
//! Iceberg UUIDs live in a separate namespace from LakeSpace object IDs.
use std::cell::RefCell;
use std::collections::BTreeSet;

use lakespace_sql::error::Result;

pub(crate) use lakespace_sql::plan::travel::LineageEndpoint as Endpoint;

tokio::task_local! {
    pub(crate) static SOURCES: RefCell<BTreeSet<Endpoint>>;
}

pub(crate) fn read(source: Endpoint) {
    let _ = SOURCES.try_with(|sources| sources.borrow_mut().insert(source));
}

pub(crate) fn sources() -> BTreeSet<Endpoint> {
    SOURCES.try_with(|s| s.borrow().clone()).unwrap_or_default()
}

/// Save the physical binding as intent before dispatch. A successful terminal
/// query record publishes it, including an interrupted commit later verified.
pub(crate) async fn bind(target: &str, kind: &str) -> Result<()> {
    let Ok((journal, query_id)) =
        crate::merge_receipt::STATEMENT.try_with(|(journal, id, _)| (journal.clone(), *id))
    else {
        return Ok(());
    };
    if journal.has_records() {
        journal
            .bind_lineage(query_id, target, kind, &sources())
            .await?;
    }
    Ok(())
}

pub(crate) async fn new_target(operation: &str) -> Result<uuid::Uuid> {
    let id = uuid::Uuid::now_v7();
    bind(&id.to_string(), operation).await?;
    Ok(id)
}

pub(crate) type Edge = (Endpoint, bool, String, String, Option<String>);

pub(crate) const ACTION: &str = "CatalogLineage";

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    object_id: Option<uuid::Uuid>,
    name: Option<[String; 3]>,
    #[serde(default)]
    historical_endpoints: BTreeSet<uuid::Uuid>,
}

pub(crate) async fn lookup(
    session: &lakespace_sql::plan::LakeSpaceSession,
    journal: &crate::coordinator::Coordinator,
    body: &[u8],
) -> std::result::Result<serde_json::Value, tonic::Status> {
    use std::collections::BTreeMap;
    let bad = || tonic::Status::invalid_argument("invalid catalog lineage request");
    if body.len() > 65536 {
        return Err(bad());
    }
    let request: Request = serde_json::from_slice(body).map_err(|_| bad())?;
    if request.object_id.is_some() == request.name.is_some()
        || request.historical_endpoints.len() > 400
    {
        return Err(bad());
    }
    let tables = session
        .readable_tables_with_schema(crate::flight::listing_schema)
        .await
        .map_err(|e| crate::status::status(&e))?;
    let mut visible = BTreeMap::new();
    let mut anchor = None;
    for table in tables {
        let Some(value) = table.columns.metadata().get("lakespace.lineage_endpoint") else {
            continue;
        };
        let key: Endpoint = serde_json::from_str(value)
            .map_err(|_| tonic::Status::internal("invalid catalog identity"))?;
        let parts = [table.database, table.schema, table.name];
        let matches = request.name.as_ref() == Some(&parts)
            || request
                .object_id
                .is_some_and(|id| key == Endpoint::engine(&id.to_string()));
        if matches {
            anchor = Some(key.clone());
        }
        if visible.insert(key, parts).is_some() {
            return Err(tonic::Status::failed_precondition(
                "ambiguous catalog identity",
            ));
        }
    }
    for (id, name) in session
        .readable_stage_ids()
        .await
        .map_err(|e| crate::status::status(&e))?
    {
        let parts = [
            name.catalog().unwrap_or_default().to_owned(),
            name.schema().unwrap_or_default().to_owned(),
            name.table().to_owned(),
        ];
        let matches = request
            .object_id
            .is_some_and(|asked| asked.to_string() == id)
            || request.name.as_ref() == Some(&parts);
        let key = Endpoint::Stage { object_id: id };
        if matches && anchor.replace(key.clone()).is_some() {
            return Err(tonic::Status::failed_precondition(
                "ambiguous catalog identity",
            ));
        }
        visible.insert(key, parts);
    }
    let Some(anchor) = anchor else {
        return Ok(serde_json::json!({"found": false}));
    };
    let name = &visible[&anchor];
    let history: Vec<_> = request
        .historical_endpoints
        .into_iter()
        .filter_map(|id| {
            visible
                .get(&Endpoint::engine(&id.to_string()))
                .map(|parts| serde_json::json!({"id":id,"name":parts}))
        })
        .collect();
    let keys: Vec<_> = visible.keys().collect();
    let rows = journal
        .lineage(&anchor, &keys)
        .await
        .map_err(|e| crate::status::status(&e))?;
    let mut edges = vec![];
    for (key, upstream, kind, at, approved) in rows {
        if let Some(parts) = visible.get(&key) {
            let mapping = approved.and_then(|id| {
                visible
                    .get(&Endpoint::engine(&id))
                    .map(|name| serde_json::json!({"object_id":id,"name":name}))
            });
            edges.push(serde_json::json!({"mapping":mapping,"endpoint":key,"name":parts,"upstream":upstream,"statement_kind":kind,"last_seen_at":at}));
        }
    }
    Ok(serde_json::json!({"anchor":anchor,"name":name,"edges":edges,"history":history}))
}
