//! Iceberg v3 deletion vectors (Puffin `deletion-vector-v1`).
//!
//! Blob layout (Iceberg Puffin spec): a 4-byte big-endian length of
//! `magic + vector`, the magic `D1 D3 39 64`, the vector as a portable 64-bit
//! Roaring bitmap, then a big-endian CRC-32 of `magic + vector`. DV blobs are
//! uncompressed, name the data file they delete from, and carry `-1` for the
//! blob snapshot id and sequence number (assigned at commit).

use std::collections::HashMap;

use iceberg::io::FileIO;
use iceberg::metadata_columns::RESERVED_FIELD_ID_POS;
use iceberg::puffin::{Blob, CompressionCodec, DELETION_VECTOR_V1, PuffinReader, PuffinWriter};
use iceberg::spec::{DataContentType, DataFile, DataFileBuilder, DataFileFormat, Struct};
use iceberg::{Error, ErrorKind, Result};
use roaring::RoaringTreemap;

const MAGIC: [u8; 4] = [0xD1, 0xD3, 0x39, 0x64];
/// Puffin files start with the 4-byte magic `PFA1`; the first blob follows it.
const PUFFIN_HEADER_BYTES: i64 = 4;
pub const REFERENCED_DATA_FILE: &str = "referenced-data-file";
pub const CARDINALITY: &str = "cardinality";

/// Serializes a set of deleted row positions as a `deletion-vector-v1` blob.
pub fn encode(positions: &RoaringTreemap) -> Vec<u8> {
    let mut vector = Vec::with_capacity(positions.serialized_size());
    positions
        .serialize_into(&mut vector)
        .expect("writing to a Vec cannot fail");
    let body_len = MAGIC.len() + vector.len();
    let mut blob = Vec::with_capacity(4 + body_len + 4);
    blob.extend_from_slice(&(body_len as u32).to_be_bytes());
    blob.extend_from_slice(&MAGIC);
    blob.extend_from_slice(&vector);
    let crc = crc32fast::hash(&blob[4..]);
    blob.extend_from_slice(&crc.to_be_bytes());
    blob
}

/// Parses a `deletion-vector-v1` blob, verifying length, magic and CRC.
pub fn decode(blob: &[u8]) -> Result<RoaringTreemap> {
    let invalid = |m: &str| Error::new(ErrorKind::DataInvalid, format!("deletion vector: {m}"));
    if blob.len() < 12 {
        return Err(invalid("blob too short"));
    }
    let declared = u32::from_be_bytes(blob[..4].try_into().unwrap()) as usize;
    let body = &blob[4..blob.len() - 4];
    if declared != body.len() {
        return Err(invalid("length prefix mismatch"));
    }
    let crc = u32::from_be_bytes(blob[blob.len() - 4..].try_into().unwrap());
    if crc32fast::hash(body) != crc {
        return Err(invalid("CRC mismatch"));
    }
    if body[..4] != MAGIC {
        return Err(invalid("bad magic"));
    }
    RoaringTreemap::deserialize_from(&body[4..]).map_err(|e| invalid(&e.to_string()))
}

/// Deleted positions for one data file.
#[derive(Debug, Clone)]
pub struct DvInput {
    pub data_file: String,
    pub partition: Struct,
    pub partition_spec_id: i32,
    pub positions: RoaringTreemap,
}

