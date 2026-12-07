//! Verified TLS for PostgreSQL connections that require libpq's
//! `sslmode=verify-full`, as the LakeSpace metadata store does: the server
//! certificate must chain to the configured root (`sslrootcert`) and name
//! the host that was dialled.
//!
//! tokio-postgres understands only `disable`, `prefer` and `require`, so
//! [`VerifiedSettings::parse`] takes the two libpq settings out of the
//! connection string and the connector does the verification.

use std::future::Future;
use std::io;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};

use lakespace_sql::error::{ErrorCode, LakeSpaceError, Result};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, ServerName};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio_postgres::tls::{ChannelBinding, MakeTlsConnect, TlsConnect, TlsStream};

fn invalid(what: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::Internal,
        format!("the policy store settings are invalid: {what}"),
    )
}

/// libpq `key=value` settings, split into what tokio-postgres takes and the
/// verified TLS it does not.
pub struct VerifiedSettings {
    /// The settings for tokio-postgres, with `sslmode=require`.
    pub config: tokio_postgres::Config,
    /// The connector that verifies the server against `sslrootcert`.
    pub tls: VerifiedTls,
}

impl VerifiedSettings {
    /// Parses `settings`, which must say `sslmode=verify-full` and name an
    /// `sslrootcert` file of PEM certificates.
    pub fn parse(settings: &str) -> Result<Self> {
        let mut rest = Vec::new();
        let (mut mode, mut root) = (None, None);
        for (key, value) in pairs(settings)? {
            match key.as_str() {
                "sslmode" => mode = Some(value),
                "sslrootcert" => root = Some(value),
                _ => rest.push(format!("{key}={}", quote(&value))),
            }
        }
        if mode.as_deref() != Some("verify-full") {
            return Err(invalid("sslmode must be verify-full"));
        }
        let root = root.ok_or_else(|| invalid("sslrootcert is required"))?;
        rest.push("sslmode=require".into());
        let config = rest
            .join(" ")
            .parse::<tokio_postgres::Config>()
            .map_err(|_| invalid("unknown or malformed setting"))?;
        let mut roots = rustls::RootCertStore::empty();
        for cert in CertificateDer::pem_file_iter(&root)
            .map_err(|_| invalid("sslrootcert cannot be read"))?
        {
            roots
                .add(cert.map_err(|_| invalid("sslrootcert is not PEM"))?)
                .map_err(|_| invalid("sslrootcert holds an unusable certificate"))?;
        }
        if roots.is_empty() {
            return Err(invalid("sslrootcert holds no certificate"));
        }
        let tls = rustls::ClientConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .map_err(|_| invalid("no TLS protocol version"))?
        .with_root_certificates(roots)
        .with_no_client_auth();
        Ok(VerifiedSettings {
            config,
            tls: VerifiedTls(Arc::new(tls)),
        })
    }
}

/// Splits libpq `key=value` settings; a value may be single-quoted with
/// `\'` and `\\` escapes.
fn pairs(settings: &str) -> Result<Vec<(String, String)>> {
    let mut out = Vec::new();
    let mut chars = settings.chars().peekable();
    loop {
        while chars.next_if(|c| c.is_whitespace()).is_some() {}
        if chars.peek().is_none() {
            return Ok(out);
        }
        let mut key = String::new();
        while let Some(c) = chars.next_if(|c| *c != '=' && !c.is_whitespace()) {
            key.push(c);
        }
        while chars.next_if(|c| c.is_whitespace()).is_some() {}
        if chars.next() != Some('=') || key.is_empty() {
            return Err(invalid("expected key=value"));
        }
        while chars.next_if(|c| c.is_whitespace()).is_some() {}
        let mut value = String::new();
        if chars.next_if_eq(&'\'').is_some() {
            loop {
                match chars.next() {
                    Some('\\') => {
                        value.push(chars.next().ok_or_else(|| invalid("unterminated quote"))?)
                    }
                    Some('\'') => break,
                    Some(c) => value.push(c),
                    None => return Err(invalid("unterminated quote")),
                }
            }
        } else {
            while let Some(c) = chars.next_if(|c| !c.is_whitespace()) {
                value.push(c);
            }
        }
        out.push((key, value));
    }
}

pub(crate) fn quote(value: &str) -> String {
    format!("'{}'", value.replace('\\', "\\\\").replace('\'', "\\'"))
}

/// A tokio-postgres TLS connector that verifies the server certificate
/// against the configured roots and the dialled host name.
#[derive(Clone)]
pub struct VerifiedTls(Arc<rustls::ClientConfig>);

impl<S> MakeTlsConnect<S> for VerifiedTls
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    type Stream = Verified<S>;
    type TlsConnect = Connect;
    type Error = io::Error;

    fn make_tls_connect(&mut self, domain: &str) -> io::Result<Connect> {
        let name = ServerName::try_from(domain.to_owned())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "invalid server name"))?;
        Ok(Connect {
            config: self.0.clone(),
            name,
        })
    }
}

/// One connection's TLS handshake.
pub struct Connect {
    config: Arc<rustls::ClientConfig>,
    name: ServerName<'static>,
}

impl<S> TlsConnect<S> for Connect
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    type Stream = Verified<S>;
    type Error = io::Error;
    type Future = Pin<Box<dyn Future<Output = io::Result<Verified<S>>> + Send>>;

    fn connect(self, stream: S) -> Self::Future {
        Box::pin(async move {
            tokio_rustls::TlsConnector::from(self.config)
                .connect(self.name, stream)
                .await
                .map(|s| Verified(Box::new(s)))
        })
    }
}

/// A verified TLS stream.
pub struct Verified<S>(Box<tokio_rustls::client::TlsStream<S>>);

impl<S: AsyncRead + AsyncWrite + Unpin> AsyncRead for Verified<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut *self.0).poll_read(cx, buf)
    }
}

impl<S: AsyncRead + AsyncWrite + Unpin> AsyncWrite for Verified<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut *self.0).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut *self.0).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut *self.0).poll_shutdown(cx)
    }
}

impl<S: AsyncRead + AsyncWrite + Unpin> TlsStream for Verified<S> {
    /// The server is already authenticated by its verified certificate;
    /// SCRAM runs without channel binding.
    fn channel_binding(&self) -> ChannelBinding {
        ChannelBinding::none()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_split_with_quotes() {
        let got =
            pairs(r"host=db port = 5432 password='a b\'c\\' dbname=lakespace_control").unwrap();
        assert_eq!(
            got,
            vec![
                ("host".into(), "db".into()),
                ("port".into(), "5432".into()),
                ("password".into(), r"a b'c\".into()),
                ("dbname".into(), "lakespace_control".into()),
            ]
        );
        assert!(pairs("host").is_err());
        assert!(pairs("password='open").is_err());
    }

    #[test]
    fn only_verify_full_with_a_root_is_accepted() {
        for settings in [
            "host=db sslmode=require sslrootcert=/nonexistent",
            "host=db sslmode=verify-full",
            "host=db",
        ] {
            assert!(VerifiedSettings::parse(settings).is_err(), "{settings}");
        }
        let err = VerifiedSettings::parse("host=db sslmode=verify-full sslrootcert=/nonexistent")
            .err()
            .unwrap();
        assert!(err.message.contains("sslrootcert"), "{}", err.message);
    }
}
