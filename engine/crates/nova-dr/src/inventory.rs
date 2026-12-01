//! The files a table needs as of a given metadata file, and whether each is
//! in storage with its recorded size (INTEG-003).

use std::collections::BTreeMap;
use std::sync::Arc;

use futures::StreamExt;
use iceberg::io::FileIO;
use iceberg::spec::TableMetadata;
use iceberg::table::Table;
use iceberg::{Catalog, TableIdent};
use serde_json::{Value, json};

use crate::{Result, fail, sha256};

/// How many storage checks run at once.
const CHECKS_AT_ONCE: usize = 32;

/// A table's files as of one metadata file.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct TableFiles {
    pub(crate) name: String,
    pub(crate) uuid: String,
    pub(crate) metadata_location: String,
    pub(crate) snapshot_ids: Vec<i64>,
    /// Path → size recorded in the table's metadata, when it records one.
    pub(crate) files: BTreeMap<String, Option<u64>>,
    /// Earlier metadata files; one that is gone is reported, not a failure.
    pub(crate) history: Vec<String>,
}

/// What storage held of a table's files.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Checked {
    pub(crate) bytes: u64,
    pub(crate) missing: Vec<String>,
    pub(crate) wrong_size: Vec<String>,
    pub(crate) history_missing: usize,
}

impl TableFiles {
    /// `path<TAB>size` lines, sorted; size `-` when the metadata records none.
    pub(crate) fn lines(&self) -> Vec<String> {
        self.files
            .iter()
            .map(|(p, s)| match s {
                Some(s) => format!("{}\t{p}\t{s}", self.name),
                None => format!("{}\t{p}\t-", self.name),
            })
            .collect()
    }

    pub(crate) fn digest(&self) -> String {
        sha256(self.lines().join("\n").as_bytes())
    }

    pub(crate) fn summary(&self, checked: &Checked) -> Value {
        json!({
            "name": self.name,
            "uuid": self.uuid,
            "metadata_location": self.metadata_location,
            "snapshot_ids": self.snapshot_ids,
            "files": self.files.len(),
            "bytes": checked.bytes,
            "missing": checked.missing,
            "wrong_size": checked.wrong_size,
            "history_missing": checked.history_missing,
            "files_digest": self.digest(),
        })
    }
}

/// Loads `name` for storage access (vended, read-only credentials) and
/// walks it as of `metadata_location`, which may be older than its current
/// metadata.
pub(crate) async fn walk(
    catalog: &dyn Catalog,
    name: &str,
    metadata_location: &str,
) -> Result<(TableFiles, FileIO)> {
    let ident = TableIdent::from_strs(name.split('.'))
        .map_err(|_| fail(format!("{name} is not a table name")))?;
    let current = catalog
        .load_table(&ident)
        .await
        .map_err(|e| fail(format!("{name}: the catalog cannot load it: {e}")))?;
    let io = current.file_io().clone();
    let metadata = TableMetadata::read_from(&io, metadata_location)
        .await
        .map_err(|e| fail(format!("{name}: {metadata_location} cannot be read: {e}")))?;
    let table = Table::builder()
        .identifier(ident)
        .metadata_location(metadata_location)
        .metadata(Arc::new(metadata))
        .file_io(io.clone())
        .readonly(true)
        .runtime(iceberg::Runtime::try_current().map_err(|e| fail(format!("{name}: {e}")))?)
        .build()
        .map_err(|e| fail(format!("{name}: {e}")))?;
    let err = |e: iceberg::Error| fail(format!("{name}: {e}"));
    let md = table.metadata();
    let mut files = BTreeMap::new();
    files.insert(metadata_location.to_owned(), None);
    for s in md.statistics_iter() {
        files.insert(s.statistics_path.clone(), None);
    }
    for s in md.partition_statistics_iter() {
        files.insert(s.statistics_path.clone(), None);
    }
    let mut seen = std::collections::BTreeSet::new();
    for snapshot in md.snapshots() {
        files.insert(snapshot.manifest_list().to_owned(), None);
        let list = table
            .manifest_list_reader(snapshot)
            .load()
            .await
            .map_err(err)?;
        for mf in list.entries() {
            if !seen.insert(mf.manifest_path.clone()) {
                continue;
            }
            files.insert(
                mf.manifest_path.clone(),
                u64::try_from(mf.manifest_length).ok(),
            );
            let manifest = table.manifest_reader().read(mf).await.map_err(err)?;
            for entry in manifest.entries() {
                if entry.is_alive() {
                    let f = entry.data_file();
                    files.insert(f.file_path().to_owned(), Some(f.file_size_in_bytes()));
                }
            }
        }
    }
    for path in nova_iceberg_write::changes::referenced_artifacts(&table)
        .await
        .map_err(err)?
    {
        files.entry(path).or_insert(None);
    }
    let mut snapshot_ids: Vec<i64> = md.snapshots().map(|s| s.snapshot_id()).collect();
    snapshot_ids.sort_unstable();
    let history = md
        .metadata_log()
        .iter()
        .map(|l| l.metadata_file.clone())
        .collect();
    Ok((
        TableFiles {
            name: name.to_owned(),
            uuid: md.uuid().to_string(),
            metadata_location: metadata_location.to_owned(),
            snapshot_ids,
            files,
            history,
        },
        io,
    ))
}

/// Checks each of `files` is in storage with its recorded size.
pub(crate) async fn check(
    io: &FileIO,
    files: &BTreeMap<String, Option<u64>>,
    history: &[String],
) -> Checked {
    let sizes = |paths: Vec<String>| {
        futures::stream::iter(paths)
            .map(|p| async move {
                let size = match io.new_input(&p) {
                    Ok(input) => input.metadata().await.ok().map(|m| m.size),
                    Err(_) => None,
                };
                (p, size)
            })
            .buffer_unordered(CHECKS_AT_ONCE)
            .collect::<Vec<_>>()
    };
    let mut out = Checked::default();
    for (path, found) in sizes(files.keys().cloned().collect()).await {
        match (found, files.get(&path).copied().flatten()) {
            (None, _) => out.missing.push(path),
            (Some(got), Some(want)) if got != want => out.wrong_size.push(path),
            (Some(got), _) => out.bytes += got,
        }
    }
    out.history_missing = sizes(history.to_vec())
        .await
        .iter()
        .filter(|(_, s)| s.is_none())
        .count();
    out.missing.sort();
    out.wrong_size.sort();
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lines_are_sorted_with_sizes_or_a_dash() {
        let t = TableFiles {
            name: "ns.t".into(),
            uuid: String::new(),
            metadata_location: String::new(),
            snapshot_ids: vec![],
            files: [("s3://b/z".into(), Some(3)), ("s3://b/a".into(), None)]
                .into_iter()
                .collect(),
            history: vec![],
        };
        assert_eq!(t.lines(), ["ns.t\ts3://b/a\t-", "ns.t\ts3://b/z\t3"]);
        assert_eq!(t.digest().len(), 64);
    }
}
