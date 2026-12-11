//! SQL admission for native dynamic tables.
use super::{LakeSpaceSession, ddl, policy, views};
use crate::ast::{Create, CreateBody, DurationUnit, PropertyValue};
use crate::error::{ErrorCode, LakeSpaceError, Result};
use datafusion::common::TableReference;
use std::collections::BTreeMap;

pub struct DynamicDefinition {
    pub table: ddl::NewTable,
    pub query: String,
    pub sources: BTreeMap<String, TableReference>,
    pub owner: String,
    pub role: String,
    pub purpose: Option<String>,
    pub lag: Option<i64>,
    pub mode: String,
    pub initialize: String,
}

impl LakeSpaceSession {
    /// Declares refresh columns after LakeSpace applies its type rules, including integer SUM widening.
    pub fn dynamic_output_fields(
        &self,
        plan: &datafusion::logical_expr::LogicalPlan,
    ) -> Result<arrow::datatypes::Fields> {
        let state = self.context().state();
        let analyzed = state
            .analyzer()
            .execute_and_check(plan.clone(), state.config_options(), |_, _| {})
            .map_err(super::engine_error)?;
        Ok(analyzed.schema().fields().clone())
    }

    pub async fn authorize_refresh_owner(&self, target: &TableReference) -> Result<()> {
        self.refresh_context()?;
        self.authorize(
            policy::Privilege::Ownership,
            &policy::Securable::DynamicTable(target.clone()),
        )
        .await
    }
    pub(super) async fn create_dynamic(&self, c: &Create) -> Result<()> {
        let CreateBody::DynamicTable(spec) = &c.body else {
            unreachable!()
        };
        let reference = self.full_name(&c.name)?;
        let hook = self
            .table_ddl
            .as_ref()
            .ok_or_else(|| ddl::unsupported("CREATE DYNAMIC TABLE"))?;
        let (owner, role, _) = self.refresh_context()?;
        self.authorize(
            policy::Privilege::CreateDynamicTable,
            &policy::Securable::Schema {
                database: reference.catalog().unwrap().into(),
                schema: reference.schema().unwrap().into(),
            },
        )
        .await?;
        if c.or_replace {
            return Err(ddl::unsupported("replacing a dynamic table"));
        }
        if !spec.cluster_by.is_empty() {
            return Err(ddl::unsupported("CLUSTER BY on a dynamic table"));
        }
        let mut lag = None;
        let mut mode = "auto".to_owned();
        let mut initialize = "on_create".to_owned();
        let mut table_props = vec![];
        for property in &spec.properties {
            match (property.key.as_str(), &property.value) {
                ("TARGET_LAG", PropertyValue::Duration(d)) => {
                    let scale = match d.unit {
                        DurationUnit::Second => 1,
                        DurationUnit::Minute => 60,
                        DurationUnit::Hour => 3600,
                        DurationUnit::Day => 86400,
                    };
                    lag = Some(
                        d.amount
                            .checked_mul(scale)
                            .and_then(|s| i64::try_from(s).ok())
                            .filter(|s| *s > 0 && !d.negative)
                            .ok_or_else(|| {
                                LakeSpaceError::new(
                                    ErrorCode::InvalidProperty,
                                    "TARGET_LAG must be a positive duration",
                                )
                            })?,
                    );
                }
                ("TARGET_LAG", PropertyValue::Name(_)) => {}
                ("REFRESH_MODE", PropertyValue::Name(v)) => {
                    mode = v.to_string().to_ascii_lowercase()
                }
                ("INITIALIZE", PropertyValue::Name(v)) => {
                    initialize = v.to_string().to_ascii_lowercase()
                }
                ("COMMENT" | "RETENTION", _) => table_props.push(property.clone()),
                _ => return Err(ddl::unsupported("this dynamic table property")),
            }
        }
        let query = spec.query.to_string();
        let plan = self
            .plan(&crate::LakeSpaceParser::new().parse_one(&query)?)
            .await?;
        let fields = self.dynamic_output_fields(&plan)?;
        if !spec.columns.is_empty() && spec.columns.len() != fields.len() {
            return Err(LakeSpaceError::new(
                ErrorCode::TypeMismatch,
                "the dynamic table column list must match its query",
            ));
        }
        let mut columns = Vec::new();
        for (i, field) in fields.iter().enumerate() {
            let name = spec
                .columns
                .get(i)
                .map(|c| ddl::column_name(&c.name))
                .unwrap_or_else(|| field.name().clone());
            if columns.iter().any(|c: &ddl::NewColumn| c.name == name) {
                return Err(LakeSpaceError::new(
                    ErrorCode::InvalidProperty,
                    "dynamic table output column names must be unique",
                ));
            }
            let data_type = super::types::lakespace_type(field)
                .ok_or_else(|| ddl::unsupported("this dynamic table column type"))?;
            columns.push(ddl::NewColumn {
                name,
                data_type,
                nullable: field.is_nullable(),
                default: None,
                comment: spec.columns.get(i).and_then(|c| c.comment.clone()),
            });
        }
        let options = ddl::schema_properties(&table_props)?;
        let table = ddl::NewTable {
            columns,
            partition_by: spec
                .partition_by
                .iter()
                .map(ddl::partition)
                .collect::<Result<_>>()?,
            owner_role: Some(role.clone()),
            comment: options.comment,
            retention_days: options.retention_days,
            primary_key: vec![],
        };
        let mut sources = BTreeMap::new();
        for name in views::table_names(&spec.query) {
            let source = self.full_name(&name)?;
            if source.catalog() != reference.catalog() {
                return Err(ddl::unsupported(
                    "a refresh source in another catalog database",
                ));
            }
            sources.insert(name.to_string(), source);
        }
        hook.create_dynamic(
            &reference,
            self,
            DynamicDefinition {
                table,
                query,
                sources,
                owner,
                role,
                purpose: self.service_purpose.clone(),
                lag,
                mode,
                initialize,
            },
            c.if_not_exists,
        )
        .await
    }
}

