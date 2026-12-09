//! LakeSpace's snapshot producer.
//!
//! iceberg-rust keeps its producer and `TransactionAction` crate-private, so
//! LakeSpace builds snapshots from public spec types: it writes new manifests,
//! rewrites manifests that lose entries (marking them DELETED and keeping the
//! rest EXISTING), writes the manifest list (assigning v3 `first_row_id`s),
//! and returns the REST updates and requirements for one commit attempt.
//! Modeled on upstream `write_snapshot_commit`; design references only.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::time::{SystemTime, UNIX_EPOCH};

use iceberg::spec::{
    DataContentType, DataFile, DataFileFormat, FormatVersion, MAIN_BRANCH, ManifestContentType,
    ManifestFile, ManifestListWriter, ManifestWriterBuilder, Operation, Snapshot,
    SnapshotReference, SnapshotRetention, SnapshotSummaryCollector, Summary,
};
use iceberg::table::Table;
use iceberg::{Error, ErrorKind, Result, TableRequirement, TableUpdate};
use lakespace_iceberg::legacy;
use uuid::Uuid;

/// Summary property that marks a snapshot as the commit of one LakeSpace transaction.
pub const TXN_PROPERTY: &str = "lakespace.txn-id";
/// Error prefix for changes that no longer apply to the current table.
pub const CONFLICT: &str = "LAKESPACE_WRITE_CONFLICT";

/// One live manifest entry of the current snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveEntry {
    pub file: DataFile,
    /// `DataFile` keeps its spec id private; the manifest's spec is the file's spec.
    pub spec_id: i32,
    pub snapshot_id: i64,
    pub sequence_number: i64,
    pub file_sequence_number: i64,
}

/// Every live data and delete file of the table's current snapshot.
#[derive(Debug, Clone, Default)]
pub struct LiveFiles {
    pub data: Vec<LiveEntry>,
    pub deletes: Vec<LiveEntry>,
}

impl LiveFiles {
    pub fn data_file(&self, path: &str) -> Option<&LiveEntry> {
        self.data.iter().find(|e| e.file.file_path() == path)
    }

    /// The live deletion vector of `data_file`, if any.
    pub fn dv_for(&self, data_file: &str) -> Option<&LiveEntry> {
        self.deletes.iter().find(|e| {
            e.file.file_format() == DataFileFormat::Puffin
                && e.file.referenced_data_file().as_deref() == Some(data_file)
        })
    }
}

/// Identity of a delete entry: DVs share one Puffin file, so the blob offset
/// is part of the key.
pub fn delete_key(f: &DataFile) -> String {
    format!("{}#{}", f.file_path(), f.content_offset().unwrap_or(-1))
}

pub async fn live_files(table: &Table) -> Result<LiveFiles> {
    live_files_at(table, table.metadata().snapshot_for_ref(MAIN_BRANCH)).await
}

pub(crate) async fn live_files_at(
    table: &Table,
    snapshot: Option<&iceberg::spec::SnapshotRef>,
) -> Result<LiveFiles> {
    let mut live = LiveFiles::default();
    let Some(snapshot) = snapshot else {
        return Ok(live);
    };
    let list = table.manifest_list_reader(snapshot).load().await?;
    for mf in list.entries() {
        let manifest = table.manifest_reader().read(mf).await?;
        for entry in manifest.entries() {
            if !entry.is_alive() {
                continue;
            }
            let e = LiveEntry {
                file: entry.data_file().clone(),
                spec_id: mf.partition_spec_id,
                snapshot_id: entry.snapshot_id().unwrap_or_default(),
                sequence_number: entry.sequence_number().unwrap_or_default(),
                file_sequence_number: entry.file_sequence_number.unwrap_or_default(),
            };
            match mf.content {
                ManifestContentType::Data => live.data.push(e),
                ManifestContentType::Deletes => live.deletes.push(e),
            }
        }
    }
    Ok(live)
}

/// A new file with the partition spec it was written for.
#[derive(Debug, Clone)]
pub struct SpecFile {
    pub file: DataFile,
    pub spec_id: i32,
}

