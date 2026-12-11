//! The LakeSpace-owned scan task message.
//!
//! Version 1 of the descriptor shipped iceberg-rust's `FileScanTask` as serde
//! JSON for every range, which repeated the schema, partition spec and delete
//! files in each range and tied the plan format to iceberg-rust's internal
//! serde layout. Version 2 ships typed fields instead:
//!
//! - the schema, partition specs, name mapping, projected field ids and the
//!   pruning predicate once per scan;
//! - every delete file once per scan, referenced from ranges by index;
//! - per range only what differs: path, byte range, sequence numbers,
//!   partition values and delete indexes.
//!
//! The planner rebuilds every task from its message before the plan leaves the
//! scheduler and checks that it equals the task iceberg-rust planned, so a
//! field this module forgets fails planning instead of changing results.

use std::collections::HashMap;
use std::sync::Arc;

use datafusion::error::{DataFusionError, Result};
use iceberg::expr::{Bind, BoundPredicate, Predicate};
use iceberg::scan::{FileScanTask, FileScanTaskDeleteFile};
use iceberg::spec::{
    DataContentType, DataFileFormat, Literal, NameMapping, PartitionSpec, Schema, SchemaRef,
    Struct, Type,
};

use crate::descriptor::{
    DELETE_EQUALITY, DELETE_POSITION, DeleteFileRef, FORMAT_PARQUET, FORMAT_PUFFIN,
    PartitionSpecEntry, ScanDescriptor, ScanWork,
};
use crate::planner::ice;

/// Fields of one data file's task that every range of that file shares.
#[derive(Debug, Clone)]
pub struct TaskFields {
    pub file_size_in_bytes: u64,
    pub record_count: Option<u64>,
    pub first_row_id: Option<i64>,
    pub data_sequence_number: Option<i64>,
    pub partition_spec_id: i32,
    pub partition_json: String,
    pub delete_indexes: Vec<u32>,
}

/// Builds the shared parts of a descriptor while the planner walks its tasks.
#[derive(Default)]
pub struct TaskEncoder {
    schema: Option<SchemaRef>,
    read_field_ids: Option<Vec<i32>>,
    name_mapping_json: String,
    specs: HashMap<i32, Arc<PartitionSpec>>,
    deletes: Vec<DeleteFileRef>,
    delete_index: HashMap<(String, Option<u64>), u32>,
}

impl TaskEncoder {
    pub fn new(schema: SchemaRef) -> Self {
        Self {
            schema: Some(schema),
            ..Self::default()
        }
    }

    /// Registers one planned task and returns its per-file fields.
    pub fn add(&mut self, task: &FileScanTask) -> Result<TaskFields> {
        let schema = self.schema.as_ref().expect("constructed with a schema");
        if task.schema() != schema.as_ref() {
            return Err(internal("a task was planned with another schema"));
        }
        match &self.read_field_ids {
            None => self.read_field_ids = Some(task.project_field_ids().to_vec()),
            Some(ids) if ids.as_slice() != task.project_field_ids() => {
                return Err(internal("tasks of one scan project different fields"));
            }
            Some(_) => {}
        }
        if let Some(mapping) = task.name_mapping() {
            let json = to_json(mapping.as_ref())?;
            if self.name_mapping_json.is_empty() {
                self.name_mapping_json = json;
            } else if self.name_mapping_json != json {
                return Err(internal("tasks of one scan use different name mappings"));
            }
        }
        let spec = task
            .partition_spec()
            .ok_or_else(|| internal("a task has no partition spec"))?;
        self.specs
            .entry(spec.spec_id())
            .or_insert_with(|| spec.clone());
        let partition_json = match task.partition() {
            None => String::new(),
            Some(values) => {
                let ty = Type::Struct(spec.partition_type(schema).map_err(ice)?);
                Literal::Struct(values.clone())
                    .try_into_json(&ty)
                    .map_err(ice)?
                    .to_string()
            }
        };
        let mut delete_indexes = Vec::with_capacity(task.deletes().len());
        for d in task.deletes() {
            let key = (d.file_path().to_string(), d.content_offset());
            let next = self.deletes.len() as u32;
            let index = *self.delete_index.entry(key).or_insert(next);
            if index == next {
                self.deletes.push(delete_ref(d)?);
            }
            delete_indexes.push(index);
        }
        Ok(TaskFields {
            file_size_in_bytes: task.file_size_in_bytes(),
            record_count: task.record_count(),
            first_row_id: task.first_row_id(),
            data_sequence_number: task.data_sequence_number(),
            partition_spec_id: spec.spec_id(),
            partition_json,
            delete_indexes,
        })
    }