/// Writes one Puffin file holding a DV per data file and returns the delete
/// file entries for the manifest (one per blob, sharing the Puffin file).
pub async fn write_puffin(
    file_io: &FileIO,
    location: &str,
    dvs: &[DvInput],
) -> Result<Vec<DataFile>> {
    let output = file_io.new_output(location)?;
    let mut writer = PuffinWriter::new(
        &output,
        HashMap::from([("created-by".to_string(), "LakeSpace engine".to_string())]),
        false,
    )
    .await?;
    let mut placed = Vec::with_capacity(dvs.len());
    let mut offset = PUFFIN_HEADER_BYTES;
    for dv in dvs {
        if dv.positions.is_empty() {
            return Err(Error::new(
                ErrorKind::DataInvalid,
                format!("empty deletion vector for {}", dv.data_file),
            ));
        }
        let data = encode(&dv.positions);
        let len = data.len() as i64;
        let blob = Blob::builder()
            .r#type(DELETION_VECTOR_V1.to_string())
            .fields(vec![RESERVED_FIELD_ID_POS])
            .snapshot_id(-1)
            .sequence_number(-1)
            .data(data)
            .properties(HashMap::from([
                (REFERENCED_DATA_FILE.to_string(), dv.data_file.clone()),
                (CARDINALITY.to_string(), dv.positions.len().to_string()),
            ]))
            .build();
        // DV blobs must not be compressed, so offsets are the raw blob sizes.
        writer.add(blob, CompressionCodec::None).await?;
        placed.push((offset, len));
        offset += len;
    }
    let meta = writer.close().await?;
    let file_size = meta.size;

    // Check the offsets against the footer the writer produced.
    let footer = PuffinReader::new(file_io.new_input(location)?)
        .await?
        .file_metadata()
        .await?
        .clone();
    for (blob, (off, len)) in footer.blobs().iter().zip(&placed) {
        if blob.offset() as i64 != *off || blob.length() as i64 != *len {
            return Err(Error::new(
                ErrorKind::Unexpected,
                "Puffin footer disagrees with computed DV offsets",
            ));
        }
    }

    dvs.iter()
        .zip(placed)
        .map(|(dv, (off, len))| {
            DataFileBuilder::default()
                .content(DataContentType::PositionDeletes)
                .file_path(location.to_string())
                .file_format(DataFileFormat::Puffin)
                .partition(dv.partition.clone())
                .partition_spec_id(dv.partition_spec_id)
                .record_count(dv.positions.len())
                .file_size_in_bytes(file_size)
                .referenced_data_file(Some(dv.data_file.clone()))
                .content_offset(Some(off))
                .content_size_in_bytes(Some(len))
                .build()
                .map_err(|e| Error::new(ErrorKind::DataInvalid, e.to_string()))
        })
        .collect()
}

/// Reads the positions of an existing DV delete file entry.
pub async fn read(file_io: &FileIO, dv: &DataFile) -> Result<RoaringTreemap> {
    let (Some(off), Some(len)) = (dv.content_offset(), dv.content_size_in_bytes()) else {
        return Err(Error::new(
            ErrorKind::DataInvalid,
            format!("{} is not a deletion vector", dv.file_path()),
        ));
    };
    let bytes = file_io.new_input(dv.file_path())?.read().await?;
    let blob = bytes
        .get(off as usize..(off + len) as usize)
        .ok_or_else(|| Error::new(ErrorKind::DataInvalid, "DV blob outside the Puffin file"))?;
    decode(blob)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> RoaringTreemap {
        let mut t = RoaringTreemap::new();
        t.insert_range(0..10);
        t.insert(70_000);
        t.insert(1 << 33);
        t.insert((1 << 33) + 65_536);
        t
    }

    #[test]
    fn round_trip() {
        let t = sample();
        assert_eq!(decode(&encode(&t)).unwrap(), t);
    }

    #[test]
    fn iceberg_rust_reads_lakespace_dv_blobs() {
        // iceberg-rust's own DV decoder is the independent oracle for the layout.
        let t = sample();
        let theirs = iceberg::delete_vector::DeleteVector::deserialize(&encode(&t)).unwrap();
        let positions: Vec<u64> = theirs.iter().collect();
        assert_eq!(positions, t.iter().collect::<Vec<_>>());
    }

    #[test]
    fn corruption_is_detected() {
        let mut blob = encode(&sample());
        let n = blob.len();
        blob[n - 6] ^= 1;
        assert!(decode(&blob).is_err());
    }
}