/// The files one snapshot adds and removes.
#[derive(Debug, Clone, Default)]
pub struct Change {
    pub operation: Option<Operation>,
    pub added_data: Vec<SpecFile>,
    /// Paths of live data files to remove.
    pub removed_data: BTreeSet<String>,
    /// New delete files (v3: deletion vectors).
    pub added_deletes: Vec<SpecFile>,
    /// [`delete_key`]s of live delete files to remove.
    pub removed_deletes: BTreeSet<String>,
    /// For rewrites: the sequence number the change was computed at. A delete
    /// that applies to a removed data file and is newer than this was added
    /// concurrently; committing would resurrect its rows, so it is a conflict.
    pub validate_deletes_after: Option<i64>,
    /// A result computed against a bound target may commit only on that base.
    pub write_base: Option<WriteBase>,
    /// Rewrite small manifests of the parent (M4-007). Applied to whatever
    /// parent the attempt is produced on, so concurrent commits never
    /// conflict with it.
    pub rewrite_manifests: Option<ManifestRewrite>,
    /// Extra snapshot summary properties every attempt carries (the change
    /// marker of a tracked table, [`crate::changes`]).
    pub summary: BTreeMap<String, String>,
}

/// Stable LakeSpace object ID of a managed refresh target.
pub const DYNAMIC_OBJECT: &str = "lakespace.dynamic-table.object-id";

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct WriteBase {
    pub table_uuid: String,
    pub schema_id: i32,
    pub snapshot_id: Option<i64>,
}

/// The base against which a dynamic refresh was evaluated.
pub type RefreshBase = WriteBase;

impl WriteBase {
    pub fn from_table(table: &Table) -> Self {
        let md = table.metadata();
        Self {
            table_uuid: md.uuid().to_string(),
            schema_id: md.current_schema_id(),
            snapshot_id: md.snapshot_for_ref(MAIN_BRANCH).map(|s| s.snapshot_id()),
        }
    }

    pub(crate) fn verify(&self, table: &Table) -> Result<()> {
        if self != &Self::from_table(table) {
            return Err(conflict("the bound write target changed".into()));
        }
        Ok(())
    }

    pub(crate) fn verify_table(&self, table: &Table) -> Result<()> {
        if self.table_uuid != table.metadata().uuid().to_string() {
            return Err(Error::new(
                ErrorKind::DataInvalid,
                "the bound write target was replaced",
            ));
        }
        Ok(())
    }
}

/// A manifest rewrite: per (content, spec), manifests smaller than
/// `target_bytes` are merged, their live entries sorted by partition and
/// written into manifests of about `target_bytes`, when there are at least
/// `min_manifests` of them. Entries keep their snapshot id, sequence
/// numbers and (v3) first row id; deleted entries are dropped.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct ManifestRewrite {
    pub target_bytes: u64,
    pub min_manifests: usize,
}

/// Summary properties of a manifest rewrite (named as Iceberg Java's).
pub const MANIFESTS_REPLACED: &str = "manifests-replaced";
pub const MANIFESTS_CREATED: &str = "manifests-created";
pub const MANIFESTS_KEPT: &str = "manifests-kept";
pub const ENTRIES_PROCESSED: &str = "entries-processed";

/// Manifests a [`ManifestRewrite`] would merge, per (content, spec): only
/// groups with at least `min_manifests` small manifests.
pub fn manifest_rewrite_groups(
    manifests: &[ManifestFile],
    r: &ManifestRewrite,
) -> BTreeMap<(u8, i32), Vec<ManifestFile>> {
    let mut groups: BTreeMap<(u8, i32), Vec<ManifestFile>> = BTreeMap::new();
    for mf in manifests {
        if (mf.manifest_length.max(0) as u64) < r.target_bytes {
            let content = match mf.content {
                ManifestContentType::Data => 0,
                ManifestContentType::Deletes => 1,
            };
            groups
                .entry((content, mf.partition_spec_id))
                .or_default()
                .push(mf.clone());
        }
    }
    groups.retain(|_, v| v.len() >= r.min_manifests.max(2));
    groups
}

impl Change {
    pub fn operation(&self) -> Operation {
        if let Some(op) = &self.operation {
            return op.clone();
        }
        let adds = !self.added_data.is_empty();
        let removes = !self.removed_data.is_empty();
        let deletes = !self.added_deletes.is_empty() || !self.removed_deletes.is_empty();
        match (adds, removes, deletes) {
            (true, false, false) => Operation::Append,
            (false, _, true) | (false, true, false) => Operation::Delete,
            _ => Operation::Overwrite,
        }
    }
}

