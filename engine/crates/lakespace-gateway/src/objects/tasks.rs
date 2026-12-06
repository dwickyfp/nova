//! Durable task definitions and occurrences in the engine catalog.
use super::*;
use chrono::{DateTime, Utc};
use datafusion::common::TableReference;
use lakespace_sql::ast::Connective;
use lakespace_sql::plan::schedule::{Cron, Schedule, WHEN_ONLY_EVERY};
use lakespace_sql::plan::tasks::{
    ManualRun, NewTask, Overlap, TaskChange, TaskKind, TaskRun as RecordedRun, TaskState,
    TaskStatus, schedule_text,
};
use std::collections::BTreeMap;

struct ScheduleFields<'a> {
    kind: Option<&'static str>,
    every: Option<i64>,
    expression: Option<&'a str>,
    zone: Option<&'a str>,
}

impl<'a> From<Option<&'a Schedule>> for ScheduleFields<'a> {
    fn from(schedule: Option<&'a Schedule>) -> Self {
        let (kind, every, expression, zone) = match schedule {
            None => (None, None, None, None),
            Some(Schedule::Every(d)) => (Some("every"), Some(d.as_secs() as i64), None, None),
            Some(Schedule::Cron(c)) => (
                Some("cron"),
                None,
                Some(c.expression.as_str()),
                Some(c.zone_name()),
            ),
        };
        Self {
            kind,
            every,
            expression,
            zone,
        }
    }
}

fn schedule(row: &Row) -> Result<Option<Schedule>> {
    match row.get::<_, Option<&str>>("schedule_kind") {
        None => Ok(None),
        Some("every") => {
            let seconds: i64 = row.get("every_seconds");
            Ok(Some(Schedule::every(Duration::from_secs(
                seconds.try_into().map_err(|_| unreadable())?,
            ))?))
        }
        Some("cron") => Ok(Some(Schedule::Cron(Cron::parse(
            row.get("cron_expression"),
            row.get("cron_timezone"),
        )?))),
        _ => Err(unreadable()),
    }
}

