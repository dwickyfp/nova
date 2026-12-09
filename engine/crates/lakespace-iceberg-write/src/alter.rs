//! ALTER TABLE: schema and partition evolution (M3-003).
//!
//! Each statement is one metadata-only catalog commit, made while holding
//! the table's commit gate (so it does not race a data commit, and it is
//! refused while a data commit's outcome is unresolved). The commit asserts
//! the schema (or default spec) and the last assigned id it was computed
//! from, so it applies at most once: after an unknown outcome the same
//! request is sent again, and a requirement failure is then resolved by
//! reloading and comparing with the intended result.
//!
//! Supported, on top-level columns:
//! - add an optional column; rename; widen `int -> long`, `float -> double`,
//!   `decimal(p, s) -> decimal(p', s)` with `p' > p`; make a column optional;
//!   drop a column that is not an identifier field or the source of a
//!   current partition field;
//! - add a partition field, or remove one, in a new default spec. Data
//!   files keep the spec they were written with; reads of every snapshot use
//!   that snapshot's schema (time travel).
//!
//! Field ids are never reused: a new column gets `last-column-id + 1`. A
//! change whose result equals an earlier schema or spec (dropping a column
//! that was just added) selects that one, as the catalog would.

use std::collections::BTreeMap;
use std::time::Duration;

use iceberg::spec::{
    FormatVersion, Literal, NestedField, NestedFieldRef, PrimitiveType, Schema, Transform, Type,
    UnboundPartitionField, UnboundPartitionSpec,
};
use iceberg::table::Table;
use iceberg::{Error, ErrorKind, Result, TableIdent, TableRequirement, TableUpdate};
use lakespace_iceberg::legacy;

use crate::intent::GATE_BUSY;
use crate::rest::CommitOutcome;
use crate::txn::{Coordinator, parse_ident};
use crate::values::{DECLARED_TYPES, Declared, DeclaredTypes, declared_property, declared_types};

/// Marker: the change is not allowed on this table.
pub const INVALID_ALTER: &str = "LAKESPACE_INVALID_ALTER";

#[derive(Debug, Clone)]
pub enum SchemaChange {
    /// A new optional column. With `default`, rows written before the
    /// column existed read it (`initial-default`) and writes that omit the
    /// column take it (`write-default`); format version 3 only.
    AddColumn {
        name: String,
        ty: PrimitiveType,
        doc: Option<String>,
        default: Option<Literal>,
        /// A narrower type the writer enforces ([`crate::values`]).
        declared: Option<Declared>,
    },
    RenameColumn {
        from: String,
        to: String,
    },
    WidenColumn {
        name: String,
        to: PrimitiveType,
        declared: Option<Declared>,
    },
    MakeOptional {
        name: String,
    },
    DropColumn {
        name: String,
    },
}

#[derive(Debug, Clone)]
pub enum SpecChange {
    AddField {
        source: String,
        name: String,
        transform: Transform,
    },
    RemoveField {
        name: String,
    },
}

/// What an ALTER produced.
#[derive(Debug, Clone, serde::Serialize)]
pub struct AlterReport {
    pub table: String,
    /// The new current schema id or default spec id.
    pub new_id: i32,
    /// Commit requests sent (more than one after an unknown outcome).
    pub sends: u32,
}

fn invalid(msg: impl std::fmt::Display) -> Error {
    Error::new(ErrorKind::DataInvalid, format!("{INVALID_ALTER}: {msg}"))
}

fn widening_allowed(from: &PrimitiveType, to: &PrimitiveType) -> bool {
    use PrimitiveType::*;
    match (from, to) {
        (Int, Long) | (Float, Double) => true,
        (
            Decimal {
                precision: p1,
                scale: s1,
            },
            Decimal {
                precision: p2,
                scale: s2,
            },
        ) => s1 == s2 && p2 > p1,
        _ => false,
    }
}

