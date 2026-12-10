//! The gateway's signed, one-use callback for an authorized PostgreSQL scan.
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aws_lc_rs::signature::Ed25519KeyPair;
use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use lakespace_sql::legacy;
use lakespace_sql::plan::connections::{ConnectionInfo, MANAGED_SCHEME};
use lakespace_sql::plan::linked::Reader;
use lakespace_sql::{ErrorCode, LakeSpaceError};
use tokio_postgres::Client;
use zeroize::{Zeroize, Zeroizing};

use crate::config::PostgresReaderConfig;
use crate::pg_tls::{VerifiedSettings, quote};

pub(crate) struct Broker {
    client: reqwest::Client,
    url: reqwest::Url,
    key: Ed25519KeyPair,
    kid: String,
    tenant: String,
    source: VerifiedSettings,
    metadata_database: String,
}

fn refused() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::PermissionDenied,
        "the PostgreSQL credential request was refused",
    )
}
fn unavailable() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::StorageUnavailable,
        "the linked PostgreSQL source could not be opened",
    )
}

impl Broker {
    pub(crate) fn new(settings: &PostgresReaderConfig) -> Result<Self, String> {
        let url = reqwest::Url::parse(&settings.broker_url)
            .map_err(|_| "invalid PostgreSQL broker URL")?;
        if url.scheme() != "https"
            || url.host().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
            || settings.tenant.is_empty()
            || settings.signing_key_id.is_empty()
            || settings.metadata_database.is_empty()
        {
            return Err(
                "the PostgreSQL broker needs an HTTPS URL, tenant, signing key ID and metadata database"
                    .into(),
            );
        }
        let roots = reqwest::Certificate::from_pem_bundle(
            &std::fs::read(&settings.broker_ca).map_err(|_| "cannot read broker CA")?,
        )
        .map_err(|_| "invalid broker CA")?;
        if roots.is_empty() {
            return Err("empty broker CA".into());
        }
        let client = reqwest::Client::builder()
            .https_only(true)
            .tls_certs_only(roots)
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|_| "cannot configure PostgreSQL credential broker")?;
        let encoded = settings.signing_key.read_raw()?;
        let seed = Zeroizing::new(
            STANDARD
                .decode(encoded.trim())
                .map_err(|_| "invalid gateway callback key")?,
        );
        let key = Ed25519KeyPair::from_seed_unchecked(&seed)
            .map_err(|_| "invalid gateway callback key")?;
        let source = VerifiedSettings::parse(&format!(
            "sslmode=verify-full sslrootcert={}",
            quote(
                settings
                    .source_ca
                    .to_str()
                    .ok_or("invalid PostgreSQL source CA path")?
            )
        ))
        .map_err(|_| "invalid PostgreSQL source CA")?;
        Ok(Self {
            client,
            url,
            key,
            kid: settings.signing_key_id.clone(),
            tenant: settings.tenant.clone(),
            source,
            metadata_database: settings.metadata_database.clone(),
        })
    }

    pub(crate) async fn open(
        &self,
        reader: &Reader,
        connection: &ConnectionInfo,
        db: &str,
    ) -> Result<Arc<Client>, LakeSpaceError> {
        let managed = connection
            .secret
            .strip_prefix(MANAGED_SCHEME)
            .or_else(|| legacy::earlier_managed_name(&connection.secret));
        if managed != Some(connection.name.as_str()) || connection.connector_type != "POSTGRES" {
            return Err(refused());
        }
        let (address, database) = connection.endpoint.split_once('/').ok_or_else(refused)?;
        let (host, port) = match address.split_once(':') {
            Some((host, port)) => (host, port.parse::<u16>().map_err(|_| refused())?),
            None => (address, 5432),
        };
        if host.is_empty()
            || port == 0
            || !host
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-'))
            || database.is_empty()
            || database.eq_ignore_ascii_case(&self.metadata_database)
            || !database
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'$' | b'-' | b'.'))
        {
            return Err(refused());
        }
        let host = host.to_ascii_lowercase();
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| unavailable())?
            .as_secs();
        let header =
            serde_json::json!({"alg":"EdDSA","typ":"lakespace-service+jwt","kid":self.kid});
        let claims = serde_json::json!({"iss":"lakespace-gateway","aud":"lakespace-control/catalog/postgres-reader","op":"vend_postgres_reader","tenant":self.tenant,
            "sub":reader.principal,"role":reader.role,"sid":reader.session_id,"scv":reader.context_version,
            "iat":now,"exp":now+15,"jti":uuid::Uuid::new_v4().to_string(),
            "connection":connection.name,"connection_id":connection.id,"endpoint_revision":connection.endpoint_revision,
            "host":host,"port":port,"database":database,"linked_database":db});
        let body = format!(
            "{}.{}",
            URL_SAFE_NO_PAD.encode(header.to_string()),
            URL_SAFE_NO_PAD.encode(claims.to_string())
        );
        let token = Zeroizing::new(format!(
            "{body}.{}",
            URL_SAFE_NO_PAD.encode(self.key.sign(body.as_bytes()).as_ref())
        ));
        let mut response = self
            .client
            .post(self.url.clone())
            .bearer_auth(token.as_str())
            .send()
            .await
            .map_err(|_| unavailable())?;
        if !response.status().is_success() {
            return Err(refused());
        }
        const MAX_BYTES: usize = 65536;
        let len = response
            .content_length()
            .and_then(|n| usize::try_from(n).ok())
            .filter(|n| (6..=MAX_BYTES).contains(n))
            .ok_or_else(refused)?;
        let mut credential = Zeroizing::new(Vec::with_capacity(len));
        while let Some(chunk) = response.chunk().await.map_err(|_| unavailable())? {
            let fits = chunk.len() <= len - credential.len();
            if fits {
                credential.extend_from_slice(&chunk);
            }
            if let Ok(mut owned) = chunk.try_into_mut() {
                owned.as_mut().zeroize()
            }
            if !fits {
                return Err(refused());
            }
        }
        if credential.len() != len {
            return Err(refused());
        }
        let user_len =
            u32::from_be_bytes(credential[..4].try_into().map_err(|_| refused())?) as usize;
        let (username, password) = credential[4..]
            .split_at_checked(user_len)
            .ok_or_else(refused)?;
        if username.is_empty() || password.is_empty() {
            return Err(refused());
        }
        let mut config = self.source.config.clone();
        config.host(&host).port(port).dbname(database).user(std::str::from_utf8(username).map_err(|_|refused())?).password(password)
            .options("-c default_transaction_read_only=on -c search_path=pg_catalog -c statement_timeout=60000");
        drop(credential);
        let (client, connection) = tokio::time::timeout(
            Duration::from_secs(5),
            config.connect(self.source.tls.clone()),
        )
        .await
        .map_err(|_| unavailable())?
        .map_err(|_| unavailable())?;
        drop(config);
        tokio::spawn(connection);
        Ok(Arc::new(client))
    }
}
