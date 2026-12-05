//! Stage credential vending (grammar/pipelines.md §1): the files of an
//! internal stage are listed, read and removed with short-lived storage
//! credentials issued for that one stage, only after the session checked
//! the statement's privilege on it.
//!
//! A database configured with `stage_vendor` names one storage user whose
//! own permissions cover `<lake_root>/_stages/` only. For each authorized
//! stage access the gateway calls STS `AssumeRole` as that user with a
//! session policy limited to the stage's folder and to the access that was
//! checked:
//!
//! | Access | Objects under `_stages/<id>/` | Listing |
//! |---|---|---|
//! | `READ` (`LIST`, `COPY INTO` a table) | get | names under the folder |
//! | `WRITE` (`REMOVE`, unloads) | put, delete, multipart upload | names under the folder |
//!
//! The effective permission of an issued key is the intersection of the
//! user's policy and the session policy, so it is never wider than the
//! access that was checked. Keys are cached per stage, revision and access
//! until five minutes before they expire; a stage altered or made again
//! gets keys of its own. The storage user's secret is read at start from an
//! environment variable or a file and stays in this process: it is signed
//! with, never sent, and no `Debug`, log line, error or query record shows
//! it or an issued key.

use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use futures::{StreamExt, TryStreamExt};
use lakespace_sql::error::{ErrorCode, LakeSpaceError, Result};
use lakespace_sql::plan::stages::{
    ResolvedStage, StageAccess, StageLocation, StageStorage, StageStore, StagedFile,
};
use object_store::ClientOptions;
use object_store::ObjectStore;
use object_store::aws::{AmazonS3Builder, AwsAuthorizer, AwsCredential};
use object_store::client::{HttpClient, HttpConnector, HttpRequestBody, ReqwestConnector};
use object_store::path::Path as ObjectPath;
use tokio::sync::Mutex;

use crate::config::{GatewayConfig, StageVendorConfig};
use crate::iceberg_source::profile_name;

/// Reuse an issued key until this long before it expires.
const REFRESH_BEFORE: Duration = Duration::from_secs(300);
/// An issued key may live at most this long past the requested duration
/// (clock skew); a longer one is refused as not short-lived.
const EXPIRY_SLACK: Duration = Duration::from_secs(120);

/// The stage storage of every database configured with a `stage_vendor`,
/// by storage profile name.
pub struct StageVendor {
    databases: BTreeMap<String, Arc<DatabaseVendor>>,
}

impl fmt::Debug for StageVendor {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StageVendor")
            .field("databases", &self.databases)
            .finish()
    }
}

impl StageVendor {
    /// The vendor for `config`'s databases that set `stage_vendor`, or
    /// `None` when none does. Reads each storage user's secret now: a
    /// missing one stops the gateway at start.
    pub fn open(config: &GatewayConfig) -> std::result::Result<Option<Arc<Self>>, String> {
        let mut databases = BTreeMap::new();
        for d in &config.databases {
            let Some(v) = &d.iceberg.stage_vendor else {
                continue;
            };
            let secret = v
                .secret_key
                .read()
                .map_err(|e| format!("database {}: stage_vendor secret_key: {e}", d.name))?;
            let vendor = DatabaseVendor::new(&d.iceberg.lake_root, &d.iceberg.storage, v, secret)
                .map_err(|e| format!("database {}: stage_vendor: {e}", d.name))?;
            databases.insert(profile_name(&d.name), Arc::new(vendor));
        }
        Ok((!databases.is_empty()).then(|| Arc::new(Self { databases })))
    }

