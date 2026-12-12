//! `GRANT` and `REVOKE` of privileges (grammar/governance.md section 2),
//! recorded in the LakeSpace policy store (POLICY_STORE.md, W5 R2).
//!
//! The session names what is granted; the store decides who may, as the
//! signed-in user and its active role: an administrator role, the object's
//! owner or a holder of the privilege with grant option on one object, and
//! an administrator role for grants by name (the account, a database, `ALL`
//! and `FUTURE`). A grant on one object is keyed by its object ID in the
//! engine object catalog, so the object must exist.
//!
//! `GRANT ROLE` and `REVOKE ROLE` change the role hierarchy or a user's
//! roles in the same store, as the signed-in user and its active role; the
//! store admits an administrator role only and guards `accountadmin`
//! (metadata 0136). `CREATE ROLE` and `DROP ROLE` create and drop roles
//! there the same way (metadata 0139).

use std::sync::Arc;

use arrow::array::{ArrayRef, BooleanArray, RecordBatch, StringArray};
use arrow::datatypes::{DataType, Field, Schema};
use sqlparser::ast::Ident;

use crate::ast::{GrantTarget, Grantee, ObjectKind, Privilege, Scope, folded};
use crate::error::{ErrorCode, LakeSpaceError, Result};

use super::policy::{
    GrantLookup, GrantOn, PrivilegeChange, RoleChange, RoleDefined, RoleDefinition, RoleGrantee,
    Securable,
};
use super::{LakeSpaceSession, parts};

/// A role name for `CREATE ROLE` and `DROP ROLE`: one plain name (a letter
/// or underscore, then letters, digits, underscores or dollar signs, at most
/// 128 characters), folded to lower case as the store keeps it. `ALL`,
/// `NONE` and `DEFAULT` name no role.
fn role_name(name: &sqlparser::ast::ObjectName) -> Result<String> {
    let [role] = parts(name)
        .try_into()
        .map_err(|_| LakeSpaceError::new(ErrorCode::SyntaxError, "a role name has one part"))?;
    let role = role.to_lowercase();
    let mut chars = role.chars();
    let plain = chars
        .next()
        .is_some_and(|c| c.is_ascii_lowercase() || c == '_')
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '$')
        && role.len() <= 128;
    if !plain {
        return Err(LakeSpaceError::new(
            ErrorCode::SyntaxError,
            format!("{role} is not a role name"),
        )
        .with_hint(
            "a role name starts with a letter or underscore and holds letters, digits, \
             underscores and dollar signs",
        ));
    }
    if matches!(role.as_str(), "all" | "none" | "default") {
        return Err(LakeSpaceError::new(
            ErrorCode::SyntaxError,
            format!("{} cannot name a role", role.to_uppercase()),
        ));
    }
    Ok(role)
}

fn unsupported(what: String) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!("{what} is not recorded in the policy store yet"),
    )
}

/// The store's kind name for a kind of catalog object; `None` for a kind
/// whose grants the store does not hold.
fn store_kind(kind: ObjectKind) -> Option<&'static str> {
    Some(match kind {
        ObjectKind::Schema => "schema",
        ObjectKind::Table => "table",
        ObjectKind::View => "view",
        ObjectKind::Stream => "stream",
        ObjectKind::DynamicTable => "dynamic_table",
        ObjectKind::Stage => "stage",
        ObjectKind::Task => "task",
        ObjectKind::Pipe => "pipe",
        _ => return None,
    })
}

/// The privileges as the store names them: `ALL` when none are listed.
fn privilege_names(privileges: &Option<Vec<Privilege>>) -> Vec<String> {
    match privileges {
        None => vec!["ALL".to_owned()],
        Some(list) => list
            .iter()
            .map(|p| match p {
                Privilege::Named(name) => (*name).to_owned(),
                Privilege::Create(kind) => format!("CREATE {kind}"),
            })
            .collect(),
    }
}