/// The new schema after `changes`, validated against `table`.
pub fn evolve_schema(table: &Table, changes: &[SchemaChange]) -> Result<Schema> {
    let md = table.metadata();
    let current = md.current_schema();
    let mut fields: Vec<NestedFieldRef> = current.as_struct().fields().to_vec();
    let mut next_id = md.last_column_id() + 1;
    let identifiers: Vec<i32> = current.identifier_field_ids().collect();
    let partition_sources: Vec<i32> = md
        .default_partition_spec()
        .fields()
        .iter()
        .map(|f| f.source_id)
        .collect();
    let find = |fields: &[NestedFieldRef], name: &str| -> Result<usize> {
        fields
            .iter()
            .position(|f| f.name == name)
            .ok_or_else(|| invalid(format!("no column '{name}'")))
    };
    for change in changes {
        match change {
            SchemaChange::AddColumn {
                name,
                ty,
                doc,
                default,
                declared: _,
            } => {
                if fields.iter().any(|f| &f.name == name) {
                    return Err(invalid(format!("column '{name}' already exists")));
                }
                let mut f = NestedField::optional(next_id, name, Type::Primitive(ty.clone()));
                f.doc = doc.clone();
                if let Some(value) = default {
                    if md.format_version() < FormatVersion::V3 {
                        return Err(invalid(format!(
                            "a DEFAULT for column '{name}' needs format version 3"
                        )));
                    }
                    if !value
                        .as_primitive_literal()
                        .is_some_and(|l| ty.compatible(&l))
                    {
                        return Err(invalid(format!(
                            "the DEFAULT for column '{name}' is not a {ty}"
                        )));
                    }
                    f = f
                        .with_initial_default(value.clone())
                        .with_write_default(value.clone());
                }
                fields.push(f.into());
                next_id += 1;
            }
            SchemaChange::RenameColumn { from, to } => {
                if fields.iter().any(|f| &f.name == to) {
                    return Err(invalid(format!("column '{to}' already exists")));
                }
                let i = find(&fields, from)?;
                let mut f = fields[i].as_ref().clone();
                f.name = to.clone();
                fields[i] = f.into();
            }
            SchemaChange::WidenColumn { name, to, .. } => {
                let i = find(&fields, name)?;
                let mut f = fields[i].as_ref().clone();
                let from = match f.field_type.as_ref() {
                    Type::Primitive(p) => p.clone(),
                    other => return Err(invalid(format!("'{name}' is {other}, not primitive"))),
                };
                if from == *to {
                    continue;
                }
                if !widening_allowed(&from, to) {
                    return Err(invalid(format!(
                        "cannot change '{name}' from {from} to {to}"
                    )));
                }
                f.field_type = Box::new(Type::Primitive(to.clone()));
                fields[i] = f.into();
            }
            SchemaChange::MakeOptional { name } => {
                let i = find(&fields, name)?;
                if identifiers.contains(&fields[i].id) {
                    return Err(invalid(format!("'{name}' is an identifier field")));
                }
                let mut f = fields[i].as_ref().clone();
                f.required = false;
                fields[i] = f.into();
            }
            SchemaChange::DropColumn { name } => {
                let i = find(&fields, name)?;
                let id = fields[i].id;
                if identifiers.contains(&id) {
                    return Err(invalid(format!("'{name}' is an identifier field")));
                }
                if partition_sources.contains(&id) {
                    return Err(invalid(format!(
                        "'{name}' is the source of a current partition field; remove that field first"
                    )));
                }
                fields.remove(i);
            }
        }
    }
    Schema::builder()
        .with_schema_id(md.schemas_iter().map(|s| s.schema_id()).max().unwrap_or(0) + 1)
        .with_identifier_field_ids(identifiers)
        .with_fields(fields)
        .build()
}

