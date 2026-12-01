//! SQL admission for native dynamic tables.
use super::{NovaSession, ddl, policy, views};
use crate::ast::{Create, CreateBody, DurationUnit, PropertyValue};
use crate::error::{ErrorCode, NovaError, Result};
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

impl NovaSession {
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
                                NovaError::new(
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
        if mode == "incremental" {
            return Err(ddl::unsupported("incremental refresh for this query"));
        }
        let query = spec.query.to_string();
        let plan = self
            .plan(&crate::NovaParser::new().parse_one(&query)?)
            .await?;
        let fields = plan.schema().fields();
        if !spec.columns.is_empty() && spec.columns.len() != fields.len() {
            return Err(NovaError::new(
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
                return Err(NovaError::new(
                    ErrorCode::InvalidProperty,
                    "dynamic table output column names must be unique",
                ));
            }
            let data_type = super::types::nova_type(field)
                .ok_or_else(|| ddl::unsupported("this dynamic table column type"))?;
            columns.push(ddl::NewColumn {
                name,
                data_type,
                nullable: field.is_nullable(),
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
