//! An off-host copy of a verified checkpoint (M6-005, W5 R13).
//!
//! **What.** [`copy`] sends a `VERIFIED` checkpoint's files (the manifest,
//! both dumps and the inventory) and every warehouse object its inventory
//! names to an S3-compatible store on another host, then reads each one back
//! from there and checks its SHA-256. [`fetch`] brings a copy back: the
//! checkpoint files into a directory [`crate::restore`] reads, and the
//! objects into a directory laid out as `<bucket>/<key>`, ready to load into
//! a replacement store. Both check every digest against the manifest and the
//! inventory before they report `VERIFIED`.
//!
//! **Why.** A checkpoint beside the stack it protects is lost with that
//! host. The copy has to live on other storage, and it is only useful if a
//! restore can prove what came back is what was checkpointed.
//!
//! **How.** The copy of checkpoint `ID` lives under `ID/` at the target:
//! `ID/<file>` for the checkpoint files and `ID/objects/<sha256>` for the
//! objects (so the copy names no table path and stores identical content
//! once). `ID/manifest.sha256` is written last and marks a complete copy: a
//! copy that has it is never written again, and [`fetch`] refuses a copy
//! without it. Objects are read from the warehouse with the catalog's
//! vended, read-only credentials. The target's credentials come from the
//! environment (`LAKESPACE_DR_COPY_ACCESS_KEY_ID`,
//! `LAKESPACE_DR_COPY_SECRET_ACCESS_KEY`, optional
//! `LAKESPACE_DR_COPY_ENDPOINT` and `LAKESPACE_DR_COPY_REGION`) and never
//! reach a report or an error.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::time::Instant;

use iceberg::io::FileIO;
use iceberg::{Catalog, TableIdent};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;

use crate::checkpoint::{CATALOG_DUMP, ENGINE_DUMP, INVENTORY, MANIFEST, MANIFEST_DIGEST, now_ms};
use crate::restore::read_manifest;
use crate::stack::Stack;
use crate::{Result, fail, sha256, sha256_file};

/// The copy report's format.
pub const COPY_FORMAT: &str = "lakespace-dr-copy/1";
/// The fetch report's format.
pub const FETCH_FORMAT: &str = "lakespace-dr-fetch/1";
/// Bytes sent or read in one part.
const PART: usize = 8 << 20;

/// An S3-compatible store on another host that holds checkpoint copies.
pub struct Target {
    op: opendal::Operator,
    /// `s3://bucket/prefix/`, without credentials.
    url: String,
}

impl std::fmt::Debug for Target {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Target")
            .field("url", &self.url)
            .finish_non_exhaustive()
    }
}

impl Target {
    /// The target at `url` (`s3://bucket` or `s3://bucket/prefix`), with
    /// credentials from the environment.
    pub fn from_env(url: &str) -> Result<Target> {
        let env = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
        let rest = url
            .strip_prefix("s3://")
            .ok_or_else(|| fail("the copy target must be an s3:// URL"))?;
        let (bucket, prefix) = rest.split_once('/').unwrap_or((rest, ""));
        if bucket.is_empty() || prefix.split('/').any(|p| p == "..") {
            return Err(fail("the copy target names no bucket"));
        }
        let key = env("LAKESPACE_DR_COPY_ACCESS_KEY_ID")
            .ok_or_else(|| fail("LAKESPACE_DR_COPY_ACCESS_KEY_ID is not set"))?;
        let secret = env("LAKESPACE_DR_COPY_SECRET_ACCESS_KEY")
            .ok_or_else(|| fail("LAKESPACE_DR_COPY_SECRET_ACCESS_KEY is not set"))?;
        let prefix = prefix.trim_matches('/');
        let mut b = opendal::services::S3::default()
            .disable_config_load()
            .bucket(bucket)
            .root(&format!("/{prefix}"))
            .region(&env("LAKESPACE_DR_COPY_REGION").unwrap_or_else(|| "us-east-1".to_owned()))
            .access_key_id(&key)
            .secret_access_key(&secret);
        if let Some(endpoint) = env("LAKESPACE_DR_COPY_ENDPOINT") {
            b = b.endpoint(&endpoint);
        }
        let op = opendal::Operator::new(b)
            .map_err(|_| fail("the copy target's configuration is invalid"))?;
        let url = if prefix.is_empty() {
            format!("s3://{bucket}/")
        } else {
            format!("s3://{bucket}/{prefix}/")
        };
        Ok(Target { op, url })
    }