    /// Writes the shared parts into `descriptor`.
    pub fn finish(
        self,
        predicate: Option<&Predicate>,
        descriptor: &mut ScanDescriptor,
    ) -> Result<()> {
        let schema = self.schema.expect("constructed with a schema");
        descriptor.iceberg_schema_json = to_json(schema.as_ref())?;
        let mut specs: Vec<_> = self.specs.into_values().collect();
        specs.sort_by_key(|s| s.spec_id());
        descriptor.partition_specs = specs
            .iter()
            .map(|s| {
                Ok(PartitionSpecEntry {
                    spec_id: s.spec_id(),
                    spec_json: to_json(s.as_ref())?,
                })
            })
            .collect::<Result<_>>()?;
        descriptor.delete_files = self.deletes;
        descriptor.name_mapping_json = self.name_mapping_json;
        descriptor.read_field_ids = self.read_field_ids.unwrap_or_default();
        // The reader rewrites NOT away too; doing it here keeps tasks identical
        // to the ones TableScan builds.
        descriptor.predicate_json = match predicate {
            Some(p) => to_json(&p.clone().rewrite_not())?,
            None => String::new(),
        };
        Ok(())
    }
}

/// Rebuilds iceberg-rust tasks from a descriptor (executor side).
pub struct TaskDecoder {
    schema: SchemaRef,
    specs: HashMap<i32, (Arc<PartitionSpec>, Type)>,
    deletes: Vec<FileScanTaskDeleteFile>,
    predicate: Option<BoundPredicate>,
    name_mapping: Option<Arc<NameMapping>>,
    read_field_ids: Vec<i32>,
}

impl TaskDecoder {
    pub fn new(d: &ScanDescriptor) -> Result<Self> {
        let schema: SchemaRef = Arc::new(from_json::<Schema>(&d.iceberg_schema_json, "schema")?);
        let mut specs = HashMap::new();
        for entry in &d.partition_specs {
            let spec: PartitionSpec = from_json(&entry.spec_json, "partition spec")?;
            if spec.spec_id() != entry.spec_id {
                return Err(internal("partition spec id does not match its entry"));
            }
            let ty = Type::Struct(spec.partition_type(&schema).map_err(ice)?);
            specs.insert(entry.spec_id, (Arc::new(spec), ty));
        }
        let deletes = d
            .delete_files
            .iter()
            .map(delete_file)
            .collect::<Result<Vec<_>>>()?;
        let predicate = if d.predicate_json.is_empty() {
            None
        } else {
            let p: Predicate = from_json(&d.predicate_json, "predicate")?;
            Some(p.bind(schema.clone(), true).map_err(ice)?)
        };
        let name_mapping = if d.name_mapping_json.is_empty() {
            None
        } else {
            Some(Arc::new(from_json::<NameMapping>(
                &d.name_mapping_json,
                "name mapping",
            )?))
        };
        Ok(Self {
            schema,
            specs,
            deletes,
            predicate,
            name_mapping,
            read_field_ids: d.read_field_ids.clone(),
        })
    }