    fn database(&self, stage: &ResolvedStage) -> Result<(&DatabaseVendor, String)> {
        match &stage.location {
            StageLocation::Internal { prefix, profile } => {
                let vendor = self.databases.get(profile).ok_or_else(|| {
                    LakeSpaceError::new(
                        ErrorCode::FeatureUnsupported,
                        format!(
                            "the files of stage {} are not served: its database has no stage credentials configured",
                            stage.name
                        ),
                    )
                })?;
                let key = vendor.stage_key(prefix, &stage.id)?;
                Ok((vendor.as_ref(), key))
            }
            StageLocation::External { .. } => Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "the files of an external stage are not served yet",
            )),
        }
    }

    /// How many credentials were issued for `profile` (tests).
    pub fn issued(&self, profile: &str) -> u64 {
        self.databases
            .get(profile)
            .map_or(0, |v| v.issued.load(Ordering::Relaxed))
    }

    /// True when the secret of a storage user, or any cached issued key or
    /// session token, occurs in `bytes`. For leak checks: the values never
    /// leave this process.
    pub fn contains_secret(&self, bytes: &[u8]) -> bool {
        let found = |s: &str| !s.is_empty() && bytes.windows(s.len()).any(|w| w == s.as_bytes());
        self.databases.values().any(|v| {
            found(&v.secret)
                || v.cache.try_lock().is_ok_and(|cache| {
                    cache.values().any(|c| {
                        found(&c.credential.secret_key)
                            || c.credential.token.as_deref().is_some_and(found)
                    })
                })
        })
    }
}

#[async_trait]
impl StageStorage for StageVendor {
    async fn list(&self, stage: &ResolvedStage) -> Result<Vec<StagedFile>> {
        let (vendor, key) = self.database(stage)?;
        let store = vendor.store(stage, &key).await?;
        let folder = match &stage.path {
            Some(p) => ObjectPath::parse(format!("{key}/{}", p.trim_matches('/')))
                .map_err(|_| invalid_path(p))?,
            None => store.root.clone(),
        };
        let root = format!("{}/", store.root.as_ref());
        let listed: Vec<_> = store
            .store
            .list(Some(&folder))
            .try_collect()
            .await
            .map_err(|e| storage_error(&stage.name.to_string(), "listed", &e))?;
        let mut files = Vec::with_capacity(listed.len());
        for meta in listed {
            let Some(path) = meta.location.as_ref().strip_prefix(&root) else {
                continue;
            };
            files.push(StagedFile {
                path: path.to_string(),
                size: meta.size,
                last_modified: u64::try_from(meta.last_modified.timestamp_millis())
                    .ok()
                    .map(|ms| UNIX_EPOCH + Duration::from_millis(ms)),
                etag: meta.e_tag,
            });
        }
        files.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(files)
    }

    async fn remove(&self, stage: &ResolvedStage, files: &[String]) -> Result<u64> {
        if stage.access != StageAccess::Write {
            return Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                format!("removing files of stage {} needs WRITE", stage.name),
            ));
        }
        let (vendor, key) = self.database(stage)?;
        let store = vendor.store(stage, &key).await?;
        let mut paths = Vec::with_capacity(files.len());
        for f in files {
            paths.push(file_path(&store.root, f)?);
        }
        let name = stage.name.to_string();
        // One bulk delete per batch; deleting a file that is already gone
        // succeeds, as S3's delete does.
        let locations = futures::stream::iter(paths.into_iter().map(Ok)).boxed();
        let outcomes: Vec<_> = store.store.delete_stream(locations).collect().await;
        let mut removed = 0;
        for outcome in outcomes {
            match outcome {
                Ok(_) => removed += 1,
                Err(object_store::Error::NotFound { .. }) => {}
                Err(e) => return Err(storage_error(&name, "removed", &e)),
            }
        }
        Ok(removed)
    }

    async fn store(&self, stage: &ResolvedStage) -> Result<StageStore> {
        let (vendor, key) = self.database(stage)?;
        vendor.store(stage, &key).await
    }
}

/// One database's storage user and the keys issued with it.
struct DatabaseVendor {
    bucket: String,
    /// The lake root's key prefix in the bucket, without slashes at the ends.
    lake_key: String,
    sts_endpoint: String,
    s3_endpoint: Option<String>,
    region: String,
    path_style: bool,
    access_key_id: String,
    secret: String,
    role_arn: Option<String>,
    duration_secs: u32,
    http: HttpClient,
    cache: Mutex<HashMap<(String, i64, Access), Issued>>,
    issued: AtomicU64,
}

