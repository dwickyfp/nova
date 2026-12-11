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

use datafusion::common::TableReference;
use sqlparser::ast::{Ident, ObjectName};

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
                ("RUN_AS_USER", _) => {
                    return Err(invalid(
                        "a new pipe runs as the user that creates it; \
                         ALTER PIPE ... SET RUN_AS_USER changes it",
                    ));
                }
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

/// A user or role name as `USE ROLE` reads it: folded to lower case unless
/// quoted.
fn folded(name: &Ident) -> String {
    match name.quote_style {
        None => name.value.to_lowercase(),
        Some(_) => name.value.clone(),
    }
}

impl LakeSpaceSession {
    fn is_account_admin(&self) -> bool {
        self.role
            .as_deref()
            .is_some_and(|r| r.eq_ignore_ascii_case(super::queries::ACCOUNTADMIN))
    }

    /// The signed-in user and active role that change a pipe's owner or
    /// run-as user.
    pub(super) fn actor(&self) -> Result<policy::Actor> {
        let (user, role) = self.task_identity()?;
        Ok(policy::Actor { user, role })
    }

    pub(super) async fn grant_ownership(
        &self,
        target: &crate::ast::GrantTarget,
        role: &Ident,
        current_grants: Option<bool>,
    ) -> Result<()> {
        use crate::ast::{GrantTarget, ObjectKind};
        use policy::Securable;
        // DROP CURRENT GRANTS: the object's grants go with the transfer, in
        // the same store transaction; KEEP (the default) leaves them.
        let drop_grants = current_grants == Some(false);
        let GrantTarget::Object(kind, name) = target else {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "GRANT OWNERSHIP requires one named engine catalog object",
            ));
        };
        let object = match kind {
            ObjectKind::Database | ObjectKind::Connection => {
                return Err(LakeSpaceError::new(
                    ErrorCode::FeatureUnsupported,
                    format!(
                        "{kind} ownership requires a stable engine catalog object ID at the W5 cutover"
                    ),
                ));
            }
            ObjectKind::Schema => {
                let (database, schema) = self.schema_name(name)?;
                Securable::Schema { database, schema }
            }
            ObjectKind::Table | ObjectKind::View | ObjectKind::Stream => {
                Securable::Table(self.full_name(name)?)
            }
            ObjectKind::Task => Securable::Task(self.full_name(name)?),
            ObjectKind::Stage => Securable::Stage(self.full_name(name)?),
            ObjectKind::DynamicTable => Securable::DynamicTable(self.full_name(name)?),
            ObjectKind::Function => Securable::Function(self.full_name(name)?),
            ObjectKind::Pipe => {
                return self.grant_pipe_ownership(name, role, drop_grants).await;
            }
            _ => return Err(unsupported(&format!("GRANT OWNERSHIP ON {kind}"))),
        };
        let actor = self.actor()?;
        if !self.is_account_admin() {
            self.authorize(policy::Privilege::Ownership, &object)
                .await?;
        }
        let owners = self
            .policy
            .as_ref()
            .and_then(|p| p.owners())
            .ok_or_else(|| unsupported("GRANT OWNERSHIP without the policy store"))?;
        owners
            .transfer_catalog_object(*kind, &object, &folded(role), &actor, drop_grants)
            .await?;
        self.reload_grants(drop_grants).await;
        Ok(())
    }

    /// After `DROP CURRENT GRANTS` the store's grants are read again, so the
    /// next statement no longer sees the removed ones.
    async fn reload_grants(&self, dropped: bool) {
        if let Some(grants) = dropped
            .then(|| self.policy.as_ref().and_then(|p| p.grants()))
            .flatten()
        {
            grants.reload().await;
        }
    }

    /// `GRANT OWNERSHIP ON PIPE p TO ROLE r`: the pipe's owner role in the
    /// policy store (the authority), then the role it runs under and the
    /// catalog's display copy. Needs `OWNERSHIP` of the pipe, or
    /// `accountadmin`. The pipe keeps its run-as user, which must be able
    /// to activate `r` before the next load runs (`SET RUN_AS_USER`). With
    /// `drop_grants` the pipe's grants go with the transfer.
    pub(crate) async fn grant_pipe_ownership(
        &self,
        name: &ObjectName,
        role: &Ident,
        drop_grants: bool,
    ) -> Result<()> {
        let reference = self.full_name(name)?;
        let id = self
            .task_id(&reference, TaskKind::Pipe)
            .await?
            .ok_or_else(|| pipe_not_found(&reference))?;
        let actor = self.actor()?;
        let pipe = policy::Securable::Pipe(reference.clone());
        if !self.is_account_admin() {
            self.authorize(policy::Privilege::Ownership, &pipe).await?;
        }
        let role = folded(role);
        let owners = self
            .policy
            .as_ref()
            .and_then(|p| p.owners())
            .ok_or_else(|| unsupported("GRANT OWNERSHIP without the policy store"))?;
        owners.transfer(&pipe, &role, &actor, drop_grants).await?;
        self.reload_grants(drop_grants).await;
        let hook = self
            .table_ddl
            .clone()
            .ok_or_else(|| no_ddl(TaskKind::Pipe, &reference))?;
        hook.alter_task(&reference, &id, &TaskChange::Owner(role))
            .await
    }

    /// `ALTER TASK | PIPE p SET RUN_AS_USER = u`: the user scheduled runs
    /// (a pipe's loads) run as. Needs `OWNERSHIP` of the object and
    /// `IMPERSONATE` on `u`, or `accountadmin`; `u` must be able to activate
    /// the object's run role, which the gateway checks again before every
    /// run.
    pub(super) async fn set_run_as(
        &self,
        kind: TaskKind,
        reference: &TableReference,
        id: Option<String>,
        props: &[Property],
    ) -> Result<()> {
        let noun = kind.noun().to_uppercase();
        let [Property { key, value }] = props else {
            return Err(invalid(format!(
                "ALTER {noun} ... SET changes RUN_AS_USER alone"
            )));
        };
        let PropertyValue::Name(user) = value else {
            return Err(invalid(format!(
                "{key} is not a {} property ALTER {noun} sets",
                kind.noun()
            )));
        };
        if key != "RUN_AS_USER" {
            return Err(invalid(format!(
                "{key} is not a {} property ALTER {noun} sets",
                kind.noun()
            )));
        }
        let [user] = user.0.as_slice() else {
            return Err(invalid("RUN_AS_USER names one user"));
        };
        let user = user
            .as_ident()
            .map(folded)
            .ok_or_else(|| invalid("RUN_AS_USER names one user"))?;
        let missing = || {
            LakeSpaceError::new(
                ErrorCode::ObjectNotFound,
                format!("{} {reference} does not exist", kind.noun()),
            )
        };
        let id = id.ok_or_else(missing)?;
        let actor = self.actor()?;
        let provider = self.policy.as_ref().ok_or_else(|| {
            LakeSpaceError::new(ErrorCode::PermissionDenied, "the session is not governed")
        })?;
        if !self.is_account_admin() {
            self.authorize(
                policy::Privilege::Ownership,
                &kind.securable(reference.clone()),
            )
            .await?;
            if !provider.may_impersonate(&actor.role, &user)? {
                return Err(LakeSpaceError::new(
                    ErrorCode::PermissionDenied,
                    format!(
                        "role {} does not hold IMPERSONATE on user {user}",
                        actor.role
                    ),
                )
                .with_hint("GRANT IMPERSONATE ON USER <user> TO ROLE <role>"));
            }
        }
        let hook = self
            .table_ddl
            .clone()
            .ok_or_else(|| no_ddl(kind, reference))?;
        let status = hook
            .task_status(
                reference.catalog().unwrap_or_default(),
                Some(reference),
                kind,
            )
            .await?
            .pop()
            .ok_or_else(missing)?;
        if !provider.may_activate(&user, &status.run_role)? {
            return Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                format!(
                    "user {user} cannot activate the {}'s role {}",
                    kind.noun(),
                    status.run_role
                ),
            )
            .with_hint(format!(
                "grant the role to the user, or GRANT OWNERSHIP of the {} first",
                kind.noun()
            )));
        }
        hook.alter_task(reference, &id, &TaskChange::RunAs(user))
            .await
    }
}

fn pipe_not_found(reference: &TableReference) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::ObjectNotFound,
        format!("pipe {reference} does not exist"),
    )
}
