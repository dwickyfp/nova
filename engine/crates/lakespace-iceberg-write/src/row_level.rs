//! Which row-level changes LakeSpace writes, per table (M3-006).
//!
//! The capability matrix is fixed in code; nothing here is a runtime
//! switch. A change outside it fails before any file is written, with
//! [`UNSUPPORTED_ROW_LEVEL`] and the reason:
//!
//! | Table | Copy-on-write | Merge-on-read |
//! |---|---|---|
//! | format v1 | refused | refused |
//! | format v2 | yes | position-delete files |
//! | format v3 | yes | deletion vectors; refused while the table still holds position-delete files (an upgraded v2 table), since a new DV would hide them from v3 readers; compact or use copy-on-write |
//! | format v4 and later | refused when the table is loaded (iceberg-rust reads up to v3) | refused |
//!
//! Equality deletes are read (rows they delete stay deleted through both
//! paths) but never written. The mode for a statement comes from the
//! table's `write.delete.mode`, `write.update.mode` and `write.merge.mode`
//! properties (Iceberg's default is copy-on-write); an unknown value is
//! refused rather than guessed.

use iceberg::spec::{DataContentType, DataFileFormat, FormatVersion, TableMetadata};
use iceberg::{Error, ErrorKind, Result};

use crate::producer::LiveEntry;

/// Marker: the table or mode does not support this row-level change.
pub const UNSUPPORTED_ROW_LEVEL: &str = "LAKESPACE_UNSUPPORTED_ROW_LEVEL";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RowLevelOp {
    Delete,
    Update,
    Merge,
}

impl RowLevelOp {
    fn property(self) -> &'static str {
        match self {
            Self::Delete => "write.delete.mode",
            Self::Update => "write.update.mode",
            Self::Merge => "write.merge.mode",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RowLevelMode {
    CopyOnWrite,
    MergeOnRead,
}

fn unsupported(reason: impl std::fmt::Display) -> Error {
    Error::new(
        ErrorKind::FeatureUnsupported,
        format!("{UNSUPPORTED_ROW_LEVEL}: {reason}"),
    )
}

/// The mode the table's properties select for `op`.
pub fn mode_for(metadata: &TableMetadata, op: RowLevelOp) -> Result<RowLevelMode> {
    match metadata.properties().get(op.property()).map(String::as_str) {
        None | Some("copy-on-write") => Ok(RowLevelMode::CopyOnWrite),
        Some("merge-on-read") => Ok(RowLevelMode::MergeOnRead),
        Some(other) => Err(unsupported(format!(
            "{} = '{other}' (expected copy-on-write or merge-on-read)",
            op.property()
        ))),
    }
}

/// Refuses a row-level change outside the matrix above. `deletes` are the
/// table's live delete files.
pub fn check(metadata: &TableMetadata, mode: RowLevelMode, deletes: &[LiveEntry]) -> Result<()> {
    let fv = metadata.format_version();
    if fv == FormatVersion::V1 {
        return Err(unsupported("format v1 tables have no row-level deletes"));
    }
    if fv >= FormatVersion::V3 && mode == RowLevelMode::MergeOnRead {
        let legacy = deletes
            .iter()
            .filter(|d| {
                d.file.content_type() == DataContentType::PositionDeletes
                    && d.file.file_format() != DataFileFormat::Puffin
            })
            .count();
        if legacy > 0 {
            return Err(unsupported(format!(
                "merge-on-read on a v3 table with {legacy} position-delete file(s); \
                 compact the table or use copy-on-write"
            )));
        }
    }
    Ok(())
}
