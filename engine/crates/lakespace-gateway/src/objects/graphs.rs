//! Task graph validation and occurrence snapshots in the engine catalog.
use super::*;
use std::collections::{BTreeMap, BTreeSet};

pub(super) fn invalid(message: impl Into<String>) -> LakeSpaceError {
    LakeSpaceError::new(ErrorCode::InvalidProperty, message)
}

pub(super) fn check_trigger(
    after: &[String],
    finalizer: Option<&str>,
    scheduled: bool,
    conditioned: bool,
) -> Result<()> {
    if finalizer.is_some() && (!after.is_empty() || scheduled) {
        return Err(invalid("a finalizer has neither AFTER nor SCHEDULE"));
    }
    if !after.is_empty() && scheduled {
        return Err(invalid("a child task has no schedule"));
    }
    if after.is_empty() && finalizer.is_none() && !scheduled && !conditioned {
        return Err(invalid("a root task needs SCHEDULE or WHEN"));
    }
    Ok(())
}

struct Node {
    name: String,
    parents: Vec<String>,
    finalizer: Option<String>,
}

impl Node {
    fn dependencies(&self) -> impl Iterator<Item = &String> {
        self.parents.iter().chain(self.finalizer.iter())
    }
}

pub(super) async fn validate(
    tx: &Transaction<'_>,
    objects: &str,
    tasks: &str,
    id: &str,
) -> Result<()> {
    let sql = format!("WITH RECURSIVE live AS NOT MATERIALIZED (
        SELECT t.task_id, t.after_ids, t.finalizer_of, o.database_name, o.owner_role, o.object_name
        FROM {tasks} t JOIN {objects} o ON o.object_id=t.task_id WHERE o.dropped_at IS NULL
    ), component(id) AS (
        SELECT $1::text::uuid UNION
        SELECT n.task_id FROM component c JOIN live node ON node.task_id=c.id JOIN live n
          ON n.after_ids @> ARRAY[c.id] OR node.after_ids @> ARRAY[n.task_id]
          OR n.finalizer_of=c.id OR node.finalizer_of=n.task_id
    ) SELECT task_id::text, after_ids::text[], finalizer_of::text, database_name, owner_role, object_name
      FROM component JOIN live ON task_id=id ORDER BY task_id");
    let rows = tx.query(&sql, &[&id]).await.map_err(pg)?;
    let first = rows.first().ok_or_else(|| not_found("task"))?;
    let database = first.get::<_, &str>("database_name");
    let owner = first.get::<_, Option<&str>>("owner_role");
    let mut nodes = BTreeMap::new();
    for row in &rows {
        if row.get::<_, &str>("database_name") != database
            || row.get::<_, Option<&str>>("owner_role") != owner
        {
            return Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                "a task graph needs one database and owner role",
            ));
        }
        nodes.insert(
            row.get::<_, String>("task_id"),
            Node {
                name: row.get("object_name"),
                parents: row.get("after_ids"),
                finalizer: row.get("finalizer_of"),
            },
        );
    }
    topology(&nodes)
}