    /// The target's URL, without credentials.
    pub fn url(&self) -> &str {
        &self.url
    }

    async fn exists(&self, key: &str) -> Result<bool> {
        self.op
            .exists(key)
            .await
            .map_err(|e| fail(format!("the copy target cannot be read: {}", e.kind())))
    }

    /// Sends a local file in parts.
    async fn put_file(&self, key: &str, path: &Path) -> Result<u64> {
        let mut f = tokio::fs::File::open(path)
            .await
            .map_err(|e| fail(format!("{}: {e}", path.display())))?;
        let mut w = self
            .op
            .writer(key)
            .await
            .map_err(|e| self.failed(key, &e))?;
        let mut sent = 0u64;
        loop {
            let mut buf = vec![0u8; PART];
            let n = read_full(&mut f, &mut buf)
                .await
                .map_err(|e| fail(format!("{}: {e}", path.display())))?;
            if n == 0 {
                break;
            }
            buf.truncate(n);
            sent += n as u64;
            w.write(buf).await.map_err(|e| self.failed(key, &e))?;
        }
        w.close().await.map_err(|e| self.failed(key, &e))?;
        Ok(sent)
    }

    async fn put(&self, key: &str, bytes: Vec<u8>) -> Result<()> {
        self.op
            .write(key, bytes)
            .await
            .map(|_| ())
            .map_err(|e| self.failed(key, &e))
    }

    /// SHA-256 and size of an object at the target, read in parts, copied
    /// into `out` when one is given.
    async fn digest(
        &self,
        key: &str,
        mut out: Option<&mut tokio::fs::File>,
    ) -> Result<(String, u64)> {
        use tokio::io::AsyncWriteExt;
        let size = self
            .op
            .stat(key)
            .await
            .map_err(|e| self.failed(key, &e))?
            .content_length();
        let reader = self
            .op
            .reader(key)
            .await
            .map_err(|e| self.failed(key, &e))?;
        let mut hash = Sha256::new();
        let mut offset = 0u64;
        while offset < size {
            let end = offset.saturating_add(PART as u64).min(size);
            let part = reader
                .read(offset..end)
                .await
                .map_err(|e| self.failed(key, &e))?
                .to_bytes();
            if part.len() as u64 != end - offset {
                return Err(fail(format!(
                    "{key}: the copy target answered a short read"
                )));
            }
            hash.update(&part);
            if let Some(f) = out.as_deref_mut() {
                f.write_all(&part)
                    .await
                    .map_err(|e| fail(format!("{key}: {e}")))?;
            }
            offset = end;
        }
        if let Some(f) = out {
            f.flush().await.map_err(|e| fail(format!("{key}: {e}")))?;
        }
        Ok((format!("{:x}", hash.finalize()), size))
    }

    fn failed(&self, key: &str, e: &opendal::Error) -> crate::Error {
        // The kind only: an error's text can carry a request with headers.
        fail(format!(
            "{}{key}: the copy target refused ({})",
            self.url,
            e.kind()
        ))
    }
}

async fn read_full(f: &mut tokio::fs::File, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut filled = 0;
    while filled < buf.len() {
        let n = f.read(&mut buf[filled..]).await?;
        if n == 0 {
            break;
        }
        filled += n;
    }
    Ok(filled)
}

/// One inventory line: table, object path and content digest.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Object {
    pub(crate) table: String,
    pub(crate) path: String,
    pub(crate) digest: String,
}

