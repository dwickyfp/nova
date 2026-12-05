//! A StarRocks export: the operator's copy of each table, taken once writes
//! to it have stopped. The directory holds `manifest.json`:
//!
//! ```json
//! {
//!   "format": "lakespace-starrocks-export/1",
//!   "tables": [
//!     {
//!       "database": "sales",
//!       "table": "orders",
//!       "rows": 12000,
//!       "ddl": "sales/orders.sql",
//!       "files": ["sales/orders/0.parquet", "sales/orders/1.parquet"]
//!     }
//!   ]
//! }
//! ```
//!
//! `ddl` is the text of `SHOW CREATE TABLE`, `files` the table's rows as
//! Parquet (`INSERT INTO FILES` or `SELECT ... INTO OUTFILE`), and `rows`
//! the table's `SELECT COUNT(*)` taken with the export, so an incomplete
//! export is caught. Paths are relative to the directory and stay inside it.
//! Nothing here connects to StarRocks.

use std::collections::BTreeSet;
use std::fs::File;
use std::path::{Component, Path, PathBuf};

use datafusion::arrow::record_batch::RecordBatch;
use datafusion::parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;
use serde::Deserialize;

/// The manifest format this tool reads.
pub const FORMAT: &str = "lakespace-starrocks-export/1";

const BATCH_ROWS: usize = 8192;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    pub format: String,
    pub tables: Vec<ExportTable>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExportTable {
    pub database: String,
    pub table: String,
    pub rows: u64,
    pub ddl: String,
    pub files: Vec<String>,
}

impl ExportTable {
    /// `database.table`.
    pub fn source(&self) -> String {
        format!("{}.{}", self.database, self.table)
    }
}

/// An export directory and its manifest.
#[derive(Debug)]
pub struct Export {
    root: PathBuf,
    pub manifest: Manifest,
}

impl Export {
    /// Reads `dir/manifest.json`. Refuses another format, a table listed
    /// twice and any path that leaves the directory.
    pub fn open(dir: &Path) -> Result<Export, String> {
        let root = dir
            .canonicalize()
            .map_err(|e| format!("export directory {}: {e}", dir.display()))?;
        let text = std::fs::read_to_string(root.join("manifest.json"))
            .map_err(|e| format!("export manifest: {e}"))?;
        let manifest: Manifest =
            serde_json::from_str(&text).map_err(|e| format!("export manifest: {e}"))?;
        if manifest.format != FORMAT {
            return Err(format!(
                "export manifest format {:?} is not {FORMAT:?}",
                manifest.format
            ));
        }
        let export = Export { root, manifest };
        let mut seen = BTreeSet::new();
        for t in &export.manifest.tables {
            if !seen.insert(t.source()) {
                return Err(format!("table {} is listed twice", t.source()));
            }
            export.path(&t.ddl)?;
            for f in &t.files {
                export.path(f)?;
            }
        }
        Ok(export)
    }

    /// `relative` inside the export directory. Refuses absolute paths, `..`
    /// and links that resolve outside it.
    pub fn path(&self, relative: &str) -> Result<PathBuf, String> {
        let p = Path::new(relative);
        if relative.is_empty()
            || p.components()
                .any(|c| !matches!(c, Component::Normal(_) | Component::CurDir))
        {
            return Err(format!("path {relative:?} is not inside the export"));
        }
        let full = self
            .root
            .join(p)
            .canonicalize()
            .map_err(|e| format!("{relative}: {e}"))?;
        if !full.starts_with(&self.root) {
            return Err(format!("path {relative:?} is not inside the export"));
        }
        Ok(full)
    }

    /// The `SHOW CREATE TABLE` text of `t`.
    pub fn ddl(&self, t: &ExportTable) -> Result<String, String> {
        std::fs::read_to_string(self.path(&t.ddl)?).map_err(|e| format!("{}: {e}", t.ddl))
    }

    /// Every batch of `t`'s files, in file order, with the file it is from.
    pub fn batches<'a>(
        &'a self,
        t: &'a ExportTable,
    ) -> impl Iterator<Item = Result<(&'a str, RecordBatch), String>> + 'a {
        t.files.iter().flat_map(move |f| {
            let reader = self.path(f).and_then(|path| {
                let file = File::open(path).map_err(|e| format!("{f}: {e}"))?;
                ParquetRecordBatchReaderBuilder::try_new(file)
                    .and_then(|b| b.with_batch_size(BATCH_ROWS).build())
                    .map_err(|e| format!("{f}: not a readable Parquet file: {e}"))
            });
            let batches: Box<dyn Iterator<Item = Result<(&'a str, RecordBatch), String>>> =
                match reader {
                    Ok(reader) => {
                        Box::new(reader.map(move |b| {
                            b.map(|b| (f.as_str(), b)).map_err(|e| format!("{f}: {e}"))
                        }))
                    }
                    Err(e) => Box::new(std::iter::once(Err(e))),
                };
            batches
        })
    }

    /// Calls `each` with every batch of `t`'s files, in file order.
    pub fn for_each_batch(
        &self,
        t: &ExportTable,
        mut each: impl FnMut(&str, RecordBatch) -> Result<(), String>,
    ) -> Result<(), String> {
        for b in self.batches(t) {
            let (file, batch) = b?;
            each(file, batch)?;
        }
        Ok(())
    }
}