/// The new default spec after `changes`. Existing fields keep their ids;
/// new ones get ids from the catalog.
pub fn evolve_spec(table: &Table, changes: &[SpecChange]) -> Result<UnboundPartitionSpec> {
    let md = table.metadata();
    let schema = md.current_schema();
    let mut fields: Vec<UnboundPartitionField> = md
        .default_partition_spec()
        .fields()
        .iter()
        .cloned()
        .map(|f| f.into_unbound())
        .collect();
    let mut next_id = md.last_partition_id() + 1;
    for change in changes {
        match change {
            SpecChange::AddField {
                source,
                name,
                transform,
            } => {
                if fields.iter().any(|f| f.name() == name) {
                    return Err(invalid(format!("partition field '{name}' already exists")));
                }
                let source_id = schema
                    .field_id_by_name(source)
                    .ok_or_else(|| invalid(format!("no column '{source}'")))?;
                if fields
                    .iter()
                    .any(|f| f.source_ids() == [source_id] && f.transform() == *transform)
                {
                    return Err(invalid(format!(
                        "'{source}' is already partitioned by {transform}"
                    )));
                }
                fields.push(
                    UnboundPartitionField::builder()
                        .source_ids(vec![source_id])
                        .field_id(next_id)
                        .name(name.clone())
                        .transform(*transform)
                        .build()?,
                );
                next_id += 1;
            }
            SpecChange::RemoveField { name } => {
                let before = fields.len();
                fields.retain(|f| f.name() != name);
                if fields.len() == before {
                    return Err(invalid(format!("no partition field '{name}'")));
                }
            }
        }
    }
    // The REST spec parser requires `spec-id`; the catalog assigns the final
    // id (`SetDefaultSpec -1` refers to the spec added here).
    let next_spec_id = md
        .partition_specs_iter()
        .map(|s| s.spec_id())
        .max()
        .unwrap_or(0)
        + 1;
    UnboundPartitionSpec::builder()
        .with_spec_id(next_spec_id)
        .add_partition_fields(fields)
        .map(|b| b.build())
}

/// The declared types after `changes`: an added column keeps the type it
/// declares; a dropped or retyped column loses its declaration, so a
/// change to `INT` or `VARCHAR` widens it. Field IDs follow
/// [`evolve_schema`].
pub fn evolve_declared(table: &Table, changes: &[SchemaChange]) -> Result<DeclaredTypes> {
    let md = table.metadata();
    let mut declared = declared_types(md.properties())?;
    let mut ids: BTreeMap<String, i32> = md
        .current_schema()
        .as_struct()
        .fields()
        .iter()
        .map(|f| (f.name.clone(), f.id))
        .collect();
    let mut next_id = md.last_column_id() + 1;
    for change in changes {
        match change {
            SchemaChange::AddColumn {
                name, declared: d, ..
            } => {
                if let Some(d) = d {
                    declared.insert(next_id, *d);
                }
                ids.insert(name.clone(), next_id);
                next_id += 1;
            }
            SchemaChange::RenameColumn { from, to } => {
                if let Some(id) = ids.remove(from) {
                    ids.insert(to.clone(), id);
                }
            }
            SchemaChange::WidenColumn {
                name,
                declared: requested,
                ..
            } => {
                if let Some(id) = ids.get(name) {
                    if let Some(requested) = requested {
                        if declared.get(id) != Some(requested) {
                            return Err(invalid(format!(
                                "cannot narrow the declared type of column {name}"
                            )));
                        }
                    } else {
                        declared.remove(id);
                    }
                }
            }
            SchemaChange::DropColumn { name } => {
                if let Some(id) = ids.remove(name) {
                    declared.remove(&id);
                }
            }
            SchemaChange::MakeOptional { .. } => {}
        }
    }
    Ok(declared)
}

fn same_schema(a: &Schema, b: &Schema) -> bool {
    a.as_struct() == b.as_struct()
}