impl LakeSpaceSession {
    /// What `target` names, for the store.
    fn grant_on(&self, target: &GrantTarget) -> Result<GrantOn> {
        match target {
            GrantTarget::Account => Ok(GrantOn::Account),
            GrantTarget::Object(ObjectKind::Database, name) => match parts(name).as_slice() {
                [d] => Ok(GrantOn::Database(d.clone())),
                _ => Err(LakeSpaceError::new(
                    ErrorCode::SyntaxError,
                    "a database name has one part",
                )),
            },
            GrantTarget::Object(ObjectKind::Schema, name) => {
                let (database, schema) = self.schema_name(name)?;
                Ok(GrantOn::Object {
                    kind: "schema",
                    object: Securable::Schema { database, schema },
                })
            }
            GrantTarget::Object(kind, name) => {
                let store = store_kind(*kind).ok_or_else(|| {
                    unsupported(format!(
                        "a privilege on a {}",
                        kind.to_string().to_lowercase()
                    ))
                })?;
                let reference = self.full_name(name)?;
                let object = match kind {
                    ObjectKind::Task => Securable::Task(reference),
                    ObjectKind::Pipe => Securable::Pipe(reference),
                    ObjectKind::Stage => Securable::Stage(reference),
                    ObjectKind::DynamicTable => Securable::DynamicTable(reference),
                    ObjectKind::Table | ObjectKind::View | ObjectKind::Stream => {
                        Securable::Table(reference)
                    }
                    _ => {
                        return Err(unsupported(format!(
                            "a privilege on a {}",
                            kind.to_string().to_lowercase()
                        )));
                    }
                };
                Ok(GrantOn::Object {
                    kind: store,
                    object,
                })
            }
            GrantTarget::InScope {
                future,
                kind,
                scope,
            } => {
                let words = kind.join(" ");
                let kind = match words.as_str() {
                    "TABLES" => "table",
                    "VIEWS" => "view",
                    "STREAMS" => "stream",
                    "TASKS" => "task",
                    "STAGES" => "stage",
                    "PIPES" => "pipe",
                    "MODELS" => "model",
                    _ => return Err(unsupported(format!("a privilege on all {words}"))),
                };
                let (database, schema) = match scope {
                    Scope::Database(name) => match parts(name).as_slice() {
                        [d] => (d.clone(), None),
                        _ => {
                            return Err(LakeSpaceError::new(
                                ErrorCode::SyntaxError,
                                "a database name has one part",
                            ));
                        }
                    },
                    Scope::Schema(name) => {
                        let (d, s) = self.schema_name(name)?;
                        (d, Some(s))
                    }
                    _ => {
                        return Err(LakeSpaceError::new(
                            ErrorCode::SyntaxError,
                            "the scope is IN DATABASE or IN SCHEMA",
                        ));
                    }
                };
                Ok(GrantOn::Scope {
                    future: *future,
                    kind,
                    database,
                    schema,
                })
            }
        }
    }

    /// `GRANT <privileges> ON <target> TO ROLE r [WITH GRANT OPTION]`, or
    /// `REVOKE [GRANT OPTION FOR] <privileges> ON <target> FROM ROLE r`.
    pub(super) async fn change_privileges(
        &self,
        grant: bool,
        grant_option: bool,
        privileges: &Option<Vec<Privilege>>,
        target: &GrantTarget,
        role: &Ident,
    ) -> Result<()> {
        let change = PrivilegeChange {
            grant,
            grant_option,
            privileges: privilege_names(privileges),
            on: self.grant_on(target)?,
            role: folded(role),
        };
        let actor = self.actor()?;
        self.store_grants("GRANT and REVOKE of privileges")?
            .change(&change, &actor)
            .await
    }