pub(super) async fn insert_definition(
    tx: &Transaction<'_>,
    objects: &str,
    tasks: &str,
    id: &str,
    task: &NewTask,
) -> Result<()> {
    graphs::check_trigger(
        &task.after,
        task.finalizer_of.as_deref(),
        task.schedule.is_some(),
        !task.when_streams.is_empty(),
    )?;
    let bindings = serde_json::to_value(&task.bindings).map_err(|_| unreadable())?;
    for source in task
        .when_streams
        .iter()
        .chain(task.bindings.values())
        .chain(task.after.iter())
        .chain(task.finalizer_of.iter())
    {
        if tx
            .query_opt(&format!("SELECT 1 FROM {objects} WHERE object_id=$1::text::uuid AND dropped_at IS NULL FOR SHARE"), &[source])
            .await
            .map_err(pg)?
            .is_none()
        {
            return Err(not_found("an object bound by the task"));
        }
    }
    let schedule = ScheduleFields::from(task.schedule.as_ref());
    let joins: Vec<_> = task
        .when_connectives
        .iter()
        .map(|op| match op {
            Connective::And => "and",
            Connective::Or => "or",
        })
        .collect();
    let sql = format!("INSERT INTO {tasks} AS existing
        (task_id, owner_principal, run_role, body, body_bindings, schedule_kind, every_seconds, cron_expression, cron_timezone,
         when_stream_ids, when_connectives, overlap, retries, timeout_seconds, service_purpose, state, after_ids, finalizer_of)
        VALUES ($1::text::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10::text[]::uuid[],$11,$12,$13,$14,$15,'suspended',$16::text[]::uuid[],$17::text::uuid)
        ON CONFLICT (task_id) DO UPDATE SET owner_principal=EXCLUDED.owner_principal,run_role=EXCLUDED.run_role,
          body=EXCLUDED.body, body_bindings=EXCLUDED.body_bindings,schedule_kind=EXCLUDED.schedule_kind,every_seconds=EXCLUDED.every_seconds,
          cron_expression=EXCLUDED.cron_expression,cron_timezone=EXCLUDED.cron_timezone,when_stream_ids=EXCLUDED.when_stream_ids,
          when_connectives=EXCLUDED.when_connectives,overlap=EXCLUDED.overlap,retries=EXCLUDED.retries,timeout_seconds=EXCLUDED.timeout_seconds,
          after_ids=EXCLUDED.after_ids,finalizer_of=EXCLUDED.finalizer_of,service_purpose=EXCLUDED.service_purpose,state='suspended',next_run_at=NULL,revision=existing.revision+1");
    tx.execute(
        &sql,
        &[
            &id,
            &task.owner_principal,
            &task.run_role,
            &task.body,
            &bindings,
            &schedule.kind,
            &schedule.every,
            &schedule.expression,
            &schedule.zone,
            &task.when_streams,
            &joins,
            &task.overlap.as_str().to_ascii_lowercase(),
            &(task.retries as i32),
            &task.timeout.map(|d| d.as_secs() as i64),
            &task.service_purpose,
            &task.after,
            &task.finalizer_of,
        ],
    )
    .await
    .map_err(pg)?;
    graphs::validate(tx, objects, tasks, id).await
}

impl ObjectCatalog {
    pub(super) fn tasks(&self) -> String {
        format!("{}.engine_tasks", self.schema)
    }
    pub(super) fn runs(&self) -> String {
        format!("{}.engine_task_runs", self.schema)
    }

    /// The live tasks of `database`, or its pipes with [`TaskKind::Pipe`];
    /// only `name` when given.
    pub async fn task_status(
        &self,
        database: &str,
        name: Option<&ObjectName>,
        kind: TaskKind,
    ) -> Result<Vec<TaskStatus>> {
        let sql = format!(
            "SELECT t.*, o.object_id::text AS id, o.object_name, o.schema_name, o.owner_role, o.comment, o.created_at,
                    last.state AS last_state, last.scheduled_at AS last_at,
                    (SELECT max(scheduled_at) FROM {runs} WHERE task_id=t.task_id AND trigger='schedule') AS last_scheduled_at,
                    (WITH RECURSIVE ancestors(id) AS (
                        SELECT t.task_id UNION SELECT parent.id FROM ancestors a
                        JOIN {tasks} n ON n.task_id=a.id
                        CROSS JOIN LATERAL unnest(array_remove(n.after_ids || ARRAY[n.finalizer_of], NULL)) parent(id)
                    ) SELECT n.state FROM ancestors a JOIN {tasks} n ON n.task_id=a.id
                      WHERE cardinality(n.after_ids)=0 AND n.finalizer_of IS NULL) AS root_state,
                    (SELECT string_agg(format('%I.%I.%I', p.database_name,p.schema_name,p.object_name), ', ' ORDER BY b.pos)
                     FROM unnest(t.after_ids) WITH ORDINALITY b(id,pos) JOIN {objects} p ON p.object_id=b.id) AS predecessors,
                    (SELECT format('%I.%I.%I',p.database_name,p.schema_name,p.object_name) FROM {objects} p WHERE p.object_id=t.finalizer_of) AS finalizer_name,
                    ARRAY(SELECT CASE WHEN s.dropped_at IS NULL THEN quote_ident(s.database_name)||'.'||quote_ident(s.schema_name)||'.'||quote_ident(s.object_name) END
                    FROM unnest(t.when_stream_ids) WITH ORDINALITY b(id, pos) LEFT JOIN {objects} s ON s.object_id=b.id ORDER BY b.pos) AS stream_names
             FROM {tasks} t JOIN {objects} o ON t.task_id=o.object_id
             LEFT JOIN LATERAL (SELECT state, scheduled_at FROM {runs} WHERE task_id=t.task_id ORDER BY scheduled_at DESC,run_id DESC LIMIT 1) last ON true
             WHERE o.dropped_at IS NULL AND o.kind=$4 AND o.database_name=$1 AND ($2::text IS NULL OR (o.schema_name=$2 AND o.object_name=$3))
             ORDER BY o.schema_name,o.object_name",
            tasks = self.tasks(),
            objects = self.objects(),
            runs = self.runs()
        );
        let rows = self
            .client
            .lock()
            .await
            .query(
                &sql,
                &[
                    &database,
                    &name.map(|n| &n.schema),
                    &name.map(|n| &n.name),
                    &match kind {
                        TaskKind::Task => Kind::Task,
                        TaskKind::Pipe => Kind::Pipe,
                    }
                    .as_str(),
                ],
            )
            .await
            .map_err(pg)?;
        rows.iter()
            .map(|row| {
                let streams: Vec<Option<String>> = row.get("stream_names");
                let joins: Vec<String> = row.get("when_connectives");
                let condition = if streams.is_empty() {
                    None
                } else {
                    let mut result = String::new();
                    for (i, s) in streams.iter().enumerate() {
                        if i > 0 {
                            result.push_str(if joins[i - 1] == "and" {
                                " AND "
                            } else {
                                " OR "
                            });
                        }
                        result.push_str("STREAM ");
                        result.push_str(s.as_deref().unwrap_or("<dropped>"));
                        result.push_str(" HAS DATA");
                    }
                    Some(result)
                };
                let body: Vec<String> = row.get("body");
                Ok(TaskStatus {
                    id: row.get("id"),
                    name: TableReference::full(
                        database,
                        row.get::<_, &str>("schema_name"),
                        row.get::<_, &str>("object_name"),
                    ),
                    owner_role: row.get("owner_role"),
                    owner_principal: row.get("owner_principal"),
                    run_role: row.get("run_role"),
                    state: match row.get("root_state") {
                        "started" => TaskState::Started,
                        "suspended" => TaskState::Suspended,
                        _ => return Err(unreadable()),
                    },
                    schedule: schedule(row)?.as_ref().map(schedule_text),
                    condition,
                    after: row.get("predecessors"),
                    finalizer_of: row.get("finalizer_name"),
                    overlap: Overlap::parse(row.get("overlap")).ok_or_else(unreadable)?,
                    retries: row.get::<_, i32>("retries") as u32,
                    timeout_seconds: row
                        .get::<_, Option<i64>>("timeout_seconds")
                        .map(|v| v as u64),
                    definition: if body.len() == 1 {
                        body[0].clone()
                    } else {
                        format!("BEGIN {}; END", body.join("; "))
                    },
                    comment: row.get("comment"),
                    created_at: Some(row.get("created_at")),
                    next_run_at: row.get("next_run_at"),
                    last_run_state: row.get("last_state"),
                    last_run_at: row.get("last_at"),
                    last_scheduled_at: row.get("last_scheduled_at"),
                })
            })
            .collect()
    }

    /// The newest `limit` runs of the live tasks (or pipes) of `database`
    /// whose object IDs are `ids`, newest first.
    pub async fn task_runs(
        &self,
        database: &str,
        ids: &[String],
        kind: TaskKind,
        limit: usize,
    ) -> Result<Vec<RecordedRun>> {
        if ids.is_empty() || limit == 0 {
            return Ok(vec![]);
        }
        let sql = format!(
            "SELECT r.run_id::text AS run_id, o.schema_name, o.object_name, r.trigger, r.state,
                    r.owner_principal, r.run_role, r.requested_by, r.scheduled_at, r.started_at,
                    r.finished_at, r.attempt, r.failed_statement, r.error_code, r.reason
             FROM {runs} r JOIN {objects} o ON o.object_id=r.task_id
             WHERE o.dropped_at IS NULL AND o.kind=$2 AND o.database_name=$1
               AND r.task_id = ANY($3::text[]::uuid[])
             ORDER BY r.scheduled_at DESC, r.run_id DESC
             LIMIT $4",
            runs = self.runs(),
            objects = self.objects()
        );
        let ids: Vec<String> = ids.to_vec();
        let limit = i64::try_from(limit).unwrap_or(i64::MAX);
        let rows = self
            .client
            .lock()
            .await
            .query(
                &sql,
                &[
                    &database,
                    &match kind {
                        TaskKind::Task => Kind::Task,
                        TaskKind::Pipe => Kind::Pipe,
                    }
                    .as_str(),
                    &ids,
                    &limit,
                ],
            )
            .await
            .map_err(pg)?;
        Ok(rows
            .iter()
            .map(|row| RecordedRun {
                run_id: row.get("run_id"),
                name: TableReference::full(
                    database,
                    row.get::<_, &str>("schema_name"),
                    row.get::<_, &str>("object_name"),
                ),
                kind,
                trigger: row.get("trigger"),
                state: row.get("state"),
                run_as_user: row.get("owner_principal"),
                run_as_role: row.get("run_role"),
                requested_by: row.get("requested_by"),
                scheduled_at: row.get("scheduled_at"),
                started_at: row.get("started_at"),
                finished_at: row.get("finished_at"),
                attempt: u32::try_from(row.get::<_, i32>("attempt")).unwrap_or(0),
                failed_statement: row
                    .get::<_, Option<i32>>("failed_statement")
                    .and_then(|n| u32::try_from(n).ok()),
                error_code: row.get("error_code"),
                reason: row.get("reason"),
            })
            .collect())
    }

    pub async fn replace_task(&self, old: &Object, new: &NewTask) -> Result<Object> {
        let (objects, tasks, runs) = (self.objects(), self.tasks(), self.runs());
        self.serializable(|tx| {
            let (objects, tasks, runs) = (objects.clone(), tasks.clone(), runs.clone());
            let old = old.clone();
            let new = new.clone();
            Box::pin(async move {
                check_object(tx, &objects, &old).await?;
                cancel_pending(tx, &runs, &old.id).await?;
                insert_definition(tx, &objects, &tasks, &old.id, &new).await?;
                let sql = format!("UPDATE {objects} SET revision=revision+1,altered_at=now(),comment=$2 WHERE object_id=$1::text::uuid RETURNING {COLUMNS}");
                let row = tx
                    .query_one(&sql, &[&old.id, &new.comment])
                    .await
                    .map_err(pg)?;
                read(&row)
            })
        })
        .await
    }

    pub async fn drop_task(&self, old: &Object) -> Result<()> {
        let (objects, runs, tasks) = (self.objects(), self.runs(), self.tasks());
        self.serializable(|tx| {
            let (objects, runs, old, tasks) = (objects.clone(), runs.clone(), old.clone(), tasks.clone());
            Box::pin(async move {
                check_object(tx, &objects, &old).await?;
                let sql = format!("SELECT 1 FROM {tasks} t JOIN {objects} o ON o.object_id=t.task_id WHERE o.dropped_at IS NULL AND (after_ids @> ARRAY[$1::text::uuid] OR finalizer_of=$1::text::uuid) LIMIT 1");
                if tx.query_opt(&sql,&[&old.id]).await.map_err(pg)?.is_some() { return Err(graphs::invalid("drop dependent tasks first")); }
                retire(tx, &objects, &runs, &old.id).await
            })
        })
        .await
    }

    pub async fn alter_task(&self, old: &Object, change: &TaskChange) -> Result<()> {
        let (objects, tasks, runs) = (self.objects(), self.tasks(), self.runs());
        self.serializable(|tx| {
            let (objects, tasks, runs, old, change) = (
                objects.clone(),
                tasks.clone(),
                runs.clone(),
                old.clone(),
                change.clone(),
            );
            Box::pin(async move {
                check_object(tx, &objects, &old).await?;
                let id = &old.id;
                let sql = format!("SELECT *, after_ids::text[] AS predecessors, finalizer_of::text AS finalizer, cardinality(when_stream_ids) AS conditions, clock_timestamp() AS db_now FROM {tasks} WHERE task_id=$1::text::uuid FOR UPDATE");
                let row = tx.query_one(&sql, &[id]).await.map_err(pg)?;
                let mut started: bool = row.get::<_, &str>("state") == "started";
                let mut next: Option<SystemTime> = row.get("next_run_at");
                let mut timing = schedule(&row)?;
                let mut reset = false;
                let mut resume_after: Option<SystemTime> = None;
                let mut comment = old.comment;
                let mut overlap: String = row.get("overlap");
                let mut retries: i32 = row.get("retries");
                let mut timeout: Option<i64> = row.get("timeout_seconds");
                let mut after: Vec<String> = row.get("predecessors");
                let mut finalizer: Option<String> = row.get("finalizer");
                let mut run_role: String = row.get("run_role");
                let mut principal: String = row.get("owner_principal");
                let mut owner_role = old.owner_role;
                match change {
                    TaskChange::Resume | TaskChange::ResumeAfter(_) | TaskChange::Suspend if !after.is_empty() || finalizer.is_some() => return Err(graphs::invalid("RESUME and SUSPEND apply to the graph root")),
                    TaskChange::AddAfter(ids) => {
                        for parent in ids {
                            if after.contains(&parent) {return Err(graphs::invalid("the task already has this predecessor"));}
                            after.push(parent);
                        }
                    }
                    TaskChange::RemoveAfter(ids) => {
                        for parent in ids {
                            let pos = after.iter().position(|id| id == &parent).ok_or_else(|| graphs::invalid("the task has no such predecessor"))?;
                            after.remove(pos);
                        }
                    }
                    TaskChange::Resume if started => return Ok(()),
                    TaskChange::Resume => {
                        started = true;
                        reset = true;
                    }
                    // The cutover watermark: the first occurrence strictly
                    // after it, due at once when it has passed. The
                    // scheduler records that one occurrence and moves on
                    // to the next future time, so the window coalesces.
                    TaskChange::ResumeAfter(_) if started => {
                        return Err(graphs::invalid("RESUME AFTER applies to a suspended task"));
                    }
                    TaskChange::ResumeAfter(watermark) => {
                        let now: SystemTime = row.get("db_now");
                        if watermark > now {
                            return Err(graphs::invalid("RESUME AFTER takes an instant that has passed"));
                        }
                        started = true;
                        resume_after = Some(watermark);
                    }
                    TaskChange::Suspend => {
                        started = false;
                        next = None;
                    }
                    // GRANT OWNERSHIP (the policy store changed first) and
                    // SET RUN_AS_USER: the run identity, checked again
                    // before every run. Pending runs carry the old one and
                    // are cancelled below.
                    TaskChange::Owner(role) => {
                        run_role = role.clone();
                        owner_role = Some(role);
                    }
                    TaskChange::RunAs(user) => principal = user,
                    TaskChange::Set(s) => {
                        if let Some(parent) = s.finalizer_of { finalizer = parent; }
                        if let Some(v) = s.schedule {
                            timing = v;
                            reset = true;
                        }
                        if let Some(v) = s.comment {
                            comment = v;
                        }
                        if let Some(v) = s.overlap {
                            overlap = v.as_str().to_ascii_lowercase();
                        }
                        if let Some(v) = s.retries {
                            retries = v as i32;
                        }
                        if let Some(v) = s.timeout {
                            timeout = v.map(|d| d.as_secs() as i64);
                        }
                    }
                }
                graphs::check_trigger(&after, finalizer.as_deref(), timing.is_some(), row.get::<_, i32>("conditions") > 0)?;
                if !after.is_empty() || finalizer.is_some() {started=false; next=None;}
                if let Some(watermark) = resume_after.filter(|_| started) {
                    next = Some(
                        timing
                            .as_ref()
                            .unwrap_or(&Schedule::Every(WHEN_ONLY_EVERY))
                            .first_after(watermark.into())
                            .ok_or_else(unreadable)?
                            .into(),
                    );
                } else if reset && started {
                    let now: SystemTime = row.get("db_now");
                    next = Some(
                        timing
                            .as_ref()
                            .unwrap_or(&Schedule::Every(WHEN_ONLY_EVERY))
                            .first_after(now.into())
                            .ok_or_else(unreadable)?
                            .into(),
                    );
                }
                let f = ScheduleFields::from(timing.as_ref());
                let sql = format!("UPDATE {tasks} SET state=$2,next_run_at=$3,schedule_kind=$4,every_seconds=$5,cron_expression=$6,cron_timezone=$7,
                    overlap=$8,retries=$9,timeout_seconds=$10,after_ids=$11::text[]::uuid[],finalizer_of=$12::text::uuid,run_role=$13,owner_principal=$14,revision=revision+1 WHERE task_id=$1::text::uuid");
                tx.execute(
                    &sql,
                    &[
                        id,
                        &if started { "started" } else { "suspended" },
                        &next,
                        &f.kind,
                        &f.every,
                        &f.expression,
                        &f.zone,
                        &overlap,
                        &retries,
                        &timeout,
                        &after,
                        &finalizer,
                        &run_role,
                        &principal,
                    ],
                )
                .await
                .map_err(pg)?;
                graphs::validate(tx, &objects, &tasks, id).await?;
                cancel_pending(tx, &runs, id).await?;
                let sql = format!("UPDATE {objects} SET revision=revision+1,altered_at=now(),comment=$2,owner_role=$3 WHERE object_id=$1::text::uuid");
                tx.execute(&sql, &[id, &comment, &owner_role]).await.map_err(pg)?;
                Ok(())
            })
        })
        .await
    }

    /// One run now, as `request` says. A task's run is the requester's,
    /// under the requester's active role; the audit record names the
    /// requester, that role and the task's owner role.
    pub async fn execute_task(&self, object: &Object, request: &ManualRun) -> Result<String> {
        let mut client = self.client.lock().await;
        let tx = client.transaction().await.map_err(pg)?;
        let task_id = &object.id;
        check_object(&tx, &self.objects(), object).await?;
        let sql = format!(
            "SELECT revision, overlap, owner_principal, run_role, (cardinality(after_ids)>0 OR finalizer_of IS NOT NULL) AS child, clock_timestamp() AS scheduled_at
            FROM {} WHERE task_id=$1::text::uuid FOR UPDATE",
            self.tasks()
        );
        let row = tx.query_one(&sql, &[task_id]).await.map_err(pg)?;
        if row.get::<_, bool>("child") {
            return Err(graphs::invalid("EXECUTE TASK starts at the graph root"));
        }
        let id = self
            .enqueue(
                &tx,
                &self.runs(),
                task_id,
                row.get("scheduled_at"),
                &row,
                Some(&Requested {
                    request,
                    owner_role: object.owner_role.as_deref(),
                }),
            )
            .await?;
        tx.commit().await.map_err(pg)?;
        crate::audit::AuditRecord {
            event: "execute_task",
            outcome: "queued",
            principal: Some(request.user.as_str()),
            role: Some(request.role.as_str()),
            owner: object.owner_role.as_deref(),
            object: Some(object.id.as_str()),
            task: Some(id.as_str()),
            ..crate::audit::AuditRecord::default()
        }
        .emit();
        Ok(id)
    }
}

/// A manual request and the task's owner role when it was queued.
struct Requested<'a> {
    request: &'a ManualRun,
    owner_role: Option<&'a str>,
}

/// The caller locks the task row first. That lock serializes admission to
/// a task across concurrent manual requests, ticks, and gateway instances.
impl ObjectCatalog {
    async fn enqueue(
        &self,
        tx: &Transaction<'_>,
        runs: &str,
        task: &str,
        due: SystemTime,
        definition: &Row,
        requested: Option<&Requested<'_>>,
    ) -> Result<String> {
        let id = uuid::Uuid::now_v7().to_string();
        let skip = definition.get::<_, &str>("overlap") == "skip";
        let trigger = if requested.is_some() {
            "execute"
        } else {
            "schedule"
        };
        let as_requester = requested.is_some_and(|r| r.request.as_requester);
        let (principal, role) = match requested {
            Some(r) if r.request.as_requester => (r.request.user.as_str(), r.request.role.as_str()),
            _ => (
                definition.get::<_, &str>("owner_principal"),
                definition.get::<_, &str>("run_role"),
            ),
        };
        let sql = format!("INSERT INTO {runs}
        (run_id, task_id, task_revision, scheduled_at, trigger, state, finished_at, reason, owner_principal, run_role, requested_by, graph_run_id, graph_root_id,
         run_as_requester, requested_role, task_owner_role)
        SELECT $1::text::uuid, $2::text::uuid, $3, $4, $5,
               CASE WHEN skip THEN 'skipped' ELSE 'pending' END,
               CASE WHEN skip THEN clock_timestamp() END,
               CASE WHEN skip THEN 'overlap' END, $6, $7, $8, $1::text::uuid, $2::text::uuid,
               $10, $11, $12
        FROM (SELECT $9::bool AND EXISTS(SELECT 1 FROM {runs} WHERE coalesce(graph_root_id,task_id)=$2::text::uuid AND state IN ('pending','running')) AS skip) decision
        ON CONFLICT (task_id, scheduled_at) WHERE trigger='schedule' DO NOTHING");
        tx.execute(
            &sql,
            &[
                &id,
                &task,
                &definition.get::<_, i64>("revision"),
                &due,
                &trigger,
                &principal,
                &role,
                &requested.map(|r| r.request.user.as_str()),
                &skip,
                &as_requester,
                &requested.map(|r| r.request.role.as_str()),
                &requested.and_then(|r| r.owner_role),
            ],
        )
        .await
        .map_err(pg)?;
        self.snapshot_children(tx, &id).await?;
        Ok(id)
    }
}

async fn check_object(tx: &Transaction<'_>, objects: &str, old: &Object) -> Result<()> {
    let current = locked_live(tx, objects, &old.id).await?;
    if !matches!(current.kind, Kind::Task | Kind::Pipe)
        || current.kind != old.kind
        || current.revision != old.revision
    {
        return Err(conflict());
    }
    Ok(())
}

async fn cancel_pending(tx: &Transaction<'_>, runs: &str, id: &str) -> Result<()> {
    let sql = format!(
        "UPDATE {runs} SET state='cancelled',reason='task definition changed',finished_at=now() WHERE task_id=$1::text::uuid AND state='pending'"
    );
    tx.execute(&sql, &[&id]).await.map_err(pg)?;
    Ok(())
}

async fn retire(tx: &Transaction<'_>, objects: &str, runs: &str, id: &str) -> Result<()> {
    let sql = format!(
        "UPDATE {objects} SET dropped_at=now(),revision=revision+1 WHERE object_id=$1::text::uuid"
    );
    tx.execute(&sql, &[&id]).await.map_err(pg)?;
    cancel_pending(tx, runs, id).await
}

pub struct TaskRun {
    pub task_id: String,
    pub id: String,
    pub fence: i64,
    /// The user the run runs as: the task's run-as user, or for a manual
    /// run its requester.
    pub owner: String,
    pub service_purpose: Option<String>,
    /// The role the run runs under: the task's run role, or for a manual
    /// run the requester's active role.
    pub role: String,
    /// For a manual run (`EXECUTE TASK` and the members of the graph run it
    /// started), the graph root's task ID: the runner admits the run on
    /// `OPERATE` of the root instead of ownership of the task.
    pub manual_root: Option<String>,
    pub body: Vec<String>,
    pub bindings: BTreeMap<String, String>,
    pub streams: Vec<String>,
    pub connectives: Vec<String>,
    pub timeout: Option<Duration>,
    pub attempt: i32,
    pub retries: i32,
}

pub enum RunOutcome {
    Succeeded,
    Skipped,
    Interrupted,
    TimedOut,
    Failed {
        code: ErrorCode,
        statement: Option<i32>,
        safe_to_retry: bool,
    },
}

impl ObjectCatalog {
    /// Create at most one occurrence per due task, then jump over missed ticks.
    pub async fn schedule_tasks(&self, database: &str) -> Result<usize> {
        let mut client = self.client.lock().await;
        let tx = client.transaction().await.map_err(pg)?;
        let (tasks, runs, objects) = (self.tasks(), self.runs(), self.objects());
        let sql = format!("SELECT t.*, t.task_id::text AS id,clock_timestamp() AS db_now FROM {tasks} t JOIN {objects} o ON o.object_id=t.task_id
            WHERE o.database_name=$1 AND o.dropped_at IS NULL AND t.state='started' AND t.next_run_at<=clock_timestamp()
            ORDER BY t.next_run_at,t.task_id LIMIT 32 FOR UPDATE OF t SKIP LOCKED");
        let rows = tx.query(&sql, &[&database]).await.map_err(pg)?;
        for row in &rows {
            let id: &str = row.get("id");
            let due: SystemTime = row.get("next_run_at");
            let now: SystemTime = row.get("db_now");
            let next: SystemTime = schedule(row)?
                .unwrap_or(Schedule::Every(WHEN_ONLY_EVERY))
                .following(DateTime::<Utc>::from(due), now.into())
                .ok_or_else(unreadable)?
                .into();
            self.enqueue(&tx, &runs, id, due, row, None).await?;
            tx.execute(
                &format!("UPDATE {tasks} SET next_run_at=$2 WHERE task_id=$1::text::uuid"),
                &[&id, &next],
            )
            .await
            .map_err(pg)?;
        }
        tx.commit().await.map_err(pg)?;
        Ok(rows.len())
    }

    /// Claim under a task-row lock, including when two gateways share a database.
    pub async fn claim_task(
        &self,
        database: &str,
        worker: &str,
        lease_seconds: i32,
    ) -> Result<Option<TaskRun>> {
        let (tasks, runs, objects) = (self.tasks(), self.runs(), self.objects());
        let mut client = self.client.lock().await;
        let tx = client.transaction().await.map_err(pg)?;
        let sql = format!("UPDATE {runs} SET state='interrupted',finished_at=clock_timestamp(),lease_until=NULL,reason='lease expired'
            FROM {objects} o WHERE o.object_id=task_id AND o.database_name=$1 AND state='running' AND lease_until<=clock_timestamp()");
        tx.execute(&sql, &[&database]).await.map_err(pg)?;
        let sql = format!("UPDATE {runs} r SET state='cancelled',finished_at=clock_timestamp(),reason='task definition changed'
            FROM {tasks} t JOIN {objects} o ON o.object_id=t.task_id WHERE r.task_id=t.task_id AND r.state='pending' AND (r.task_revision<>t.revision OR o.dropped_at IS NOT NULL) AND o.database_name=$1");
        tx.execute(&sql, &[&database]).await.map_err(pg)?;
        self.skip_blocked_children(&tx, database).await?;
        let sql = format!("SELECT t.*, t.task_id::text AS task_object, t.when_stream_ids::text[] AS streams, r.run_id::text AS id, r.trigger,
            r.run_as_requester, r.owner_principal AS requester, r.run_role AS requester_role, r.graph_root_id::text AS root_object FROM {runs} r
            JOIN {tasks} t ON t.task_id=r.task_id JOIN {objects} o ON o.object_id=t.task_id WHERE o.database_name=$1
            AND o.dropped_at IS NULL AND t.revision=r.task_revision AND r.state='pending'
            AND NOT EXISTS (
                SELECT 1 FROM unnest(r.required_tasks) AS dep(id)
                LEFT JOIN {runs} p ON p.task_id=dep.id AND p.graph_run_id=r.graph_run_id
                WHERE p.state IS NULL OR (p.state<>'succeeded' AND NOT(r.is_finalizer AND p.state='skipped' AND p.task_id<>r.graph_root_id)))
            AND (r.trigger='graph' OR t.overlap<>'queue' OR NOT EXISTS(
                SELECT 1 FROM {runs} open JOIN {runs} prior ON prior.run_id=coalesce(open.graph_run_id,open.run_id)
                WHERE coalesce(open.graph_root_id,open.task_id)=t.task_id AND open.state IN ('pending','running')
                AND prior.run_id<>r.run_id AND (prior.attempt>0 OR (prior.scheduled_at,prior.run_id)<(r.scheduled_at,r.run_id))))
            ORDER BY r.scheduled_at,r.run_id LIMIT 1 FOR UPDATE OF t,r SKIP LOCKED");
        let row = tx.query_opt(&sql, &[&database]).await.map_err(pg)?;
        let Some(row) = row else {
            tx.commit().await.map_err(pg)?;
            return Ok(None);
        };
        let id: String = row.get("id");
        let manual: bool = row.get("run_as_requester");
        let overlap: &str = row.get("overlap");
        let sql = format!(
            "SELECT EXISTS(SELECT 1 FROM {runs} a JOIN {runs} b USING(task_id) WHERE a.state='running' AND b.run_id=$1::text::uuid)"
        );
        let busy: bool = tx.query_one(&sql, &[&id]).await.map_err(pg)?.get(0);
        if busy && overlap != "allow" && row.get::<_, &str>("trigger") != "graph" {
            if overlap == "skip" {
                let sql = format!(
                    "UPDATE {runs} SET state='skipped',finished_at=clock_timestamp(),reason='overlap' WHERE run_id=$1::text::uuid"
                );
                tx.execute(&sql, &[&id]).await.map_err(pg)?;
            }
            tx.commit().await.map_err(pg)?;
            return Ok(None);
        }
        let sql = format!("UPDATE {runs} SET state='running',started_at=clock_timestamp(), held_by=$2,
            lease_until=clock_timestamp()+$3::integer*interval '1 second', attempt=attempt+1,fence=fence+1
            WHERE run_id=$1::text::uuid RETURNING attempt,fence");
        let grant = tx
            .query_one(&sql, &[&id, &worker, &lease_seconds])
            .await
            .map_err(pg)?;
        let run = TaskRun {
            task_id: row.get("task_object"),
            id,
            fence: grant.get("fence"),
            attempt: grant.get("attempt"),
            retries: row.get("retries"),
            owner: row.get(if manual {
                "requester"
            } else {
                "owner_principal"
            }),
            service_purpose: if manual {
                None
            } else {
                row.get("service_purpose")
            },
            role: row.get(if manual { "requester_role" } else { "run_role" }),
            manual_root: manual.then(|| row.get("root_object")),
            body: row.get("body"),
            bindings: serde_json::from_value(row.get("body_bindings")).map_err(|_| unreadable())?,
            streams: row.get("streams"),
            connectives: row.get("when_connectives"),
            timeout: row
                .get::<_, Option<i64>>("timeout_seconds")
                .map(|s| Duration::from_secs(s as u64)),
        };
        tx.commit().await.map_err(pg)?;
        Ok(Some(run))
    }

    pub async fn renew_task(&self, run: &TaskRun, lease_seconds: i32) -> Result<bool> {
        let sql = format!("{} UPDATE {} AS r SET lease_until = clock_timestamp() + $3::integer * interval '1 second'
             FROM held WHERE r.run_id = held.run_id AND r.lease_until > clock_timestamp()", self.lock_run_sql(), self.runs());
        let client = self.client.lock().await;
        Ok(client
            .execute(&sql, &[&run.id, &run.fence, &lease_seconds])
            .await
            .map_err(pg)?
            == 1)
    }

    // Acquire the row before testing its lease against the database clock.
    // A stalled worker must fail closed when another transaction holds the lock.
    fn lock_run_sql(&self) -> String {
        format!(
            "WITH held AS MATERIALIZED (
            SELECT run_id FROM {} WHERE run_id=$1::text::uuid AND fence=$2 AND state='running'
            FOR UPDATE SKIP LOCKED
        )",
            self.runs()
        )
    }

    pub async fn finish_task(&self, run: &TaskRun, outcome: RunOutcome) -> Result<bool> {
        let (state, reason, index, code) = match outcome {
            RunOutcome::Succeeded => ("succeeded", None, None, None),
            RunOutcome::Skipped => ("skipped", Some("EMPTY_STREAM"), None, None),
            RunOutcome::Interrupted => ("interrupted", Some("gateway stopped"), None, None),
            RunOutcome::TimedOut => ("timed_out", Some("time limit reached"), None, None),
            RunOutcome::Failed {
                code,
                statement,
                safe_to_retry,
            } => (
                if safe_to_retry && run.attempt <= run.retries {
                    "pending"
                } else {
                    "failed"
                },
                Some("task execution failed"),
                statement,
                Some(code.as_str()),
            ),
        };
        let sql = format!("{} UPDATE {} AS r SET state=$3,reason=$4,failed_statement=$5,error_code=$6,lease_until=NULL,
             finished_at=CASE WHEN $3='pending' THEN NULL ELSE clock_timestamp() END
             FROM held WHERE r.run_id=held.run_id AND r.lease_until>clock_timestamp()", self.lock_run_sql(), self.runs());
        let client = self.client.lock().await;
        Ok(client
            .execute(&sql, &[&run.id, &run.fence, &state, &reason, &index, &code])
            .await
            .map_err(pg)?
            == 1)
    }
}