/// Applies `changes` to `table`'s schema.
pub async fn alter_schema(
    c: &Coordinator,
    table: &str,
    changes: &[SchemaChange],
) -> Result<AlterReport> {
    let ident = parse_ident(table)?;
    gated(c, table, async |c: &Coordinator| {
        let base = c.load(&ident).await?;
        let target = evolve_schema(&base, changes)?;
        let declared = declared_property(&evolve_declared(&base, changes)?);
        let md = base.metadata();
        let requirements = vec![
            TableRequirement::UuidMatch { uuid: md.uuid() },
            TableRequirement::CurrentSchemaIdMatch {
                current_schema_id: md.current_schema_id(),
            },
            TableRequirement::LastAssignedFieldIdMatch {
                last_assigned_field_id: md.last_column_id(),
            },
        ];
        // The catalog reuses an identical earlier schema instead of adding
        // it again (dropping a column just added), so select that one.
        let mut updates = match md.schemas_iter().find(|s| same_schema(s, &target)) {
            Some(existing) => vec![TableUpdate::SetCurrentSchema {
                schema_id: existing.schema_id(),
            }],
            None => vec![
                TableUpdate::AddSchema {
                    schema: target.clone(),
                },
                TableUpdate::SetCurrentSchema { schema_id: -1 },
            ],
        };
        // Declared types change in the same commit as the schema.
        if legacy::get(md.properties(), DECLARED_TYPES) != declared.as_ref() {
            updates.push(match &declared {
                Some(value) => TableUpdate::SetProperties {
                    updates: [(DECLARED_TYPES.to_string(), value.clone())].into(),
                },
                None => TableUpdate::RemoveProperties {
                    removals: legacy::removals(DECLARED_TYPES),
                },
            });
        }
        let landed = |t: &Table| {
            let s = t.metadata().current_schema();
            (same_schema(s, &target)
                && legacy::get(t.metadata().properties(), DECLARED_TYPES) == declared.as_ref())
            .then_some(s.schema_id())
        };
        send(c, &ident, table, requirements, updates, landed).await
    })
    .await
}

/// Applies `changes` to `table`'s default partition spec.
pub async fn alter_partitioning(
    c: &Coordinator,
    table: &str,
    changes: &[SpecChange],
) -> Result<AlterReport> {
    let ident = parse_ident(table)?;
    gated(c, table, async |c: &Coordinator| {
        let base = c.load(&ident).await?;
        let target = evolve_spec(&base, changes)?;
        let md = base.metadata();
        let requirements = vec![
            TableRequirement::UuidMatch { uuid: md.uuid() },
            TableRequirement::DefaultSpecIdMatch {
                default_spec_id: md.default_partition_spec_id(),
            },
            TableRequirement::LastAssignedPartitionIdMatch {
                last_assigned_partition_id: md.last_partition_id(),
            },
        ];
        // Likewise an identical earlier spec (same field ids) is reused.
        let fields_of =
            |spec: &iceberg::spec::PartitionSpec| -> Vec<(i32, String, Transform, i32)> {
                spec.fields()
                    .iter()
                    .map(|f| (f.field_id, f.name.clone(), f.transform, f.source_id))
                    .collect()
            };
        let target_fields: Vec<(i32, String, Transform, i32)> = target
            .fields()
            .iter()
            .map(|f| {
                (
                    f.field_id().unwrap_or(-1),
                    f.name().to_string(),
                    f.transform(),
                    f.source_ids()[0],
                )
            })
            .collect();
        let updates = match md
            .partition_specs_iter()
            .find(|s| fields_of(s) == target_fields)
        {
            Some(existing) => vec![TableUpdate::SetDefaultSpec {
                spec_id: existing.spec_id(),
            }],
            None => vec![
                TableUpdate::AddSpec {
                    spec: target.clone(),
                },
                TableUpdate::SetDefaultSpec { spec_id: -1 },
            ],
        };
        let want: Vec<(String, Transform, i32)> = target
            .fields()
            .iter()
            .map(|f| (f.name().to_string(), f.transform(), f.source_ids()[0]))
            .collect();
        let landed = move |t: &Table| {
            let spec = t.metadata().default_partition_spec();
            let got: Vec<(String, Transform, i32)> = spec
                .fields()
                .iter()
                .map(|f| (f.name.clone(), f.transform, f.source_id))
                .collect();
            (got == want).then_some(spec.spec_id())
        };
        send(c, &ident, table, requirements, updates, landed).await
    })
    .await
}

