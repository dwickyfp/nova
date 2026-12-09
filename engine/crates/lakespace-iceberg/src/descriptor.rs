//! Versioned wire format for LakeSpace scan descriptors.
//!
//! These are hand-written `prost` messages, so the workspace needs no `protoc`
//! and the field tags below are the schema. Every payload is wrapped in an envelope with a magic
//! prefix, a version and a SHA-256 checksum; unknown versions and checksum
//! mismatches fail with an explicit error instead of a best-effort decode.

use datafusion::error::{DataFusionError, Result};
use prost::Message;
use sha2::{Digest, Sha256};

/// Prefix of every LakeSpace codec payload. The first byte (0x4C, wire type 4) can
/// never start a valid protobuf message, so LakeSpace payloads cannot be confused
/// with Ballista or DataFusion codec payloads.
pub const MAGIC: &[u8; 14] = b"LAKESPACE-ICE\x01";

/// Current scan descriptor version. Bump on any incompatible change.
pub const SCAN_DESCRIPTOR_VERSION: u32 = 2;

/// The engine build a descriptor was planned with. Executors refuse a plan
/// from a different build rather than guessing at compatibility.
pub const ENGINE_BUILD: &str = concat!(
    "lakespace-iceberg/",
    env!("CARGO_PKG_VERSION"),
    " datafusion/56.0.0 ballista/56.0.0 iceberg-rust/3cef7b69"
);

/// Envelope around every LakeSpace extension payload.
#[derive(Clone, PartialEq, Message)]
pub struct Envelope {
    #[prost(uint32, tag = "1")]
    pub version: u32,
    /// One of the `KIND_*` constants.
    #[prost(uint32, tag = "2")]
    pub kind: u32,
    #[prost(string, tag = "3")]
    pub engine_build: String,
    /// SHA-256 of `body`.
    #[prost(bytes = "vec", tag = "4")]
    pub checksum: Vec<u8>,
    #[prost(bytes = "vec", tag = "5")]
    pub body: Vec<u8>,
}

pub const KIND_SCAN_EXEC: u32 = 1;
pub const KIND_TABLE_PROVIDER: u32 = 2;
/// Kinds used by `lakespace-iceberg-write` (the write target and the write exec).
pub const KIND_WRITE_TARGET: u32 = 3;
pub const KIND_WRITE_EXEC: u32 = 4;

/// A table reference bound to one snapshot. Carried client -> scheduler.
#[derive(Clone, PartialEq, Message)]
pub struct TableBinding {
    #[prost(string, tag = "1")]
    pub table_ident: String,
    /// Immutable metadata file the snapshot was resolved from.
    #[prost(string, tag = "2")]
    pub metadata_location: String,
    #[prost(int64, tag = "3")]
    pub snapshot_id: i64,
    #[prost(int32, tag = "4")]
    pub schema_id: i32,
    /// Name of a process-local storage profile; never its configuration.
    #[prost(string, tag = "5")]
    pub storage_profile: String,
    #[prost(uint32, tag = "6")]
    pub target_partitions: u32,
    #[prost(uint64, tag = "7")]
    pub target_split_bytes: u64,
    /// Table UUID from the metadata, checked again by the scheduler.
    #[prost(string, tag = "8")]
    pub table_uuid: String,
    /// Expose the v3 row lineage columns `_row_id` and `_last_updated_sequence_number`.
    #[prost(bool, tag = "9")]
    pub row_lineage: bool,
    /// Read only these data files of the snapshot (each must be live in it);
    /// empty reads every file. Compaction reads one group this way.
    #[prost(string, repeated, tag = "10")]
    pub data_files: Vec<String>,
    /// Read with the metadata file's current schema (`schema_id`): a
    /// current read, whose `snapshot_id` is the current snapshot or 0 when
    /// the table has none (it reads no rows), or an internal rewrite of a
    /// named snapshot under the current schema. Time travel leaves it false
    /// and reads with the schema its snapshot was written with.
    #[prost(bool, tag = "11")]
    pub current: bool,
}