pub enum DynamicChange {
    Refresh,
    Suspend(bool),
    Drop,
}

pub struct DynamicStatus {
    pub id: String,
    pub name: TableReference,
    pub lifecycle: String,
    pub suspended: bool,
    pub requested: String,
    pub chosen: String,
    pub target_lag: Option<i64>,
    pub visible: Option<i64>,
    pub effective_lag: Option<i64>,
    pub breaches: i64,
    pub last_state: Option<String>,
    pub last_reason: Option<String>,
    pub last_mode: Option<String>,
}

impl LakeSpaceSession {
    pub(super) async fn change_dynamic(
        &self,
        name: &sqlparser::ast::ObjectName,
        change: DynamicChange,
        if_exists: bool,
    ) -> Result<()> {
        let target = self.full_name(name)?;
        let (actor, _, revision) = self.refresh_context()?;
        let privilege = match change {
            DynamicChange::Drop => policy::Privilege::Ownership,
            _ => policy::Privilege::Operate,
        };
        let exists = async {
            Ok(match &self.table_ddl {
                Some(hook) => !hook
                    .dynamic_status(target.catalog().unwrap_or_default(), Some(&target))
                    .await?
                    .is_empty(),
                None => false,
            })
        };
        if !self
            .authorize_drop(
                privilege,
                &policy::Securable::DynamicTable(target.clone()),
                if_exists && matches!(change, DynamicChange::Drop),
                exists,
            )
            .await?
        {
            return Ok(());
        }
        let hook = self
            .table_ddl
            .as_ref()
            .ok_or_else(|| ddl::unsupported("ALTER DYNAMIC TABLE"))?;
        let current = hook
            .dynamic_status(target.catalog().unwrap_or_default(), Some(&target))
            .await?;
        let Some(row) = current.first() else {
            if if_exists {
                return Ok(());
            }
            return Err(LakeSpaceError::new(
                ErrorCode::ObjectNotFound,
                format!("dynamic table {target} does not exist"),
            ));
        };
        hook.change_dynamic(&target, &row.id, change, &actor, &revision)
            .await
    }