    /// `GRANT ROLE r TO ROLE p | USER u` (`grant`), or `REVOKE ROLE r FROM
    /// ROLE p | USER u`. The hierarchy around `accountadmin` is never
    /// changed here, and `accountadmin` is never revoked from a user: both
    /// are `LAKESPACE_PERMISSION_DENIED` before the store is asked, which
    /// refuses them as well. A grant that makes a cycle is refused by the
    /// store.
    pub(super) async fn change_role(
        &self,
        grant: bool,
        role: &Ident,
        grantee: &Grantee,
    ) -> Result<()> {
        let role = folded(role);
        let grantee = match grantee {
            Grantee::Role(r) => RoleGrantee::Role(folded(r)),
            Grantee::User(u) => RoleGrantee::User(folded(u)),
        };
        let protected = |name: &str| name.eq_ignore_ascii_case(super::queries::ACCOUNTADMIN);
        let refused = match &grantee {
            RoleGrantee::Role(to) => protected(&role) || protected(to),
            RoleGrantee::User(_) => !grant && protected(&role),
        };
        if refused {
            return Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                "accountadmin is a protected role",
            )
            .with_hint(
                "the roles around ACCOUNTADMIN do not change in SQL, and it is \
                 not revoked from a user",
            ));
        }
        let change = RoleChange {
            grant,
            role,
            grantee,
        };
        let actor = self.actor()?;
        self.store_grants("GRANT ROLE and REVOKE ROLE")?
            .change_role(&change, &actor)
            .await
    }

    /// `CREATE ROLE [IF NOT EXISTS] r [COMMENT = '...']`, recorded in the
    /// policy store as the signed-in user and its active role; the store
    /// admits an administrator role only (metadata 0139). A role of that
    /// name is `LAKESPACE_OBJECT_EXISTS`, or a notice with `IF NOT EXISTS`.
    pub(super) async fn create_role(&self, c: &crate::ast::Create) -> Result<()> {
        let crate::ast::CreateBody::Role { properties } = &c.body else {
            return Err(LakeSpaceError::new(ErrorCode::Internal, "not a role"));
        };
        if c.or_replace {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "CREATE OR REPLACE ROLE is not served",
            )
            .with_hint("drop the role first, or use IF NOT EXISTS"));
        }
        let role = role_name(&c.name)?;
        let mut comment = None;
        for p in properties {
            match (p.key.as_str(), &p.value) {
                ("COMMENT", crate::ast::PropertyValue::String(s)) => comment = Some(s.clone()),
                ("COMMENT", crate::ast::PropertyValue::Null) => comment = None,
                (key, _) => {
                    return Err(LakeSpaceError::new(
                        ErrorCode::InvalidProperty,
                        format!("a role takes COMMENT only, not {key}"),
                    ));
                }
            }
        }
        if let Some(text) = &comment
            && (text.chars().count() > 1024 || text.chars().any(char::is_control))
        {
            return Err(LakeSpaceError::new(
                ErrorCode::InvalidProperty,
                "a role comment is at most 1024 characters, without control characters",
            ));
        }
        let actor = self.actor()?;
        let change = RoleDefinition::Create {
            role: role.clone(),
            comment,
        };
        match self
            .store_grants("CREATE ROLE")?
            .define_role(&change, &actor)
            .await?
        {
            RoleDefined::Exists if c.if_not_exists => {
                self.leave_notice(format!("role {role} already exists; nothing was created"));
                Ok(())
            }
            RoleDefined::Exists => Err(LakeSpaceError::new(
                ErrorCode::ObjectExists,
                format!("role {role} already exists"),
            )),
            _ => Ok(()),
        }
    }

    /// `DROP ROLE [IF EXISTS] r`, recorded in the policy store as the
    /// signed-in user and its active role; the store admits an administrator
    /// role only. `ACCOUNTADMIN` is refused before the store is asked, which
    /// refuses it as well; so is a role a user holds, or one that owns
    /// objects. The users who reached the role through the hierarchy have
    /// their open sessions re-read their roles (metadata 0139).
    pub(super) async fn drop_role(&self, d: &crate::ast::Drop) -> Result<()> {
        if d.behavior.is_some() {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "DROP ROLE takes no CASCADE or RESTRICT",
            ));
        }
        let role = role_name(&d.name)?;
        if role == super::queries::ACCOUNTADMIN {
            return Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                "ACCOUNTADMIN is a protected role",
            )
            .with_hint("ACCOUNTADMIN is never dropped"));
        }
        let actor = self.actor()?;
        let change = RoleDefinition::Drop { role: role.clone() };
        match self
            .store_grants("DROP ROLE")?
            .define_role(&change, &actor)
            .await?
        {
            RoleDefined::Missing if d.if_exists => {
                self.leave_notice(format!("role {role} does not exist; nothing was dropped"));
                Ok(())
            }
            RoleDefined::Missing => Err(LakeSpaceError::new(
                ErrorCode::ObjectNotFound,
                format!("role {role} does not exist"),
            )),
            _ => Ok(()),
        }
    }

    /// The policy store's grants; `what` needs them.
    pub(super) fn store_grants(&self, what: &str) -> Result<Arc<dyn GrantLookup>> {
        self.policy
            .as_ref()
            .and_then(|p| p.grants())
            .ok_or_else(|| {
                LakeSpaceError::new(
                    ErrorCode::FeatureUnsupported,
                    format!("{what} needs the policy store"),
                )
            })
    }

    /// `SHOW ROLES [LIKE '...']`: the roles the policy store shows the
    /// signed-in user under its active role, with `name`, `comment`,
    /// `built_in` and `inherits` (the roles it inherits directly, comma
    /// separated).
    pub(super) async fn show_roles(&self, show: &crate::ast::Show) -> Result<RecordBatch> {
        if show.scope.is_some() {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "SHOW ROLES takes no IN clause",
            ));
        }
        let actor = self.actor()?;
        let mut rows = self.store_grants("SHOW ROLES")?.roles(&actor).await?;
        rows.sort_by(|a, b| a.name.cmp(&b.name));
        if let Some(pattern) = &show.like {
            let names = StringArray::from(rows.iter().map(|r| r.name.clone()).collect::<Vec<_>>());
            let matched = arrow::compute::kernels::comparison::ilike(
                &names,
                &StringArray::new_scalar(pattern.as_str()),
            )
            .map_err(|e| super::engine_error(e.into()))?;
            let mut i = 0;
            rows.retain(|_| {
                let keep = arrow::array::Array::is_valid(&matched, i) && matched.value(i);
                i += 1;
                keep
            });
        }
        if let Some(limit) = show.limit {
            rows.truncate(usize::try_from(limit).unwrap_or(usize::MAX));
        }
        let schema = Arc::new(Schema::new(vec![
            Field::new("name", DataType::Utf8, false),
            Field::new("comment", DataType::Utf8, true),
            Field::new("built_in", DataType::Boolean, false),
            Field::new("inherits", DataType::Utf8, false),
        ]));
        RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(
                    rows.iter().map(|r| r.name.clone()).collect::<Vec<_>>(),
                )),
                Arc::new(StringArray::from(
                    rows.iter().map(|r| r.comment.clone()).collect::<Vec<_>>(),
                )),
                Arc::new(BooleanArray::from(
                    rows.iter().map(|r| r.built_in).collect::<Vec<_>>(),
                )),
                Arc::new(StringArray::from(
                    rows.iter()
                        .map(|r| r.inherits.join(", "))
                        .collect::<Vec<_>>(),
                )),
            ],
        )
        .map_err(|e| LakeSpaceError::new(ErrorCode::Internal, e.to_string()))
    }

    /// `SHOW GRANTS TO ROLE r`: one row per privilege granted to `r`
    /// directly, with the live names of the objects it is on. The store
    /// decides who may see them.
    pub(super) async fn show_grants_to(&self, role: &Ident) -> Result<RecordBatch> {
        let actor = self.actor()?;
        let rows = self
            .store_grants("SHOW GRANTS TO ROLE")?
            .grants_to(&folded(role), &actor)
            .await?;
        let text = |f: &dyn Fn(&super::policy::GrantRow) -> Option<String>| -> ArrayRef {
            Arc::new(StringArray::from(rows.iter().map(f).collect::<Vec<_>>()))
        };
        let schema = Arc::new(Schema::new(vec![
            Field::new("privilege", DataType::Utf8, false),
            Field::new("granted_on", DataType::Utf8, false),
            Field::new("database", DataType::Utf8, true),
            Field::new("schema", DataType::Utf8, true),
            Field::new("name", DataType::Utf8, true),
            Field::new("grant_option", DataType::Boolean, false),
            Field::new("grantee", DataType::Utf8, false),
        ]));
        RecordBatch::try_new(
            schema,
            vec![
                text(&|r| Some(r.privilege.clone())),
                text(&|r| Some(r.granted_on.clone())),
                text(&|r| r.database.clone()),
                text(&|r| r.schema.clone()),
                text(&|r| r.name.clone()),
                Arc::new(BooleanArray::from(
                    rows.iter().map(|r| r.grant_option).collect::<Vec<_>>(),
                )),
                text(&|r| Some(r.grantee.clone())),
            ],
        )
        .map_err(|e| LakeSpaceError::new(ErrorCode::Internal, e.to_string()))
    }
}