/// The distributed scan: one entry per output partition. Carried scheduler -> executors.
#[derive(Clone, PartialEq, Message)]
pub struct ScanDescriptor {
    #[prost(message, optional, tag = "1")]
    pub table: Option<TableBinding>,
    /// Iceberg field ids in output column order.
    #[prost(int32, repeated, tag = "2")]
    pub projected_field_ids: Vec<i32>,
    /// Output schema, encoded with datafusion-proto.
    #[prost(bytes = "vec", tag = "3")]
    pub arrow_schema: Vec<u8>,
    #[prost(message, repeated, tag = "4")]
    pub partitions: Vec<ScanPartition>,
    /// Partition count of the whole scan. A Ballista task carries only its own
    /// partitions (see `exec::LakeSpaceSliceableResolver`), so this can exceed
    /// `partitions.len()`.
    #[prost(uint32, tag = "5")]
    pub total_partitions: u32,
    /// The snapshot's Iceberg schema (JSON), shared by every range.
    #[prost(string, tag = "6")]
    pub iceberg_schema_json: String,
    /// Partition specs the planned files were written with (JSON), by id.
    #[prost(message, repeated, tag = "7")]
    pub partition_specs: Vec<PartitionSpecEntry>,
    /// Every delete file any range applies, listed once; ranges refer to them by index.
    #[prost(message, repeated, tag = "8")]
    pub delete_files: Vec<DeleteFileRef>,
    /// The unbound pruning predicate (iceberg-rust JSON); empty for none.
    #[prost(string, tag = "9")]
    pub predicate_json: String,
    /// The table's default name mapping (JSON); empty for none.
    #[prost(string, tag = "10")]
    pub name_mapping_json: String,
    /// Field ids the reader projects (Iceberg ids, metadata columns included).
    #[prost(int32, repeated, tag = "11")]
    pub read_field_ids: Vec<i32>,
}

#[derive(Clone, PartialEq, Message)]
pub struct PartitionSpecEntry {
    #[prost(int32, tag = "1")]
    pub spec_id: i32,
    #[prost(string, tag = "2")]
    pub spec_json: String,
}

/// One delete file: a v2 position or equality delete file, or a v3 deletion vector.
#[derive(Clone, PartialEq, Message)]
pub struct DeleteFileRef {
    #[prost(string, tag = "1")]
    pub file_path: String,
    #[prost(uint64, optional, tag = "2")]
    pub file_size_in_bytes: Option<u64>,
    /// `DELETE_POSITION` or `DELETE_EQUALITY`.
    #[prost(uint32, tag = "3")]
    pub content: u32,
    /// `FORMAT_PARQUET` or `FORMAT_PUFFIN`.
    #[prost(uint32, tag = "4")]
    pub format: u32,
    #[prost(int32, tag = "5")]
    pub partition_spec_id: i32,
    #[prost(int32, repeated, tag = "6")]
    pub equality_ids: Vec<i32>,
    #[prost(bool, tag = "7")]
    pub has_equality_ids: bool,
    #[prost(string, optional, tag = "8")]
    pub referenced_data_file: Option<String>,
    #[prost(uint64, optional, tag = "9")]
    pub content_offset: Option<u64>,
    #[prost(uint64, optional, tag = "10")]
    pub content_size_in_bytes: Option<u64>,
    #[prost(uint64, optional, tag = "11")]
    pub record_count: Option<u64>,
}

pub const DELETE_POSITION: u32 = 1;
pub const DELETE_EQUALITY: u32 = 2;
pub const FORMAT_PARQUET: u32 = 1;
pub const FORMAT_PUFFIN: u32 = 2;

#[derive(Clone, PartialEq, Message)]
pub struct ScanPartition {
    #[prost(uint32, tag = "1")]
    pub partition_id: u32,
    #[prost(message, repeated, tag = "2")]
    pub work: Vec<ScanWork>,
    #[prost(uint64, tag = "3")]
    pub estimated_bytes: u64,
    /// Index of this partition in the whole scan.
    #[prost(uint32, tag = "4")]
    pub global_partition_id: u32,
}

/// One row-group-aligned byte range of one data file.
#[derive(Clone, PartialEq, Message)]
pub struct ScanWork {
    #[prost(string, tag = "1")]
    pub data_file_path: String,
    #[prost(uint64, tag = "2")]
    pub start: u64,
    #[prost(uint64, tag = "3")]
    pub length: u64,
    #[prost(uint32, tag = "4")]
    pub first_row_group: u32,
    #[prost(uint32, tag = "5")]
    pub row_group_count: u32,
    #[prost(uint32, tag = "6")]
    pub delete_file_count: u32,
    // Tag 7 held the iceberg-rust task JSON in version 1; it is not reused.
    #[prost(uint64, tag = "8")]
    pub file_size_in_bytes: u64,
    /// Only for a range that covers the whole file.
    #[prost(uint64, optional, tag = "9")]
    pub record_count: Option<u64>,
    #[prost(int64, optional, tag = "10")]
    pub first_row_id: Option<i64>,
    #[prost(int64, optional, tag = "11")]
    pub data_sequence_number: Option<i64>,
    #[prost(int32, tag = "12")]
    pub partition_spec_id: i32,
    /// Partition values (Iceberg JSON for the spec's partition type); empty for none.
    #[prost(string, tag = "13")]
    pub partition_json: String,
    /// Indexes into `ScanDescriptor::delete_files`.
    #[prost(uint32, repeated, tag = "14")]
    pub delete_indexes: Vec<u32>,
}

