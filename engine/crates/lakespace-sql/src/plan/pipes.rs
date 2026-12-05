//! `CREATE [OR REPLACE] PIPE [IF NOT EXISTS] p [AUTO_INGEST = b] [COMMENT = s]
//! AS COPY INTO t FROM @stage ...` (grammar/pipelines.md §3).
//!
//! - **A task that loads.** A pipe is recorded as a task of kind
//!   [`TaskKind::Pipe`] whose body is its one `COPY INTO`, on a schedule of
//!   [`POLL`]: the stage has no event feed, so the pipe looks for new files
//!   that often. `COPY INTO` loads each file once, so a look that finds
//!   nothing new commits nothing. The gateway's task runner runs it as its
//!   owner principal under the role that created it, both checked again
//!   before every load. `AUTO_INGEST = TRUE` starts it at once; otherwise
//!   it waits for `ALTER PIPE ... RESUME`. `ALTER PIPE ... REFRESH` loads
//!   now, even while suspended.
//! - **Bound by ID.** The target table and the stage are bound to their
//!   object IDs at `CREATE`, so a rename keeps the pipe on them and a
//!   dropped one fails its loads.
//! - **The load.** `INTO` a table `FROM @stage[/path]`, with the options of
//!   `COPY INTO` except `FORCE` (a pipe loads each file once). Without
//!   `ON_ERROR`, a pipe skips a file with an error (`SKIP_FILE`) so that one
//!   bad file does not stop the others; its runs record the failures.
//! - **Privileges.** `CREATE PIPE` on the schema, and, for the role that
//!   will run it, `INSERT` on the table and `READ` on the stage, checked
//!   now and again by every load. `OPERATE` resumes, suspends and
//!   refreshes; `MONITOR` or `OPERATE` lists it; ownership drops it.

use std::collections::BTreeMap;
use std::time::Duration;

use crate::ast::{Copy, CopySource, Create, CreateBody, Property, PropertyValue};
use crate::error::{ErrorCode, LakeSpaceError, Result};

use super::schedule::Schedule;
use super::stages::StageAccess;
use super::tasks::{NewTask, Overlap, TaskChange, TaskKind, no_ddl};
use super::{LakeSpaceSession, policy};

/// How often a running pipe looks for new files.
pub const POLL: Duration = Duration::from_secs(60);

fn unsupported(what: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!("{what} is not served yet"),
    )
}

fn invalid(message: impl Into<String>) -> LakeSpaceError {
    LakeSpaceError::new(ErrorCode::InvalidProperty, message)
}

impl LakeSpaceSession {
    pub(crate) async fn create_pipe(&self, c: &Create) -> Result<()> {
        let CreateBody::Pipe { properties, copy } = &c.body else {
            return Err(LakeSpaceError::new(ErrorCode::Internal, "not a pipe"));
        };
        if c.or_replace && c.if_not_exists {
            return Err(LakeSpaceError::new(
                ErrorCode::PropertyConflict,
                "OR REPLACE and IF NOT EXISTS cannot be combined",
            ));
        }
        let reference = self.full_name(&c.name)?;
        let database = reference.catalog().unwrap_or_default().to_owned();
        self.authorize(
            policy::Privilege::CreatePipe,
            &policy::Securable::Schema {
                database: database.clone(),
                schema: reference.schema().unwrap_or_default().to_owned(),
            },
        )
        .await?;
        let mut auto_ingest = false;
        let mut comment = None;
        for p in properties {
            match (p.key.as_str(), &p.value) {
                ("AUTO_INGEST", PropertyValue::Boolean(b)) => auto_ingest = *b,
                ("COMMENT", PropertyValue::String(s)) => comment = Some(s.clone()),
                ("COMMENT", PropertyValue::Null) => comment = None,
                (key, _) => return Err(invalid(format!("{key} is not a pipe property"))),
            }
        }

        // The load.
        let Copy::Load {
            table,
            columns,
            from,
            properties: options,
        } = copy.as_ref()
        else {
            return Err(unsupported("a pipe that unloads (COPY INTO @stage)"));
        };
        let CopySource::Stage(stage_ref) = from else {
            return Err(unsupported("a pipe that loads from a query over a stage"));
        };
        if options.iter().any(|p| p.key == "FORCE") {
            return Err(invalid(
                "a pipe loads each file once; FORCE is not a pipe option",
            ));
        }
        super::copy::check_options(options)?;
        let target = self.full_name(table)?;
        let stage = self.resolve_stage(stage_ref, StageAccess::Read).await?;
        if target.catalog() != Some(database.as_str())
            || stage.name.catalog() != Some(database.as_str())
        {
            return Err(unsupported(
                "a pipe that loads a table or reads a stage of another database",
            ));
        }
        self.authorize(
            policy::Privilege::Insert,
            &policy::Securable::Table(target.clone()),
        )
        .await?;
        let hook = self
            .table_ddl
            .clone()
            .ok_or_else(|| no_ddl(TaskKind::Pipe, &reference))?;
        let table_id = hook
            .object_ids(std::slice::from_ref(&target))
            .await?
            .pop()
            .ok_or_else(|| {
                LakeSpaceError::new(
                    ErrorCode::ObjectNotFound,
                    format!("table {target} does not exist"),
                )
            })?;
        let mut options = options.clone();
        if !options.iter().any(|p| p.key == "ON_ERROR") {
            options.push(Property {
                key: "ON_ERROR".into(),
                value: PropertyValue::Name(sqlparser::ast::ObjectName::from(vec![
                    sqlparser::ast::Ident::new("SKIP_FILE"),
                ])),
            });
        }
        let body = Copy::Load {
            table: table.clone(),
            columns: columns.clone(),
            from: from.clone(),
            properties: options,
        };
        let (owner_principal, run_role) = self.task_identity()?;
        let new = NewTask {
            kind: TaskKind::Pipe,
            owner_principal,
            service_purpose: self.service_purpose.clone(),
            after: vec![],
            finalizer_of: None,
            run_role,
            body: vec![body.to_string()],
            bindings: BTreeMap::from([
                (table.to_string(), table_id),
                (stage_ref.stage.to_string(), stage.id.clone()),
            ]),
            schedule: Some(Schedule::every(POLL)?),
            when_streams: vec![],
            when_connectives: vec![],
            overlap: Overlap::Skip,
            retries: 0,
            timeout: None,
            comment,
        };

        let replace = if c.or_replace {
            self.task_id(&reference, TaskKind::Pipe).await?
        } else {
            None
        };
        if replace.is_some() {
            self.authorize(
                policy::Privilege::Ownership,
                &policy::Securable::Pipe(reference.clone()),
            )
            .await?;
        }
        match hook.create_task(&reference, &new, replace.as_deref()).await {
            Err(e) if e.code == ErrorCode::ObjectExists && c.if_not_exists => {
                self.leave_notice(format!(
                    "pipe {reference} already exists; nothing was created"
                ));
                return Ok(());
            }
            other => other?,
        }
        if auto_ingest {
            let id = self
                .task_id(&reference, TaskKind::Pipe)
                .await?
                .unwrap_or_default();
            hook.alter_task(&reference, &id, &TaskChange::Resume)
                .await?;
        }
        Ok(())
    }
}