impl fmt::Debug for DatabaseVendor {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // The secret and every issued key are left out.
        f.debug_struct("DatabaseVendor")
            .field("bucket", &self.bucket)
            .field("lake_key", &self.lake_key)
            .field("sts_endpoint", &self.sts_endpoint)
            .field("access_key_id", &self.access_key_id)
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Access {
    Read,
    Write,
}

impl From<StageAccess> for Access {
    fn from(a: StageAccess) -> Self {
        match a {
            StageAccess::Read => Access::Read,
            StageAccess::Write => Access::Write,
        }
    }
}

#[derive(Clone)]
struct Issued {
    credential: Arc<AwsCredential>,
    expires: SystemTime,
}

impl DatabaseVendor {
    fn new(
        lake_root: &str,
        storage: &BTreeMap<String, String>,
        v: &StageVendorConfig,
        secret: String,
    ) -> std::result::Result<Self, String> {
        let rest = lake_root
            .strip_prefix("s3://")
            .ok_or("the lake root is not an s3:// location")?;
        let (bucket, lake_key) = rest.split_once('/').unwrap_or((rest, ""));
        if bucket.is_empty() {
            return Err("the lake root names no bucket".into());
        }
        let http = ReqwestConnector::default()
            .connect(
                &ClientOptions::default().with_allow_http(v.sts_endpoint.starts_with("http://")),
            )
            .map_err(|e| format!("the STS client cannot be built: {e}"))?;
        Ok(Self {
            bucket: bucket.to_string(),
            lake_key: lake_key.trim_matches('/').to_string(),
            sts_endpoint: v.sts_endpoint.clone(),
            s3_endpoint: v
                .s3_endpoint
                .clone()
                .or_else(|| storage.get("s3.endpoint").cloned()),
            region: storage
                .get("s3.region")
                .cloned()
                .unwrap_or_else(|| "us-east-1".into()),
            path_style: storage
                .get("s3.path-style-access")
                .is_some_and(|v| v == "true"),
            access_key_id: v.access_key_id.clone(),
            secret,
            role_arn: v.role_arn.clone(),
            duration_secs: v.duration_secs,
            http,
            cache: Mutex::new(HashMap::new()),
            issued: AtomicU64::new(0),
        })
    }

