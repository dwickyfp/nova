//! `GRANT` and `REVOKE` of privileges (grammar/governance.md section 2),
//! recorded in the LakeSpace policy store (POLICY_STORE.md, W5 R2).
//!
//! The session names what is granted; the store decides who may, as the
//! signed-in user and its active role: an administrator role, the object's
//! owner or a holder of the privilege with grant option on one object, and
//! an administrator role for grants by name (the account, a database, `ALL`
//! and `FUTURE`). A grant on one object is keyed by its object ID in the
//! engine object catalog, so the object must exist.

use sqlparser::ast::Ident;

use crate::ast::{GrantTarget, ObjectKind, Privilege, Scope, folded};
use crate::error::{ErrorCode, LakeSpaceError, Result};

use super::policy::{GrantOn, PrivilegeChange, Securable};
use super::{LakeSpaceSession, parts};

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
        let grants = self
            .policy
            .as_ref()
            .and_then(|p| p.grants())
            .ok_or_else(|| {
                LakeSpaceError::new(
                    ErrorCode::FeatureUnsupported,
                    "GRANT and REVOKE of privileges need the policy store",
                )
            })?;
        grants.change(&change, &actor).await
    }
}