    /// The rows of `SHOW DYNAMIC TABLES` (before `LIMIT` and the server
    /// limit; also `information_schema.dynamic_tables`), or of the one
    /// dynamic table `name`.
    pub(super) async fn dynamic_rows(
        &self,
        show: Option<&crate::ast::Show>,
        name: Option<&sqlparser::ast::ObjectName>,
    ) -> Result<arrow::record_batch::RecordBatch> {
        use super::discovery::Within;
        use arrow::array::{Array, ArrayRef, BooleanArray, Int64Array, StringArray};
        let (db, namespace) = self.current();
        let name = name.map(|n| self.full_name(n)).transpose()?;
        let scope = match show {
            Some(s) => super::discovery::object_scope(s, (&db, &namespace))?,
            None => Within::Database(
                name.as_ref()
                    .and_then(|n| n.catalog())
                    .unwrap_or(&db)
                    .to_owned(),
            ),
        };
        let databases = match &scope {
            Within::Account => self.ctx.catalog_names(),
            Within::Database(db) | Within::Schema(db, _) | Within::Table(db, _, _) => {
                vec![db.clone()]
            }
        };
        let mut rows = vec![];
        if let Some(hook) = &self.table_ddl {
            for db in databases {
                for row in hook.dynamic_status(&db, name.as_ref()).await? {
                    if matches!(&scope,Within::Schema(_,s) if row.name.schema()!=Some(s.as_str())) {
                        continue;
                    }
                    let object = policy::Securable::DynamicTable(row.name.clone());
                    let mut visible = false;
                    for p in [policy::Privilege::Monitor, policy::Privilege::Operate] {
                        match self.authorize(p, &object).await {
                            Ok(()) => {
                                visible = true;
                                break;
                            }
                            Err(e) if e.code == ErrorCode::PermissionDenied => {}
                            Err(e) => return Err(e),
                        }
                    }
                    if visible {
                        rows.push(row);
                    }
                }
            }
        }
        if name.is_some() && rows.is_empty() {
            return Err(LakeSpaceError::new(
                ErrorCode::ObjectNotFound,
                "the dynamic table is not visible",
            ));
        }
        rows.sort_by(|a, b| a.name.cmp(&b.name));
        if let Some(pattern) = show.and_then(|s| s.like.as_ref()) {
            let names = StringArray::from_iter_values(rows.iter().map(|r| r.name.table()));
            let matched = arrow::compute::kernels::comparison::ilike(
                &names,
                &StringArray::new_scalar(pattern.as_str()),
            )
            .map_err(|e| super::engine_error(e.into()))?;
            let mut i = 0;
            rows.retain(|_| {
                let ok = matched.is_valid(i) && matched.value(i);
                i += 1;
                ok
            });
        }
        let text = |f: fn(&DynamicStatus) -> Option<&str>| -> ArrayRef {
            std::sync::Arc::new(StringArray::from_iter(rows.iter().map(f)))
        };
        let number = |f: fn(&DynamicStatus) -> Option<i64>| -> ArrayRef {
            std::sync::Arc::new(Int64Array::from_iter(rows.iter().map(f)))
        };
        let batch = arrow::record_batch::RecordBatch::try_from_iter([
            ("name", text(|r| Some(r.name.table()))),
            ("database_name", text(|r| r.name.catalog())),
            ("schema_name", text(|r| r.name.schema())),
            ("state", text(|r| Some(&r.lifecycle))),
            (
                "suspended",
                std::sync::Arc::new(BooleanArray::from_iter(
                    rows.iter().map(|r| Some(r.suspended)),
                )) as ArrayRef,
            ),
            ("requested_mode", text(|r| Some(&r.requested))),
            ("refresh_mode", text(|r| Some(&r.chosen))),
            ("target_lag_seconds", number(|r| r.target_lag)),
            ("visible_snapshot", number(|r| r.visible)),
            ("effective_lag_seconds", number(|r| r.effective_lag)),
            ("sla_breach_count", number(|r| Some(r.breaches))),
            ("last_state", text(|r| r.last_state.as_deref())),
            ("refresh_reason", text(|r| r.last_reason.as_deref())),
            ("last_refresh_mode", text(|r| r.last_mode.as_deref())),
        ])
        .map_err(|e| super::engine_error(e.into()))?;
        Ok(batch)
    }
}

/// The properties `CREATE DYNAMIC TABLE` gives and their defaults.
pub(super) const GIVEN: &[super::discovery::Given] = &[
    ("requested_mode", Some("auto")),
    ("target_lag_seconds", None),
];