/// The inventory's objects. Every one must have a digest: a checkpoint that
/// missed an object is not `VERIFIED` and is never copied.
pub(crate) fn objects(inventory: &str) -> Result<Vec<Object>> {
    inventory
        .lines()
        .filter(|l| !l.is_empty())
        .map(|line| {
            let f: Vec<&str> = line.split('\t').collect();
            match f.as_slice() {
                [table, path, _, digest]
                    if digest.len() == 64 && digest.bytes().all(|b| b.is_ascii_hexdigit()) =>
                {
                    Ok(Object {
                        table: (*table).to_owned(),
                        path: (*path).to_owned(),
                        digest: digest.to_ascii_lowercase(),
                    })
                }
                _ => Err(fail(format!("{INVENTORY} has an object without a digest"))),
            }
        })
        .collect()
}

/// Where an object goes under a fetch's objects directory: `<bucket>/<key>`.
pub(crate) fn object_file(path: &str) -> Result<String> {
    let rest = path
        .split_once("://")
        .map(|(_, r)| r)
        .ok_or_else(|| fail(format!("{path} is not an object URL")))?;
    if rest.is_empty()
        || rest
            .split('/')
            .any(|p| p.is_empty() || p == "." || p == "..")
    {
        return Err(fail(format!("{path} is not a plain object path")));
    }
    Ok(rest.to_owned())
}

/// The checkpoint's files and the digest each must have.
async fn checkpoint_files(dir: &Path, manifest: &Value) -> Result<Vec<(&'static str, String)>> {
    let digest = |v: &Value, what: &str| {
        v.as_str()
            .map(str::to_owned)
            .ok_or_else(|| fail(format!("the manifest has no digest for {what}")))
    };
    let files = vec![
        (
            ENGINE_DUMP,
            digest(&manifest["engine_db"]["sha256"], ENGINE_DUMP)?,
        ),
        (
            CATALOG_DUMP,
            digest(&manifest["catalog_db"]["sha256"], CATALOG_DUMP)?,
        ),
        (
            INVENTORY,
            digest(&manifest["catalog"]["inventory_sha256"], INVENTORY)?,
        ),
        (MANIFEST, sha256_file(&dir.join(MANIFEST)).await?),
    ];
    Ok(files)
}