/// The result of producing one commit attempt.
#[derive(Debug)]
pub struct Produced {
    pub snapshot_id: i64,
    pub parent_snapshot_id: Option<i64>,
    pub sequence_number: i64,
    pub requirements: Vec<TableRequirement>,
    pub updates: Vec<TableUpdate>,
    /// Manifests and the manifest list written for this attempt.
    pub written: Vec<String>,
    /// v3: the row-id range this snapshot assigned.
    pub row_range: Option<(u64, u64)>,
}

fn conflict(msg: String) -> Error {
    Error::new(ErrorKind::DataInvalid, format!("{CONFLICT}: {msg}"))
}

fn new_snapshot_id(table: &Table) -> i64 {
    loop {
        let id = (Uuid::new_v4().as_u128() as u64 & i64::MAX as u64) as i64;
        if id != 0 && table.metadata().snapshot_by_id(id).is_none() {
            return id;
        }
    }
}

/// Builds the snapshot for `change` on top of the table's current `main`.
pub async fn produce(
    table: &Table,
    change: &Change,
    properties: &BTreeMap<String, String>,
    commit_uuid: Uuid,
    attempt: u32,
) -> Result<Produced> {
    let metadata = table.metadata();
    let fv = metadata.format_version();
    if fv == FormatVersion::V1 {
        return Err(Error::new(
            ErrorKind::FeatureUnsupported,
            "format v1 writes",
        ));
    }
    let file_io = table.file_io();
    let parent = metadata.snapshot_for_ref(MAIN_BRANCH).cloned();
    let parent_id = parent.as_ref().map(|s| s.snapshot_id());
    if let Some(base) = &change.write_base {
        base.verify(table)?;
    }
    let snapshot_id = new_snapshot_id(table);
    let seq = metadata.next_sequence_number();
    let schema = metadata.current_schema().clone();
    let meta_dir = format!("{}/metadata", metadata.location().trim_end_matches('/'));
    let mut written = Vec::new();
    let mut n = 0;
    let mut next_path = |written: &mut Vec<String>| {
        let p = format!("{meta_dir}/{commit_uuid}-a{attempt}-m{n}.avro");
        n += 1;
        written.push(p.clone());
        p
    };

    // Validate the change against the live files of `main`.
    let live = live_files(table).await?;
    for path in &change.removed_data {
        if live.data_file(path).is_none() {
            return Err(conflict(format!("data file {path} is no longer live")));
        }
    }
    let live_delete_keys: BTreeSet<String> =
        live.deletes.iter().map(|e| delete_key(&e.file)).collect();
    for key in &change.removed_deletes {
        if !live_delete_keys.contains(key) {
            return Err(conflict(format!("delete file {key} is no longer live")));
        }
    }
    for dv in change
        .added_deletes
        .iter()
        .map(|f| &f.file)
        .filter(|f| f.file_format() == DataFileFormat::Puffin)
    {
        let target = dv.referenced_data_file().unwrap_or_default();
        if live.data_file(&target).is_none() || change.removed_data.contains(&target) {
            return Err(conflict(format!("DV targets {target}, which is not live")));
        }
        // v3 allows one DV per data file: the previous one must be merged and removed.
        if let Some(old) = live.dv_for(&target)
            && !change.removed_deletes.contains(&delete_key(&old.file))
        {
            return Err(conflict(format!(
                "{target} gained a deletion vector concurrently"
            )));
        }
    }

    // Every added delete scoped to one data file (v2 position deletes, v3
    // DVs) needs that file still live, and, for a change computed at
    // `validate_deletes_after`, no delete applying to it added since: two
    // concurrent row-level changes of the same file would otherwise both
    // commit (a lost update, or a row updated twice into two new versions).
    for d in &change.added_deletes {
        let Some(target) = crate::files::scoped_data_file(&d.file) else {
            continue;
        };
        let Some(entry) = live.data_file(&target) else {
            return Err(conflict(format!(
                "a delete file targets {target}, which is no longer live"
            )));
        };
        if change.removed_data.contains(&target) {
            return Err(conflict(format!(
                "a delete file targets {target}, which this change removes"
            )));
        }
        let Some(after) = change.validate_deletes_after else {
            continue;
        };
        for other in &live.deletes {
            if other.sequence_number <= after
                || change.removed_deletes.contains(&delete_key(&other.file))
            {
                continue;
            }
            let applies = match crate::files::scoped_data_file(&other.file) {
                Some(r) => r == target,
                None => {
                    other.spec_id == entry.spec_id
                        && other.file.partition() == entry.file.partition()
                }
            };
            if applies {
                return Err(conflict(format!(
                    "{} was added to {target} after the change was computed",
                    other.file.file_path()
                )));
            }
        }
    }

    if let Some(after) = change.validate_deletes_after {
        for path in &change.removed_data {
            let Some(target) = live.data_file(path) else {
                continue;
            };
            for d in &live.deletes {
                if change.removed_deletes.contains(&delete_key(&d.file))
                    || d.sequence_number <= after
                {
                    continue;
                }
                let applies = match crate::files::scoped_data_file(&d.file) {
                    Some(r) => &r == path,
                    // Partition-scoped deletes: same spec and partition.
                    None => {
                        d.spec_id == target.spec_id && d.file.partition() == target.file.partition()
                    }
                };
                if applies {
                    return Err(conflict(format!(
                        "{} was added to {path} after the change was computed",
                        d.file.file_path()
                    )));
                }
            }
        }
    }

    let build = |path: String, spec_id: i32, content: ManifestContentType| -> Result<_> {
        let spec = metadata
            .partition_spec_by_id(spec_id)
            .ok_or_else(|| Error::new(ErrorKind::DataInvalid, format!("no spec {spec_id}")))?;
        let b = ManifestWriterBuilder::new(
            file_io.new_output(path)?,
            Some(snapshot_id),
            schema.clone(),
            spec.as_ref().clone(),
        );
        Ok(match (fv, content) {
            (FormatVersion::V3, ManifestContentType::Data) => b.build_v3_data(),
            (FormatVersion::V3, ManifestContentType::Deletes) => b.build_v3_deletes(),
            (_, ManifestContentType::Data) => b.build_v2_data(),
            (_, ManifestContentType::Deletes) => b.build_v2_deletes(),
        })
    };

    // New manifests, one per (content, spec).
    let mut new_manifests: Vec<ManifestFile> = Vec::new();
    for (files, content) in [
        (&change.added_data, ManifestContentType::Data),
        (&change.added_deletes, ManifestContentType::Deletes),
    ] {
        let mut by_spec: BTreeMap<i32, Vec<&DataFile>> = BTreeMap::new();
        for SpecFile { file: f, spec_id } in files {
            let ok = match content {
                ManifestContentType::Data => f.content_type() == DataContentType::Data,
                ManifestContentType::Deletes => f.content_type() != DataContentType::Data,
            };
            if !ok {
                return Err(Error::new(ErrorKind::DataInvalid, "file in the wrong list"));
            }
            by_spec.entry(*spec_id).or_default().push(f);
        }
        for (spec_id, files) in by_spec {
            let mut w = build(next_path(&mut written), spec_id, content)?;
            for f in files {
                w.add_file(f.clone(), seq)?;
            }
            new_manifests.push(w.write_manifest_file().await?);
        }
    }

    // Existing manifests: keep them, or rewrite the ones that lose entries.
    let mut removed_files: Vec<SpecFile> = Vec::new();
    let mut kept: Vec<ManifestFile> = Vec::new();
    if let Some(parent) = &parent {
        let list = table.manifest_list_reader(parent).load().await?;
        for mf in list.entries() {
            let (removals_data, removals_deletes) = match mf.content {
                ManifestContentType::Data => (&change.removed_data, false),
                ManifestContentType::Deletes => (&change.removed_deletes, true),
            };
            if removals_data.is_empty() {
                kept.push(mf.clone());
                continue;
            }
            let manifest = table.manifest_reader().read(mf).await?;
            let key = |f: &DataFile| {
                if removals_deletes {
                    delete_key(f)
                } else {
                    f.file_path().to_string()
                }
            };
            let hits = manifest
                .entries()
                .iter()
                .filter(|e| e.is_alive() && removals_data.contains(&key(e.data_file())))
                .count();
            if hits == 0 {
                kept.push(mf.clone());
                continue;
            }
            let mut w = build(next_path(&mut written), mf.partition_spec_id, mf.content)?;
            for e in manifest.entries() {
                if !e.is_alive() {
                    continue;
                }
                let f = e.data_file().clone();
                let data_seq = e.sequence_number().unwrap_or_default();
                let file_seq = e.file_sequence_number;
                if removals_data.contains(&key(&f)) {
                    removed_files.push(SpecFile {
                        file: f.clone(),
                        spec_id: mf.partition_spec_id,
                    });
                    w.add_delete_file(f, data_seq, file_seq)?;
                } else {
                    w.add_existing_file(
                        f,
                        e.snapshot_id().unwrap_or_default(),
                        data_seq,
                        file_seq,
                    )?;
                }
            }
            kept.push(w.write_manifest_file().await?);
        }
    }

    // Manifest rewrite: merge small manifests into target-size ones.
    let mut manifest_stats = None;
    if let Some(r) = &change.rewrite_manifests {
        let groups = manifest_rewrite_groups(&kept, r);
        let merged: BTreeSet<String> = groups
            .values()
            .flatten()
            .map(|m| m.manifest_path.clone())
            .collect();
        let mut out: Vec<ManifestFile> = kept
            .into_iter()
            .filter(|m| !merged.contains(&m.manifest_path))
            .collect();
        let kept_count = out.len();
        let (mut created, mut entries_processed) = (0_usize, 0_usize);
        for ((_, spec_id), mfs) in groups {
            let content = mfs[0].content;
            let (mut entries, mut bytes, mut count) = (Vec::new(), 0_u64, 0_u64);
            for mf in &mfs {
                let m = table.manifest_reader().read(mf).await?;
                bytes += mf.manifest_length.max(0) as u64;
                for e in m.entries() {
                    count += 1;
                    if e.is_alive() {
                        entries.push(e.clone());
                    }
                }
            }
            entries_processed += count as usize;
            // Entries per output manifest, from the inputs' bytes per entry.
            let per = ((r.target_bytes as u128 * count as u128) / bytes.max(1) as u128)
                .clamp(1, usize::MAX as u128) as usize;
            entries.sort_by_cached_key(|e| format!("{:?}", e.data_file().partition()));
            for chunk in entries.chunks(per) {
                let mut w = build(next_path(&mut written), spec_id, content)?;
                for e in chunk {
                    w.add_existing_file(
                        e.data_file().clone(),
                        e.snapshot_id().unwrap_or_default(),
                        e.sequence_number().unwrap_or_default(),
                        e.file_sequence_number,
                    )?;
                }
                out.push(w.write_manifest_file().await?);
                created += 1;
            }
        }
        manifest_stats = Some((merged.len(), created, kept_count, entries_processed));
        kept = out;
    }

    // Manifest list.
    let list_path = format!("{meta_dir}/snap-{snapshot_id}-{attempt}-{commit_uuid}.avro");
    written.push(list_path.clone());
    let writer = file_io.new_output(&list_path)?.writer().await?;
    let first_row_id = metadata.next_row_id();
    let mut list = match fv {
        FormatVersion::V3 => {
            ManifestListWriter::v3(writer, snapshot_id, parent_id, seq, Some(first_row_id))
        }
        _ => ManifestListWriter::v2(writer, snapshot_id, parent_id, seq),
    };
    list.add_manifests(new_manifests.into_iter().chain(kept))?;
    let next_row_id = list.next_row_id();
    list.close().await?;

    // Summary.
    let mut collector = SnapshotSummaryCollector::default();
    collector.set_partition_summary_limit(0);
    let spec_of = |f: &SpecFile| {
        metadata
            .partition_spec_by_id(f.spec_id)
            .cloned()
            .ok_or_else(|| Error::new(ErrorKind::DataInvalid, "no spec"))
    };
    for f in change.added_data.iter().chain(&change.added_deletes) {
        collector.add_file(&f.file, schema.clone(), spec_of(f)?);
    }
    for f in &removed_files {
        collector.remove_file(&f.file, schema.clone(), spec_of(f)?);
    }
    let mut props: HashMap<String, String> = collector.build();
    props.extend(properties.iter().map(|(k, v)| (k.clone(), v.clone())));
    props.insert("engine-name".into(), "lakespace-iceberg-write".into());
    if let Some((replaced, created, kept, entries)) = manifest_stats {
        for (k, v) in [
            (MANIFESTS_REPLACED, replaced),
            (MANIFESTS_CREATED, created),
            (MANIFESTS_KEPT, kept),
            (ENTRIES_PROCESSED, entries),
        ] {
            props.insert(k.into(), v.to_string());
        }
    }
    let prev = parent.as_ref().map(|p| &p.summary().additional_properties);
    for (total, added, removed) in [
        ("total-data-files", "added-data-files", "deleted-data-files"),
        (
            "total-delete-files",
            "added-delete-files",
            "removed-delete-files",
        ),
        ("total-records", "added-records", "deleted-records"),
        ("total-files-size", "added-files-size", "removed-files-size"),
        (
            "total-position-deletes",
            "added-position-deletes",
            "removed-position-deletes",
        ),
        (
            "total-equality-deletes",
            "added-equality-deletes",
            "removed-equality-deletes",
        ),
    ] {
        let num = |m: &HashMap<String, String>, k: &str| -> i64 {
            m.get(k).and_then(|v| v.parse().ok()).unwrap_or(0)
        };
        let base = match prev {
            None => Some(0),
            Some(p) => p.get(total).and_then(|v| v.parse::<i64>().ok()),
        };
        if let Some(base) = base {
            let value = base + num(&props, added) - num(&props, removed);
            props.insert(total.into(), value.max(0).to_string());
        }
    }
    let summary = Summary {
        operation: change.operation(),
        additional_properties: props,
    };

    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default();
    let builder = Snapshot::builder()
        .with_manifest_list(list_path)
        .with_snapshot_id(snapshot_id)
        .with_parent_snapshot_id(parent_id)
        .with_sequence_number(seq)
        .with_summary(summary)
        .with_schema_id(metadata.current_schema_id())
        .with_timestamp_ms(now.max(metadata.last_updated_ms()));
    let (snapshot, row_range) = match next_row_id {
        Some(next) => (
            builder
                .with_row_range(first_row_id, next - first_row_id)
                .build(),
            Some((first_row_id, next - first_row_id)),
        ),
        None => (builder.build(), None),
    };
    // TableMetadata keeps `refs` private; keep main's retention via its JSON form.
    let retention = serde_json::to_value(metadata)
        .ok()
        .and_then(|v| v.get("refs")?.get(MAIN_BRANCH).cloned())
        .and_then(|r| serde_json::from_value::<SnapshotReference>(r).ok())
        .filter(|r| r.is_branch())
        .map(|r| r.retention)
        .unwrap_or_else(|| SnapshotRetention::branch(None, None, None));
    Ok(Produced {
        snapshot_id,
        parent_snapshot_id: parent_id,
        sequence_number: seq,
        requirements: vec![
            TableRequirement::UuidMatch {
                uuid: metadata.uuid(),
            },
            TableRequirement::RefSnapshotIdMatch {
                r#ref: MAIN_BRANCH.to_string(),
                snapshot_id: parent_id,
            },
            // A schema change does not move `main`: the change was computed
            // under this schema and must not commit under another.
            TableRequirement::CurrentSchemaIdMatch {
                current_schema_id: metadata.current_schema_id(),
            },
        ],
        updates: vec![
            TableUpdate::AddSnapshot { snapshot },
            TableUpdate::SetSnapshotRef {
                ref_name: MAIN_BRANCH.to_string(),
                reference: SnapshotReference::new(snapshot_id, retention),
            },
        ],
        written,
        row_range,
    })
}

/// The snapshot of `main`'s history that carries `txn_id`, if any.
pub fn find_txn_snapshot(table: &Table, txn_id: &str) -> Option<i64> {
    let metadata = table.metadata();
    let mut cur = metadata.snapshot_for_ref(MAIN_BRANCH).cloned();
    while let Some(s) = cur {
        if legacy::get(&s.summary().additional_properties, TXN_PROPERTY).map(String::as_str)
            == Some(txn_id)
        {
            return Some(s.snapshot_id());
        }
        cur = s
            .parent_snapshot_id()
            .and_then(|p| metadata.snapshot_by_id(p).cloned());
    }
    None
}