/// Wraps `body` in a checksummed, versioned envelope with the magic prefix.
pub fn seal(kind: u32, body: Vec<u8>, out: &mut Vec<u8>) {
    let envelope = Envelope {
        version: SCAN_DESCRIPTOR_VERSION,
        kind,
        engine_build: ENGINE_BUILD.to_string(),
        checksum: Sha256::digest(&body).to_vec(),
        body,
    };
    out.extend_from_slice(MAGIC);
    envelope.encode(out).expect("Vec<u8> grows as needed");
}

/// True when `buf` carries a LakeSpace payload (and should not go to Ballista's codec).
pub fn is_lakespace_payload(buf: &[u8]) -> bool {
    buf.starts_with(MAGIC)
}

/// The kind of a LakeSpace payload, without verifying it (that is [`open`]'s job).
pub fn payload_kind(buf: &[u8]) -> Option<u32> {
    Envelope::decode(buf.strip_prefix(MAGIC.as_slice())?)
        .ok()
        .map(|e| e.kind)
}

/// Opens an envelope, verifying magic, version, build, kind and checksum.
pub fn open(expected_kind: u32, buf: &[u8]) -> Result<Vec<u8>> {
    let rest = buf
        .strip_prefix(MAGIC.as_slice())
        .ok_or_else(|| codec_error("payload is not a LakeSpace scan payload"))?;
    let envelope =
        Envelope::decode(rest).map_err(|e| codec_error(&format!("malformed envelope: {e}")))?;
    if envelope.version != SCAN_DESCRIPTOR_VERSION {
        return Err(codec_error(&format!(
            "unsupported scan descriptor version {} (this build reads {})",
            envelope.version, SCAN_DESCRIPTOR_VERSION
        )));
    }
    if envelope.engine_build != ENGINE_BUILD {
        return Err(codec_error(&format!(
            "plan was produced by engine build '{}', this process is '{}'",
            envelope.engine_build, ENGINE_BUILD
        )));
    }
    if envelope.kind != expected_kind {
        return Err(codec_error(&format!(
            "payload kind {} where {} was expected",
            envelope.kind, expected_kind
        )));
    }
    if Sha256::digest(&envelope.body).as_slice() != envelope.checksum.as_slice() {
        return Err(codec_error("scan descriptor checksum mismatch"));
    }
    Ok(envelope.body)
}

fn codec_error(msg: &str) -> DataFusionError {
    DataFusionError::Internal(format!("LAKESPACE_SCAN_CODEC: {msg}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sealed() -> Vec<u8> {
        let mut out = Vec::new();
        seal(KIND_SCAN_EXEC, b"hello".to_vec(), &mut out);
        out
    }

    #[test]
    fn round_trip() {
        assert_eq!(open(KIND_SCAN_EXEC, &sealed()).unwrap(), b"hello");
    }

    #[test]
    fn tampered_body_fails_checksum() {
        let mut buf = sealed();
        let last = buf.len() - 1;
        buf[last] ^= 0x01;
        let err = open(KIND_SCAN_EXEC, &buf).unwrap_err().to_string();
        assert!(err.contains("checksum mismatch"), "{err}");
    }

    #[test]
    fn unknown_version_is_refused() {
        let env = Envelope {
            version: 99,
            kind: KIND_SCAN_EXEC,
            engine_build: ENGINE_BUILD.into(),
            checksum: Sha256::digest(b"x").to_vec(),
            body: b"x".to_vec(),
        };
        let mut buf = MAGIC.to_vec();
        env.encode(&mut buf).unwrap();
        let err = open(KIND_SCAN_EXEC, &buf).unwrap_err().to_string();
        assert!(
            err.contains("unsupported scan descriptor version 99"),
            "{err}"
        );
    }

    #[test]
    fn other_build_is_refused() {
        let env = Envelope {
            version: SCAN_DESCRIPTOR_VERSION,
            kind: KIND_SCAN_EXEC,
            engine_build: "lakespace-iceberg/0.0.0 datafusion/55.0.0".into(),
            checksum: Sha256::digest(b"x").to_vec(),
            body: b"x".to_vec(),
        };
        let mut buf = MAGIC.to_vec();
        env.encode(&mut buf).unwrap();
        assert!(
            open(KIND_SCAN_EXEC, &buf)
                .unwrap_err()
                .to_string()
                .contains("engine build")
        );
    }

    #[test]
    fn wrong_kind_is_refused() {
        assert!(open(KIND_TABLE_PROVIDER, &sealed()).is_err());
    }

    #[test]
    fn magic_is_not_a_valid_protobuf_start() {
        // Field 9 with wire type 6 does not exist, so decoding must fail.
        assert!(Envelope::decode(MAGIC.as_slice()).is_err());
    }
}
