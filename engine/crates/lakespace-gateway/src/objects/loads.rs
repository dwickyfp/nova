//! Load history (`nova_engine.engine_loads`, migration
//! `0035_load_history.sql`): one record per `COPY INTO` a table that read
//! at least one file, a pipe's loads included ([`lakespace_sql::plan::loads`]).
//! A record holds counts, file paths, error codes and where the first
//! rejected row is; never a value the load read.
use super::*;
use datafusion::common::TableReference;
use lakespace_sql::plan::loads::{
    LoadRecord, LoadRun, LoadScope, files_from_json, first_rejected_from_json,
};

impl ObjectCatalog {
    fn loads_table(&self) -> String {
        format!("{}.engine_loads", self.schema)
    }

    /// Records `load`, a load of a table of `database`. Recording the same
    /// load again changes nothing.
    pub async fn record_load(&self, database: &str, load: &LoadRecord) -> Result<()> {
        let invalid = |_| LakeSpaceError::new(ErrorCode::Internal, "a load record is not valid");
        let files = serde_json::to_string(&load.files).map_err(invalid)?;
        let first = load
            .first_rejected
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(invalid)?;
        let count = |n: u64| i64::try_from(n).unwrap_or(i64::MAX);
        let (task, run) = match &load.run {
            Some(LoadRun { task_id, run_id }) => (Some(task_id.as_str()), Some(run_id.as_str())),
            None => (None, None),
        };
        let sql = format!(
            "INSERT INTO {} (load_id, database_name, schema_name, table_name, stage_name,
                 principal, role, task_id, task_run_id, state, error_code, rows_loaded,
                 rows_rejected, first_rejected, files, started_at, finished_at)
             VALUES ($1::text::uuid, $2, $3, $4, $5, $6, $7, $8::text::uuid, $9::text::uuid,
                 $10, $11, $12, $13, $14::text::jsonb, $15::text::jsonb, $16, $17)
             ON CONFLICT (load_id) DO NOTHING",
            self.loads_table()
        );
        self.client
            .lock()
            .await
            .execute(
                &sql,
                &[
                    &load.load_id,
                    &database,
                    &load.table.schema().unwrap_or_default(),
                    &load.table.table(),
                    &load.stage.to_string(),
                    &load.user,
                    &load.role,
                    &task,
                    &run,
                    &load.state,
                    &load.error_code,
                    &count(load.rows_loaded),
                    &count(load.rows_rejected),
                    &first,
                    &files,
                    &load.started_at,
                    &load.finished_at,
                ],
            )
            .await
            .map_err(pg)?;
        Ok(())
    }

    /// The newest `limit` loads of `database` that `scope` covers, newest
    /// first, each with its pipe's current name.
    pub async fn loads(
        &self,
        database: &str,
        scope: LoadScope<'_>,
        limit: usize,
    ) -> Result<Vec<LoadRecord>> {
        if limit == 0 {
            return Ok(vec![]);
        }
        let (everyone, user, pipes): (bool, &str, Vec<String>) = match scope {
            LoadScope::Everyone => (true, "", vec![]),
            LoadScope::Visible { user, pipes } => (false, user, pipes.to_vec()),
        };
        let sql = format!(
            "SELECT l.load_id::text AS load_id, l.schema_name, l.table_name, l.stage_name,
                    l.principal, l.role, l.task_id::text AS task_id,
                    l.task_run_id::text AS task_run_id, p.schema_name AS pipe_schema,
                    p.object_name AS pipe_name, l.state,
                    l.error_code, l.rows_loaded, l.rows_rejected,
                    l.first_rejected::text AS first_rejected, l.files::text AS files,
                    l.started_at, l.finished_at
             FROM {loads} l
             LEFT JOIN {objects} p
               ON p.object_id = l.task_id AND p.dropped_at IS NULL AND p.kind = 'pipe'
             WHERE l.database_name = $1
               AND ($2 OR l.principal = $3 OR l.task_id = ANY($4::text[]::uuid[]))
             ORDER BY l.finished_at DESC, l.load_id DESC
             LIMIT $5",
            loads = self.loads_table(),
            objects = self.objects()
        );
        let limit = i64::try_from(limit).unwrap_or(i64::MAX);
        let rows = self
            .client
            .lock()
            .await
            .query(&sql, &[&database, &everyone, &user, &pipes, &limit])
            .await
            .map_err(pg)?;
        let count = |n: i64| u64::try_from(n).unwrap_or(0);
        rows.iter()
            .map(|row| {
                let stage: &str = row.get("stage_name");
                let task: Option<String> = row.get("task_id");
                let run: Option<String> = row.get("task_run_id");
                Ok(LoadRecord {
                    load_id: row.get("load_id"),
                    table: TableReference::full(
                        database,
                        row.get::<_, &str>("schema_name"),
                        row.get::<_, &str>("table_name"),
                    ),
                    stage: TableReference::parse_str(stage).to_owned(),
                    user: row.get("principal"),
                    role: row.get("role"),
                    run: task
                        .zip(run)
                        .map(|(task_id, run_id)| LoadRun { task_id, run_id }),
                    pipe: row
                        .get::<_, Option<String>>("pipe_schema")
                        .zip(row.get::<_, Option<String>>("pipe_name"))
                        .map(|(schema, name)| TableReference::partial(schema, name)),
                    state: row.get("state"),
                    error_code: row.get("error_code"),
                    rows_loaded: count(row.get("rows_loaded")),
                    rows_rejected: count(row.get("rows_rejected")),
                    first_rejected: first_rejected_from_json(row.get("first_rejected"))?,
                    files: files_from_json(row.get("files"))?,
                    started_at: row.get("started_at"),
                    finished_at: row.get("finished_at"),
                })
            })
            .collect()
    }
}