    /// The iceberg-rust task for one range.
    pub fn task(&self, w: &ScanWork) -> Result<FileScanTask> {
        let (spec, ty) = self
            .specs
            .get(&w.partition_spec_id)
            .ok_or_else(|| internal("range names an unknown partition spec"))?;
        let partition = if w.partition_json.is_empty() {
            None
        } else {
            let json: serde_json::Value = serde_json::from_str(&w.partition_json)
                .map_err(|e| internal(&format!("bad partition values: {e}")))?;
            match Literal::try_from_json(json, ty).map_err(ice)? {
                Some(Literal::Struct(s)) => Some(s),
                None => Some(Struct::empty()),
                Some(_) => return Err(internal("partition values are not a struct")),
            }
        };
        let mut deletes = Vec::with_capacity(w.delete_indexes.len());
        for &i in &w.delete_indexes {
            let d = self
                .deletes
                .get(i as usize)
                .ok_or_else(|| internal("range refers to a delete file that is not in the plan"))?;
            if d.file_format() == DataFileFormat::Puffin
                && d.referenced_data_file() != Some(w.data_file_path.as_str())
            {
                return Err(DataFusionError::Plan(
                    "LAKESPACE_INVALID_DELETE_FILE: deletion vector applied to another data file"
                        .into(),
                ));
            }
            deletes.push(d.clone());
        }
        FileScanTask::builder()
            .with_file_size_in_bytes(w.file_size_in_bytes)
            .with_start(w.start)
            .with_length(w.length)
            .with_record_count(w.record_count)
            .with_first_row_id(w.first_row_id)
            .with_data_sequence_number(w.data_sequence_number)
            .with_data_file_path(w.data_file_path.clone())
            .with_data_file_format(DataFileFormat::Parquet)
            .with_schema(self.schema.clone())
            .with_project_field_ids(self.read_field_ids.clone())
            .with_predicate(self.predicate.clone())
            .with_deletes(deletes)
            .with_partition(partition)
            .with_partition_spec(Some(spec.clone()))
            .with_name_mapping(self.name_mapping.clone())
            .with_case_sensitive(true)
            .build()
            .map_err(ice)
    }

    /// Every delete file the plan lists, for storage checks.
    pub fn delete_files(&self) -> &[FileScanTaskDeleteFile] {
        &self.deletes
    }
}

/// Fails unless `rebuilt` is the task iceberg-rust planned, with the range's
/// `start` and `length` and the fields the plan deliberately omits.
pub fn check_round_trip(original: &FileScanTask, rebuilt: &FileScanTask) -> Result<()> {
    let mut want = comparable(original)?;
    let got = comparable(rebuilt)?;
    let obj = want
        .as_object_mut()
        .ok_or_else(|| internal("task is not an object"))?;
    obj.insert("start".into(), rebuilt.start().into());
    obj.insert("length".into(), rebuilt.length().into());
    match rebuilt.record_count() {
        Some(n) => obj.insert("record_count".into(), n.into()),
        None => obj.remove("record_count"),
    };
    if want != got {
        return Err(internal(&format!(
            "scan task for {} does not survive the LakeSpace task message",
            original.data_file_path()
        )));
    }
    Ok(())
}

/// A task as JSON, without what reading rows does not need (sort metadata,
/// column statistics and the unified partition type, only for the
/// `_partition` column, never projected) and with every set in one order.
fn comparable(task: &FileScanTask) -> Result<serde_json::Value> {
    let mut value = serde_json::to_value(task).map_err(|e| internal(&e.to_string()))?;
    if let Some(o) = value.as_object_mut() {
        for key in [
            "unified_partition_type",
            "sort_order_id",
            "sort_order",
            "column_stats",
        ] {
            o.remove(key);
        }
    }
    sort_sets(&mut value);
    Ok(value)
}

/// A schema keeps its identifier fields as a set and serializes them in hash
/// order, which differs between two equal schemas; sorted, equal sets compare
/// equal.
fn sort_sets(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Object(o) => {
            for (key, inner) in o.iter_mut() {
                if key == "identifier-field-ids"
                    && let serde_json::Value::Array(ids) = inner
                {
                    ids.sort_by_key(|id| id.as_i64());
                } else {
                    sort_sets(inner);
                }
            }
        }
        serde_json::Value::Array(items) => items.iter_mut().for_each(sort_sets),
        _ => {}
    }
}