fn topology(nodes: &BTreeMap<String, Node>) -> Result<()> {
    let mut remaining = BTreeMap::new();
    let mut children = BTreeMap::<&str, Vec<&str>>::new();
    let mut ready = Vec::new();
    let mut finalizers = 0;
    for (id, node) in nodes {
        let count = node.dependencies().count();
        remaining.insert(id.as_str(), count);
        if count == 0 {
            ready.push(id.as_str());
        }
        if node.finalizer.is_some() {
            finalizers += 1;
        }
        for dep in node.dependencies() {
            let parent = nodes
                .get(dep)
                .ok_or_else(|| not_found("task predecessor"))?;
            if parent.finalizer.is_some() {
                return Err(invalid("a finalizer cannot be a predecessor"));
            }
            if node.finalizer.is_some() && !parent.parents.is_empty() {
                return Err(invalid("FINALIZER_OF names a root task"));
            }
            children.entry(dep.as_str()).or_default().push(id);
        }
    }
    let roots = ready.len();
    while let Some(id) = ready.pop() {
        remaining.remove(id);
        for child in children.get(id).into_iter().flatten() {
            let count = remaining.get_mut(child).ok_or_else(unreadable)?;
            *count -= 1;
            if *count == 0 {
                ready.push(child);
            }
        }
    }
    if let Some(&start) = remaining.keys().next() {
        let mut seen = BTreeSet::new();
        let mut path = Vec::new();
        let mut at = start;
        loop {
            path.push(nodes[at].name.as_str());
            if !seen.insert(at) {
                break;
            }
            at = nodes[at]
                .dependencies()
                .find(|p| remaining.contains_key(p.as_str()))
                .ok_or_else(unreadable)?;
        }
        return Err(invalid(format!("task graph cycle: {}", path.join(" -> "))));
    }
    if roots != 1 {
        return Err(invalid("a task graph must have one root"));
    }
    if finalizers > 1 {
        return Err(invalid("a task graph has at most one finalizer"));
    }
    Ok(())
}

impl ObjectCatalog {
    /// Snapshot the reachable definitions and join dependencies while the root
    /// admission is still uncommitted. A replacement cannot add a new child to
    /// an in-flight occurrence or silently substitute a newer body.
    pub(super) async fn snapshot_children(&self, tx: &Transaction<'_>, run: &str) -> Result<()> {
        let (tasks, objects, runs) = (self.tasks(), self.objects(), self.runs());
        let sql=format!("WITH RECURSIVE root AS (
            SELECT * FROM {runs} WHERE run_id=$1::text::uuid AND state='pending'
        ), members(id) AS (
            SELECT task_id FROM root UNION
            SELECT t.task_id FROM members m JOIN {tasks} t
              ON t.after_ids @> ARRAY[m.id] OR t.finalizer_of=m.id
            JOIN {objects} o ON o.object_id=t.task_id AND o.dropped_at IS NULL
        ) INSERT INTO {runs}(run_id,task_id,task_revision,scheduled_at,owner_principal,run_role,
                             trigger,state,graph_root_id,graph_run_id,required_tasks,is_finalizer,run_as_requester)
        SELECT gen_random_uuid(),t.task_id,t.revision,root.scheduled_at,
               CASE WHEN root.run_as_requester THEN root.owner_principal ELSE t.owner_principal END,
               CASE WHEN root.run_as_requester THEN root.run_role ELSE t.run_role END,
               'graph','pending',root.task_id,root.run_id,
               CASE WHEN t.finalizer_of IS NULL THEN t.after_ids
                    ELSE ARRAY(SELECT id FROM members WHERE id<>t.task_id ORDER BY id) END,
               t.finalizer_of IS NOT NULL, root.run_as_requester
        FROM root CROSS JOIN members JOIN {tasks} t ON t.task_id=members.id
        WHERE t.task_id<>root.task_id");
        tx.execute(&sql, &[&run]).await.map_err(pg)?;
        Ok(())
    }

    pub(super) async fn skip_blocked_children(
        &self,
        tx: &Transaction<'_>,
        database: &str,
    ) -> Result<()> {
        let (runs, objects) = (self.runs(), self.objects());
        let sql = format!("UPDATE {runs} r SET state='skipped', finished_at=clock_timestamp(),reason='predecessor'
            FROM {objects} o WHERE o.object_id=r.task_id AND o.database_name=$1
              AND r.trigger='graph' AND r.state='pending' AND EXISTS (
                SELECT 1 FROM {runs} p WHERE p.graph_run_id=r.graph_run_id AND p.task_id=ANY(r.required_tasks)
                  AND p.state NOT IN ('pending','running','succeeded') AND
                  (NOT r.is_finalizer OR p.state<>'skipped' OR p.task_id=r.graph_root_id))");
        tx.execute(&sql, &[&database]).await.map_err(pg)?;
        Ok(())
    }
}