    /// The stage's key prefix in the bucket (`<lake>/_stages/<id>`, no
    /// trailing slash), checked against this database's lake root: the
    /// prefix is derived from the stage ID, and the ID can only hold
    /// characters that cannot widen a policy resource.
    fn stage_key(&self, prefix: &str, id: &str) -> Result<String> {
        let refuse = || {
            LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                "the stage's location is outside its database's stages folder",
            )
        };
        if id.is_empty()
            || id.len() > 64
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return Err(refuse());
        }
        let key = if self.lake_key.is_empty() {
            format!("_stages/{id}")
        } else {
            format!("{}/_stages/{id}", self.lake_key)
        };
        let expected = format!("s3://{}/{key}", self.bucket);
        if prefix.trim_end_matches('/') != expected {
            return Err(refuse());
        }
        Ok(key)
    }

    /// The session policy for `access` on the objects under `key`.
    fn session_policy(&self, key: &str, access: Access) -> String {
        let objects = match access {
            Access::Read => vec!["s3:GetObject"],
            Access::Write => vec![
                "s3:PutObject",
                "s3:DeleteObject",
                "s3:AbortMultipartUpload",
                "s3:ListMultipartUploadParts",
            ],
        };
        serde_json::json!({
            "Version": "2012-10-17",
            "Statement": [
                {
                    "Effect": "Allow",
                    "Action": objects,
                    "Resource": [format!("arn:aws:s3:::{}/{key}/*", self.bucket)],
                },
                {
                    "Effect": "Allow",
                    "Action": ["s3:ListBucket"],
                    "Resource": [format!("arn:aws:s3:::{}", self.bucket)],
                    "Condition": {"StringLike": {"s3:prefix": [format!("{key}/*")]}},
                },
            ],
        })
        .to_string()
    }

    /// An object store holding a key for `stage` and its access, rooted at
    /// the stage's folder.
    async fn store(&self, stage: &ResolvedStage, key: &str) -> Result<StageStore> {
        let credential = self.credential(stage, key).await?;
        let mut builder = AmazonS3Builder::new()
            .with_bucket_name(&self.bucket)
            .with_region(&self.region)
            .with_access_key_id(&credential.key_id)
            .with_secret_access_key(&credential.secret_key)
            .with_virtual_hosted_style_request(!self.path_style);
        if let Some(token) = &credential.token {
            builder = builder.with_token(token);
        }
        if let Some(endpoint) = &self.s3_endpoint {
            builder = builder
                .with_endpoint(endpoint)
                .with_allow_http(endpoint.starts_with("http://"));
        }
        let store = builder.build().map_err(|e| {
            LakeSpaceError::new(
                ErrorCode::StorageUnavailable,
                format!("the files of stage {} cannot be opened: {e}", stage.name),
            )
        })?;
        Ok(StageStore {
            store: Arc::new(store) as Arc<dyn ObjectStore>,
            root: ObjectPath::parse(key).map_err(|_| invalid_path(key))?,
        })
    }

    /// The cached key for `stage` at its revision and access, or a new one.
    async fn credential(&self, stage: &ResolvedStage, key: &str) -> Result<Arc<AwsCredential>> {
        let access = Access::from(stage.access);
        let cache_key = (stage.id.clone(), stage.revision, access);
        let mut cache = self.cache.lock().await;
        let now = SystemTime::now();
        if let Some(c) = cache.get(&cache_key)
            && c.expires > now + REFRESH_BEFORE
        {
            return Ok(c.credential.clone());
        }
        let issued = self.assume_role(stage, key, access).await?;
        self.issued.fetch_add(1, Ordering::Relaxed);
        cache.retain(|_, c| c.expires > now);
        let credential = issued.credential.clone();
        cache.insert(cache_key, issued);
        Ok(credential)
    }

    /// Calls STS `AssumeRole` as the storage user with the session policy
    /// for `access` on `key`.
    async fn assume_role(
        &self,
        stage: &ResolvedStage,
        key: &str,
        access: Access,
    ) -> Result<Issued> {
        let unavailable = |why: String| {
            LakeSpaceError::new(
                ErrorCode::StorageUnavailable,
                format!(
                    "storage credentials for stage {} could not be issued: {why}",
                    stage.name
                ),
            )
            .with_hint("try again; if it persists, check the stage credential settings")
        };
        // Built in its own scope: the serializer is not `Send`.
        let body = {
            let mut form = form_urlencoded::Serializer::new(String::new());
            form.append_pair("Action", "AssumeRole")
                .append_pair("Version", "2011-06-15")
                .append_pair("DurationSeconds", &self.duration_secs.to_string())
                .append_pair("RoleSessionName", &session_name(&stage.id))
                .append_pair("Policy", &self.session_policy(key, access));
            if let Some(arn) = &self.role_arn {
                form.append_pair("RoleArn", arn);
            }
            form.finish()
        };
        let mut request = http::Request::builder()
            .method(http::Method::POST)
            .uri(&self.sts_endpoint)
            .header(
                http::header::CONTENT_TYPE,
                "application/x-www-form-urlencoded",
            )
            .body(HttpRequestBody::from(body))
            .map_err(|_| unavailable("the STS endpoint is not a valid URL".into()))?;
        let signer = AwsCredential {
            key_id: self.access_key_id.clone(),
            secret_key: self.secret.clone(),
            token: None,
        };
        AwsAuthorizer::new(&signer, "sts", &self.region)
            .try_authorize(&mut request, None)
            .map_err(|_| unavailable("the request could not be signed".into()))?;
        let response = self
            .http
            .execute(request)
            .await
            .map_err(|e| unavailable(format!("STS is unreachable ({:?})", e.kind())))?;
        let status = response.status();
        let bytes = response
            .into_body()
            .bytes()
            .await
            .map_err(|_| unavailable("the STS response could not be read".into()))?;
        let text = String::from_utf8_lossy(&bytes);
        if !status.is_success() {
            // STS error codes and messages carry no secret; keep them short.
            let code = xml_value(&text, "Code").unwrap_or_default();
            let message: String = xml_value(&text, "Message")
                .unwrap_or_default()
                .chars()
                .take(200)
                .collect();
            return Err(unavailable(format!(
                "STS answered {} {code} {message}",
                status.as_u16()
            )));
        }
        let credentials = xml_value(&text, "Credentials")
            .ok_or_else(|| unavailable("STS returned no credentials".into()))?;
        let field = |name: &str| {
            xml_value(&credentials, name)
                .filter(|v| !v.is_empty())
                .ok_or_else(|| unavailable(format!("STS returned no {name}")))
        };
        let credential = AwsCredential {
            key_id: field("AccessKeyId")?,
            secret_key: field("SecretAccessKey")?,
            token: Some(field("SessionToken")?),
        };
        let expires = chrono::DateTime::parse_from_rfc3339(&field("Expiration")?)
            .ok()
            .and_then(|t| u64::try_from(t.timestamp_millis()).ok())
            .map(|ms| UNIX_EPOCH + Duration::from_millis(ms))
            .ok_or_else(|| unavailable("STS returned an unreadable expiry".into()))?;
        let longest =
            SystemTime::now() + Duration::from_secs(u64::from(self.duration_secs)) + EXPIRY_SLACK;
        if expires > longest {
            return Err(unavailable(
                "STS issued a credential that outlives the configured duration".into(),
            ));
        }
        Ok(Issued {
            credential: Arc::new(credential),
            expires,
        })
    }
}