/// Sends the `VERIFIED` checkpoint in `dir` and its objects to `target`
/// and reads every one back. Writes `copy-<checkpoint id>.json` beside the
/// checkpoint and returns it.
pub async fn copy(stack: &Stack, dir: &Path, target: &Target) -> Result<Value> {
    let started = Instant::now();
    let manifest = read_manifest(dir).await?;
    if manifest["status"] != "VERIFIED" {
        return Err(fail(format!(
            "the checkpoint is {}; only a VERIFIED checkpoint is copied",
            manifest["status"].as_str().unwrap_or("not verified")
        )));
    }
    let id = manifest["checkpoint_id"]
        .as_str()
        .filter(|id| uuid::Uuid::parse_str(id).is_ok())
        .ok_or_else(|| fail("the manifest has no checkpoint ID"))?
        .to_owned();
    let marker = format!("{id}/{MANIFEST_DIGEST}");
    if target.exists(&marker).await? {
        return Err(fail(format!(
            "{}{id}/ already holds a complete copy; a copy is never written over",
            target.url()
        )));
    }
    let files = checkpoint_files(dir, &manifest).await?;
    for (file, want) in &files {
        if &sha256_file(&dir.join(file)).await? != want {
            return Err(fail(format!("{file} does not match the manifest")));
        }
    }
    let inventory = tokio::fs::read_to_string(dir.join(INVENTORY))
        .await
        .map_err(|e| fail(format!("{INVENTORY}: {e}")))?;
    let objects = objects(&inventory)?;

    // The checkpoint's files, then each distinct object as the warehouse
    // holds it now, checked against the digest the checkpoint recorded.
    let mut bytes = 0u64;
    for (file, _) in &files {
        bytes += target
            .put_file(&format!("{id}/{file}"), &dir.join(file))
            .await?;
    }
    let catalog = lakespace_iceberg::catalog::connect_vending(&stack.catalog()?)
        .await
        .map_err(|_| fail("the catalog reader could not connect"))?;
    let mut ios: BTreeMap<String, FileIO> = BTreeMap::new();
    let mut sent = BTreeSet::new();
    for o in &objects {
        if sent.contains(&o.digest) {
            continue;
        }
        if !ios.contains_key(&o.table) {
            let ident = TableIdent::from_strs(o.table.split('.'))
                .map_err(|_| fail(format!("{} is not a table name", o.table)))?;
            let table = catalog
                .as_ref()
                .load_table(&ident)
                .await
                .map_err(|_| fail(format!("{}: the catalog cannot load it", o.table)))?;
            ios.insert(o.table.clone(), table.file_io().clone());
        }
        let content = ios[&o.table]
            .new_input(&o.path)
            .map_err(|_| fail(format!("{}: {} cannot be read", o.table, o.path)))?
            .read()
            .await
            .map_err(|_| fail(format!("{}: {} cannot be read", o.table, o.path)))?;
        if sha256(&content) != o.digest {
            return Err(fail(format!(
                "{}: {} changed since the checkpoint; take a new checkpoint",
                o.table, o.path
            )));
        }
        bytes += content.len() as u64;
        target
            .put(&format!("{id}/objects/{}", o.digest), content.to_vec())
            .await?;
        sent.insert(o.digest.clone());
    }

    // Read every copy back from the target before marking it complete.
    for (file, want) in &files {
        let (got, _) = target.digest(&format!("{id}/{file}"), None).await?;
        if &got != want {
            return Err(fail(format!("{id}/{file} does not read back as sent")));
        }
    }
    for digest in &sent {
        let (got, _) = target
            .digest(&format!("{id}/objects/{digest}"), None)
            .await?;
        if &got != digest {
            return Err(fail(format!(
                "{id}/objects/{digest} does not read back as sent"
            )));
        }
    }
    let manifest_digest = tokio::fs::read(dir.join(MANIFEST_DIGEST))
        .await
        .map_err(|e| fail(format!("{MANIFEST_DIGEST}: {e}")))?;
    target.put(&marker, manifest_digest).await?;

    let report = json!({
        "format": COPY_FORMAT,
        "checkpoint_id": id,
        "recovery_point_ms": manifest["recovery_point_ms"],
        "copied_at_ms": now_ms(),
        "target": format!("{}{id}/", target.url()),
        "files": files.iter().map(|(f, _)| *f).collect::<Vec<_>>(),
        "objects": objects.len(),
        "distinct_objects": sent.len(),
        "bytes": bytes,
        "status": "VERIFIED",
        "elapsed_ms": started.elapsed().as_millis() as u64,
    });
    let text = serde_json::to_string_pretty(&report).map_err(|e| fail(e.to_string()))?;
    tokio::fs::write(dir.join(format!("copy-{id}.json")), text)
        .await
        .map_err(|e| fail(format!("the report cannot be written: {e}")))?;
    Ok(report)
}

fn empty_dir(dir: &Path) -> Result<()> {
    if dir.exists()
        && std::fs::read_dir(dir)
            .map_err(|e| fail(format!("{}: {e}", dir.display())))?
            .next()
            .is_some()
    {
        return Err(fail(format!("{} is not empty", dir.display())));
    }
    std::fs::create_dir_all(dir).map_err(|e| fail(format!("{}: {e}", dir.display())))
}

async fn fetch_to(target: &Target, key: &str, path: &Path, want: &str) -> Result<u64> {
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| fail(format!("{}: {e}", parent.display())))?;
    }
    let mut f = tokio::fs::File::create(path)
        .await
        .map_err(|e| fail(format!("{}: {e}", path.display())))?;
    let (got, size) = target.digest(key, Some(&mut f)).await?;
    if got != want {
        return Err(fail(format!("{key} does not match the checkpoint")));
    }
    Ok(size)
}