fn delete_ref(d: &FileScanTaskDeleteFile) -> Result<DeleteFileRef> {
    let content = match d.file_type() {
        DataContentType::PositionDeletes => DELETE_POSITION,
        DataContentType::EqualityDeletes => DELETE_EQUALITY,
        other => return Err(internal(&format!("{other:?} is not a delete file"))),
    };
    let format = match d.file_format() {
        DataFileFormat::Parquet => FORMAT_PARQUET,
        DataFileFormat::Puffin => FORMAT_PUFFIN,
        other => {
            return Err(DataFusionError::NotImplemented(format!(
                "LAKESPACE_UNSUPPORTED_DELETE_FORMAT: {other:?} delete files are not supported"
            )));
        }
    };
    Ok(DeleteFileRef {
        file_path: d.file_path().to_string(),
        file_size_in_bytes: d.file_size_in_bytes(),
        content,
        format,
        partition_spec_id: d.partition_spec_id(),
        equality_ids: d.equality_ids().map(<[i32]>::to_vec).unwrap_or_default(),
        has_equality_ids: d.equality_ids().is_some(),
        referenced_data_file: d.referenced_data_file().map(str::to_string),
        content_offset: d.content_offset(),
        content_size_in_bytes: d.content_size_in_bytes(),
        record_count: d.record_count(),
    })
}

fn delete_file(r: &DeleteFileRef) -> Result<FileScanTaskDeleteFile> {
    let file_type = match r.content {
        DELETE_POSITION => DataContentType::PositionDeletes,
        DELETE_EQUALITY => DataContentType::EqualityDeletes,
        _ => return Err(internal("unknown delete content")),
    };
    let file_format = match r.format {
        FORMAT_PARQUET => DataFileFormat::Parquet,
        FORMAT_PUFFIN => DataFileFormat::Puffin,
        _ => return Err(internal("unknown delete file format")),
    };
    FileScanTaskDeleteFile::builder()
        .with_file_path(r.file_path.clone())
        .with_file_size_in_bytes_opt(r.file_size_in_bytes)
        .with_file_type(file_type)
        .with_file_format(file_format)
        .with_partition_spec_id(r.partition_spec_id)
        .with_equality_ids(r.has_equality_ids.then(|| r.equality_ids.clone()))
        .with_referenced_data_file(r.referenced_data_file.clone())
        .with_content_offset(r.content_offset)
        .with_content_size_in_bytes(r.content_size_in_bytes)
        .with_record_count(r.record_count)
        .build()
        .map_err(ice)
}

fn to_json<T: serde::Serialize>(v: &T) -> Result<String> {
    serde_json::to_string(v).map_err(|e| internal(&format!("cannot encode: {e}")))
}

fn from_json<T: serde::de::DeserializeOwned>(s: &str, what: &str) -> Result<T> {
    serde_json::from_str(s).map_err(|e| internal(&format!("bad {what} in plan: {e}")))
}

fn internal(msg: &str) -> DataFusionError {
    DataFusionError::Internal(format!("LAKESPACE_SCAN_TASK: {msg}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Two equal schemas can list their identifier fields in different
    /// orders; the round-trip check must not tell them apart.
    #[test]
    fn identifier_field_sets_compare_in_one_order() {
        let mut a = serde_json::json!({
            "schema": {"identifier-field-ids": [2, 1], "fields": [{"id": 1}, {"id": 2}]}
        });
        let mut b = serde_json::json!({
            "schema": {"identifier-field-ids": [1, 2], "fields": [{"id": 1}, {"id": 2}]}
        });
        sort_sets(&mut a);
        sort_sets(&mut b);
        assert_eq!(a, b);
        // Other arrays keep their order.
        let mut c = serde_json::json!({"fields": [{"id": 2}, {"id": 1}]});
        sort_sets(&mut c);
        assert_eq!(c["fields"][0]["id"], 2);
    }
}