/// An auditable STS session name for one stage (`[\w+=,.@-]{2,64}`).
fn session_name(id: &str) -> String {
    let id: String = id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .take(48)
        .collect();
    format!("lakespace-stage-{id}")
}

/// A file named relative to a stage, as an object path below `root`:
/// no empty, `.` or `..` parts and no leading `/`.
fn file_path(root: &ObjectPath, file: &str) -> Result<ObjectPath> {
    if file.is_empty()
        || file.starts_with('/')
        || file
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err(invalid_path(file));
    }
    ObjectPath::parse(format!("{}/{file}", root.as_ref())).map_err(|_| invalid_path(file))
}

fn invalid_path(path: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::InvalidProperty,
        format!("{path:?} is not a valid path within a stage"),
    )
}

/// A storage error for `stage`. object_store errors name the operation,
/// the path and the store's answer, never the request's key.
fn storage_error(stage: &str, what: &str, e: &object_store::Error) -> LakeSpaceError {
    match e {
        object_store::Error::PermissionDenied { .. }
        | object_store::Error::Unauthenticated { .. } => LakeSpaceError::new(
            ErrorCode::PermissionDenied,
            format!("the files of stage {stage} could not be {what}: storage refused access"),
        ),
        _ => LakeSpaceError::new(
            ErrorCode::StorageUnavailable,
            format!("the files of stage {stage} could not be {what}: {e}"),
        )
        .with_hint("try again"),
    }
}