/// Brings checkpoint `id`'s copy back from `target`: its files into `out`
/// (which [`crate::restore`] reads) and its objects into `objects` as
/// `<bucket>/<key>`. Both directories must be new or empty.
pub async fn fetch(target: &Target, id: &str, out: &Path, objects_dir: &Path) -> Result<Value> {
    let started = Instant::now();
    uuid::Uuid::parse_str(id).map_err(|_| fail("the checkpoint ID is not a UUID"))?;
    let marker = format!("{id}/{MANIFEST_DIGEST}");
    if !target.exists(&marker).await? {
        return Err(fail(format!(
            "{}{id}/ holds no complete copy",
            target.url()
        )));
    }
    empty_dir(out)?;
    empty_dir(objects_dir)?;
    let mut marker_file = tokio::fs::File::create(out.join(MANIFEST_DIGEST))
        .await
        .map_err(|e| fail(format!("{MANIFEST_DIGEST}: {e}")))?;
    target.digest(&marker, Some(&mut marker_file)).await?;
    let want_manifest = tokio::fs::read_to_string(out.join(MANIFEST_DIGEST))
        .await
        .map_err(|e| fail(format!("{MANIFEST_DIGEST}: {e}")))?;
    let mut bytes = fetch_to(
        target,
        &format!("{id}/{MANIFEST}"),
        &out.join(MANIFEST),
        want_manifest.trim(),
    )
    .await?;
    let manifest = read_manifest(out).await?;
    if manifest["checkpoint_id"] != id {
        return Err(fail("the copy's manifest names another checkpoint"));
    }
    for (file, want) in checkpoint_files(out, &manifest).await? {
        if file != MANIFEST {
            bytes += fetch_to(target, &format!("{id}/{file}"), &out.join(file), &want).await?;
        }
    }
    let inventory = tokio::fs::read_to_string(out.join(INVENTORY))
        .await
        .map_err(|e| fail(format!("{INVENTORY}: {e}")))?;
    let objects = objects(&inventory)?;
    for o in &objects {
        let file = objects_dir.join(object_file(&o.path)?);
        bytes += fetch_to(
            target,
            &format!("{id}/objects/{}", o.digest),
            &file,
            &o.digest,
        )
        .await?;
    }
    Ok(json!({
        "format": FETCH_FORMAT,
        "checkpoint_id": id,
        "recovery_point_ms": manifest["recovery_point_ms"],
        "source": format!("{}{id}/", target.url()),
        "checkpoint": out.display().to_string(),
        "objects_dir": objects_dir.display().to_string(),
        "objects": objects.len(),
        "bytes": bytes,
        "status": "VERIFIED",
        "elapsed_ms": started.elapsed().as_millis() as u64,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    const D: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    #[test]
    fn every_inventoried_object_needs_a_digest() {
        let ok = format!("ns.t\ts3://lake/w/a.parquet\t10\t{D}\nns.t\ts3://lake/w/m.json\t-\t{D}");
        let got = objects(&ok).unwrap();
        assert_eq!(got.len(), 2);
        assert_eq!(got[1].path, "s3://lake/w/m.json");
        for bad in [
            "ns.t\ts3://lake/w/a.parquet\t10\t-".to_owned(),
            "ns.t\ts3://lake/w/a.parquet\t10".to_owned(),
            format!("ns.t\ts3://lake/w/a.parquet\t10\t{}", &D[1..]),
        ] {
            assert!(objects(&bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn objects_land_under_their_bucket_and_key_only() {
        assert_eq!(
            object_file("s3://lake/warehouse/ns/t/data/a.parquet").unwrap(),
            "lake/warehouse/ns/t/data/a.parquet"
        );
        for bad in [
            "lake/a.parquet",
            "s3://lake/../etc/passwd",
            "s3://lake//a",
            "s3://",
            "s3://lake/./a",
        ] {
            assert!(object_file(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_target_is_an_s3_url_with_credentials_from_the_environment() {
        assert!(
            Target::from_env("/backups")
                .unwrap_err()
                .0
                .contains("s3://")
        );
        assert!(Target::from_env("s3://").unwrap_err().0.contains("bucket"));
    }
}