/// Sends one metadata commit, resending after an unknown outcome (safe: the
/// requirements let it apply at most once), and resolves a requirement
/// failure by checking whether the intended result is already there.
async fn send(
    c: &Coordinator,
    ident: &TableIdent,
    table: &str,
    requirements: Vec<TableRequirement>,
    updates: Vec<TableUpdate>,
    landed: impl Fn(&Table) -> Option<i32>,
) -> Result<AlterReport> {
    let mut sends = 0;
    let mut unknown = false;
    loop {
        sends += 1;
        let outcome = c
            .port
            .commit(ident, requirements.clone(), updates.clone())
            .await?;
        match outcome {
            CommitOutcome::Committed => {
                let t = c.load(ident).await?;
                let new_id = landed(&t).ok_or_else(|| {
                    Error::new(
                        ErrorKind::Unexpected,
                        "the catalog accepted the change but the table does not show it",
                    )
                })?;
                return Ok(AlterReport {
                    table: table.to_string(),
                    new_id,
                    sends,
                });
            }
            CommitOutcome::Unknown(m) if sends < 4 => {
                log::warn!("ALTER of {table}: outcome unknown ({m}); sending again");
                unknown = true;
            }
            CommitOutcome::Unknown(m) => {
                return Err(Error::new(
                    ErrorKind::Unexpected,
                    format!("ALTER of {table}: outcome unknown after {sends} sends: {m}"),
                ));
            }
            CommitOutcome::Conflict(m) => {
                let t = c.load(ident).await?;
                if unknown && let Some(new_id) = landed(&t) {
                    return Ok(AlterReport {
                        table: table.to_string(),
                        new_id,
                        sends,
                    });
                }
                return Err(Error::new(
                    ErrorKind::DataInvalid,
                    format!(
                        "{}: {table} changed concurrently: {m}",
                        crate::producer::CONFLICT
                    ),
                ));
            }
        }
    }
}

/// Runs `f` holding `table`'s commit gate (bounded wait while busy).
async fn gated(
    c: &Coordinator,
    table: &str,
    f: impl AsyncFnOnce(&Coordinator) -> Result<AlterReport>,
) -> Result<AlterReport> {
    let holder = format!("ddl-{}", uuid::Uuid::now_v7());
    let started = std::time::Instant::now();
    let mut delay = Duration::from_millis(50);
    let lease = loop {
        match c.store.acquire_gate(table, &holder).await {
            Ok(l) => break l,
            Err(e)
                if e.to_string().contains(GATE_BUSY)
                    && started.elapsed() < Duration::from_secs(120) =>
            {
                tokio::time::sleep(delay).await;
                delay = (delay * 2).min(Duration::from_secs(2));
            }
            Err(e) => return Err(e),
        }
    };
    let r = f(c).await;
    if let Err(e) = c.store.release(table, lease).await {
        log::warn!("commit gate of {table} not released after ALTER: {e}");
    }
    r
}

/// Sets `properties` on `table` (other properties are kept).
pub async fn set_properties(
    c: &Coordinator,
    table: &str,
    properties: &BTreeMap<String, String>,
) -> Result<AlterReport> {
    let ident = parse_ident(table)?;
    gated(c, table, async |c: &Coordinator| {
        let base = c.load(&ident).await?;
        let requirements = vec![TableRequirement::UuidMatch {
            uuid: base.metadata().uuid(),
        }];
        let updates = vec![TableUpdate::SetProperties {
            updates: properties.clone().into_iter().collect(),
        }];
        let landed = |t: &Table| {
            let p = t.metadata().properties();
            properties
                .iter()
                .all(|(k, v)| p.get(k) == Some(v))
                .then_some(0)
        };
        send(c, &ident, table, requirements, updates, landed).await
    })
    .await
}