/// The text of the first `<name>...</name>` element in `xml`, unescaped.
fn xml_value(xml: &str, name: &str) -> Option<String> {
    let open = format!("<{name}>");
    let close = format!("</{name}>");
    let start = xml.find(&open)? + open.len();
    let end = start + xml[start..].find(&close)?;
    Some(
        xml[start..end]
            .trim()
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&apos;", "'")
            .replace("&amp;", "&"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::SecretSource;
    use datafusion::common::TableReference;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    const SECRET: &str = "vendor-secret-value-0192";
    const ISSUED_SECRET: &str = "issued-secret-value-7f3a";
    const TOKEN: &str = "issued-session-token-c4d2";
    const ID: &str = "0192f0a4-7b1c-7d3e-9a2b-3c4d5e6f7a8b";

    fn vendor(sts: &str, duration_secs: u32) -> DatabaseVendor {
        let config = StageVendorConfig {
            sts_endpoint: sts.into(),
            s3_endpoint: Some("http://127.0.0.1:9".into()),
            access_key_id: "lakespace_stage_vendor".into(),
            secret_key: SecretSource::Env("UNUSED".into()),
            role_arn: None,
            duration_secs,
        };
        DatabaseVendor::new(
            "s3://lake/warehouse",
            &BTreeMap::from([("s3.path-style-access".into(), "true".into())]),
            &config,
            SECRET.into(),
        )
        .unwrap()
    }

    fn stage(access: StageAccess) -> ResolvedStage {
        ResolvedStage {
            name: TableReference::full("lake", "sales", "landing"),
            id: ID.into(),
            revision: 3,
            location: StageLocation::Internal {
                prefix: format!("s3://lake/warehouse/_stages/{ID}/"),
                profile: profile_name("lake"),
            },
            path: None,
            format: None,
            access,
        }
    }

    /// Serves `answers` in order on a local port, one connection each, and
    /// returns every request it received.
    async fn sts(answers: Vec<(u16, String)>) -> (String, tokio::task::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let served = tokio::spawn(async move {
            let mut requests = Vec::new();
            for (status, body) in answers {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                let mut buf = [0u8; 8192];
                loop {
                    let n = socket.read(&mut buf).await.unwrap();
                    request.extend_from_slice(&buf[..n]);
                    let text = String::from_utf8_lossy(&request).to_string();
                    if let Some(head) = text.find("\r\n\r\n") {
                        let length = text[..head]
                            .lines()
                            .find_map(|l| {
                                l.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .map(|v| v.trim().parse::<usize>().unwrap())
                            })
                            .unwrap_or(0);
                        if request.len() >= head + 4 + length {
                            break;
                        }
                    }
                    if n == 0 {
                        break;
                    }
                }
                let answer = format!(
                    "HTTP/1.1 {status} X\r\ncontent-type: text/xml\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                socket.write_all(answer.as_bytes()).await.unwrap();
                socket.shutdown().await.unwrap();
                requests.push(String::from_utf8_lossy(&request).to_string());
            }
            requests
        });
        (address, served)
    }

    fn issued(expires: chrono::DateTime<chrono::Utc>) -> String {
        format!(
            "<AssumeRoleResponse><AssumeRoleResult><Credentials>\
             <AccessKeyId>ASIAISSUED</AccessKeyId><SecretAccessKey>{ISSUED_SECRET}</SecretAccessKey>\
             <SessionToken>{TOKEN}</SessionToken><Expiration>{}</Expiration>\
             </Credentials></AssumeRoleResult></AssumeRoleResponse>",
            expires.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
        )
    }

    fn in_secs(secs: i64) -> chrono::DateTime<chrono::Utc> {
        chrono::DateTime::from_timestamp(
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_secs() as i64
                + secs,
            0,
        )
        .unwrap()
    }

    /// The session policy is the checked access on the stage's own folder:
    /// READ gets objects, WRITE puts and deletes them, both list names
    /// under the folder only.
    #[test]
    fn the_session_policy_is_the_checked_access_on_one_stage_folder() {
        let v = vendor("http://127.0.0.1:9", 900);
        let key = v
            .stage_key(&format!("s3://lake/warehouse/_stages/{ID}/"), ID)
            .unwrap();
        assert_eq!(key, format!("warehouse/_stages/{ID}"));
        let read: serde_json::Value =
            serde_json::from_str(&v.session_policy(&key, Access::Read)).unwrap();
        let statements = read["Statement"].as_array().unwrap();
        assert_eq!(statements.len(), 2);
        assert_eq!(statements[0]["Action"], serde_json::json!(["s3:GetObject"]));
        assert_eq!(
            statements[0]["Resource"],
            serde_json::json!([format!("arn:aws:s3:::lake/warehouse/_stages/{ID}/*")])
        );
        assert_eq!(
            statements[1]["Action"],
            serde_json::json!(["s3:ListBucket"])
        );
        assert_eq!(
            statements[1]["Condition"]["StringLike"]["s3:prefix"],
            serde_json::json!([format!("warehouse/_stages/{ID}/*")])
        );
        let write: serde_json::Value =
            serde_json::from_str(&v.session_policy(&key, Access::Write)).unwrap();
        let actions = write["Statement"][0]["Action"].as_array().unwrap();
        assert!(actions.contains(&serde_json::json!("s3:PutObject")));
        assert!(actions.contains(&serde_json::json!("s3:DeleteObject")));
        assert!(!actions.contains(&serde_json::json!("s3:GetObject")));
        for policy in [&read, &write] {
            let text = policy.to_string();
            assert!(!text.contains("\"*\"") && !text.contains("s3:*"), "{text}");
        }

        // A location that is not this stage's folder under this lake is
        // refused, as is an ID that could widen a resource.
        for (prefix, id) in [
            (format!("s3://lake/warehouse/_stages/{ID}/"), "other-id"),
            (format!("s3://lake/other/_stages/{ID}/"), ID),
            (format!("s3://other/warehouse/_stages/{ID}/"), ID),
            ("s3://lake/warehouse/_stages/*/".into(), "*"),
            ("s3://lake/warehouse/_stages/a/../b/".into(), "a/../b"),
            ("s3://lake/warehouse/_stages//".into(), ""),
        ] {
            let e = v.stage_key(&prefix, id).unwrap_err();
            assert_eq!(e.code, ErrorCode::PermissionDenied, "{prefix}");
        }
        assert!(file_path(&ObjectPath::parse(&key).unwrap(), "in/a.csv").is_ok());
        for bad in ["", "/a", "a//b", "../a", "a/./b", "a/.."] {
            assert!(
                file_path(&ObjectPath::parse(&key).unwrap(), bad).is_err(),
                "{bad}"
            );
        }
    }

    /// A credential is issued through a signed `AssumeRole` that carries the
    /// session policy and never the storage user's secret, then cached per
    /// stage, revision and access.
    #[tokio::test]
    async fn credentials_are_issued_per_stage_revision_and_access() {
        let (address, served) = sts(vec![
            (200, issued(in_secs(900))),
            (200, issued(in_secs(900))),
            (200, issued(in_secs(900))),
        ])
        .await;
        let v = vendor(&address, 900);
        let key = format!("warehouse/_stages/{ID}");
        let read = stage(StageAccess::Read);
        let first = v.credential(&read, &key).await.unwrap();
        assert_eq!(first.key_id, "ASIAISSUED");
        assert_eq!(first.token.as_deref(), Some(TOKEN));
        // Cached for the same stage, revision and access.
        v.credential(&read, &key).await.unwrap();
        assert_eq!(v.issued.load(Ordering::Relaxed), 1);
        // WRITE and a new revision each get their own.
        v.credential(&stage(StageAccess::Write), &key)
            .await
            .unwrap();
        let mut altered = stage(StageAccess::Read);
        altered.revision += 1;
        v.credential(&altered, &key).await.unwrap();
        assert_eq!(v.issued.load(Ordering::Relaxed), 3);

        let requests = served.await.unwrap();
        assert_eq!(requests.len(), 3);
        for r in &requests {
            assert!(!r.contains(SECRET), "the secret was sent");
            assert!(r.contains("Action=AssumeRole"), "{r}");
            assert!(r.contains("DurationSeconds=900"), "{r}");
            assert!(
                r.to_ascii_lowercase()
                    .contains("authorization: aws4-hmac-sha256 credential=lakespace_stage_vendor/"),
                "unsigned: {r}"
            );
            assert!(r.contains("%2Fsts%2Faws4_request") || r.contains("/sts/aws4_request"));
        }
        let policy = |r: &str| {
            let body = &r[r.find("\r\n\r\n").unwrap() + 4..];
            let (_, p) = form_urlencoded::parse(body.as_bytes())
                .find(|(k, _)| k == "Policy")
                .unwrap();
            serde_json::from_str::<serde_json::Value>(&p).unwrap()
        };
        assert_eq!(
            policy(&requests[0])["Statement"][0]["Action"],
            serde_json::json!(["s3:GetObject"])
        );
        assert_eq!(
            policy(&requests[1])["Statement"][0]["Action"][0],
            serde_json::json!("s3:PutObject")
        );

        // Neither Debug nor the leak check's own output shows a value.
        let shown = format!("{v:?}");
        for value in [SECRET, ISSUED_SECRET, TOKEN] {
            assert!(!shown.contains(value), "{shown}");
        }
        let all = StageVendor {
            databases: BTreeMap::from([(profile_name("lake"), Arc::new(v))]),
        };
        assert!(all.contains_secret(format!("x{TOKEN}x").as_bytes()));
        assert!(all.contains_secret(ISSUED_SECRET.as_bytes()));
        assert!(all.contains_secret(SECRET.as_bytes()));
        assert!(!all.contains_secret(b"nothing here"));
        assert!(!format!("{all:?}").contains(SECRET));
    }

    /// A refusal, an unreachable STS or a credential that outlives its
    /// duration is an error that names the stage, never a secret.
    #[tokio::test]
    async fn failures_name_the_stage_and_no_secret() {
        let (address, served) = sts(vec![
            (
                403,
                "<ErrorResponse><Error><Code>AccessDenied</Code>\
                 <Message>Access denied</Message></Error></ErrorResponse>"
                    .into(),
            ),
            (200, issued(in_secs(43_200))),
            (200, "<AssumeRoleResponse/>".into()),
        ])
        .await;
        let v = vendor(&address, 900);
        let key = format!("warehouse/_stages/{ID}");
        let read = stage(StageAccess::Read);
        let mut errors = Vec::new();
        for _ in 0..3 {
            errors.push(v.credential(&read, &key).await.unwrap_err());
        }
        served.await.unwrap();
        let unreachable = vendor("http://127.0.0.1:9", 900);
        errors.push(unreachable.credential(&read, &key).await.unwrap_err());
        for (e, says) in errors.iter().zip([
            "STS answered 403 AccessDenied",
            "outlives the configured duration",
            "no credentials",
            "STS is unreachable",
        ]) {
            assert_eq!(e.code, ErrorCode::StorageUnavailable);
            let text = format!("{e} {e:?}");
            assert!(
                text.contains("lake.sales.landing") && text.contains(says),
                "{text}"
            );
            for value in [SECRET, ISSUED_SECRET, TOKEN] {
                assert!(!text.contains(value), "{text}");
            }
        }
        assert_eq!(v.issued.load(Ordering::Relaxed), 0);

        // An external stage, or a database without a vendor, is refused
        // before any call.
        let all = StageVendor {
            databases: BTreeMap::new(),
        };
        let e = all.list(&read).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::FeatureUnsupported);
        let mut external = stage(StageAccess::Read);
        external.location = StageLocation::External {
            connection: "c".into(),
            path: "p".into(),
        };
        let e = all.store(&external).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::FeatureUnsupported);
        // Removing needs a WRITE resolution.
        let e = all.remove(&read, &["a".into()]).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::PermissionDenied);
    }

    #[test]
    fn sts_values_are_unescaped_and_session_names_are_bounded() {
        assert_eq!(
            xml_value("<A><Token>a&amp;b&lt;c</Token></A>", "Token").as_deref(),
            Some("a&b<c")
        );
        assert_eq!(xml_value("<A/>", "Token"), None);
        let name = session_name(&"x".repeat(100));
        assert!(name.len() <= 64, "{name}");
        assert_eq!(session_name(ID), format!("lakespace-stage-{ID}"));
    }
}
