//! The gateway process configuration (`nova-gateway --config <file>`).
//!
//! One JSON file, kept outside Git with the deployment's other files. It
//! names where to listen, the TLS identity, the tables sessions can read, and
//! a static policy: users, the roles each may activate, and each role's table
//! grants with optional row filters and column masks.
//!
//! The static policy is the W2 stand-in for the Nova policy store (ADR-003
//! D1, W3). It is fail-closed like the store will be: a table no grant names
//! is refused, a policy expression that does not compile against its table
//! stops the gateway at start, and there is no setting that turns policy off.
//! Static sign-in (salted SHA-256 password hashes) is for tests; identity
//! assertions (IDENTITY_ASSERTION.md) are the product sign-in.
//!
//! The file is never printed: [`GatewayConfig`] has no `Debug`.

use std::collections::{BTreeMap, BTreeSet};
use std::net::SocketAddr;
use std::path::PathBuf;

use serde::Deserialize;

/// The whole configuration file.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GatewayConfig {
    /// The Flight SQL listen address.
    pub listen: SocketAddr,
    /// The TLS identity. Required unless `listen` is a loopback address.
    #[serde(default)]
    pub tls: Option<TlsConfig>,
    /// How long a session lives after sign-in.
    #[serde(default = "default_ttl")]
    pub session_ttl_secs: u64,
    pub tables: Vec<TableConfig>,
    pub users: Vec<UserConfig>,
    pub roles: Vec<RoleConfig>,
    /// Identity assertion public keys: `kid` to a standard-base64 Ed25519
    /// key. Without them, assertion sign-in is refused.
    #[serde(default)]
    pub assertion_keys: BTreeMap<String, String>,
    /// The catalog of the `iceberg` tables.
    #[serde(default)]
    pub iceberg: Option<IcebergConfig>,
}

fn default_ttl() -> u64 {
    3600
}

/// PEM files of the gateway's certificate chain and private key.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TlsConfig {
    pub cert: PathBuf,
    pub key: PathBuf,
}

/// A table sessions can read, by its three-part name.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TableConfig {
    /// `database.schema.table`, lower case.
    pub name: String,
    /// A Parquet file, or a directory of Parquet files.
    #[serde(default)]
    pub parquet: Option<PathBuf>,
    /// An Iceberg table of the `iceberg` catalog, as `namespace.table`.
    /// Each query reads its current snapshot.
    #[serde(default)]
    pub iceberg: Option<String>,
}

/// The Iceberg REST catalog (Polaris) Iceberg tables are read through, as
/// one read-only principal with vended, table-scoped storage credentials.
/// The gateway holds no storage key.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct IcebergConfig {
    pub uri: String,
    pub warehouse: String,
    /// `client_id:client_secret` of the principal. Never printed.
    pub credential: String,
    #[serde(default = "default_scope")]
    pub scope: String,
    /// The location every table lives under, like `s3://bucket/warehouse`.
    pub lake_root: String,
    /// Non-secret storage settings: `s3.region`, `s3.endpoint`,
    /// `s3.path-style-access`.
    #[serde(default)]
    pub storage: BTreeMap<String, String>,
}

fn default_scope() -> String {
    "PRINCIPAL_ROLE:ALL".into()
}

/// The storage settings an Iceberg source may set. Keys, secrets and
/// tokens come only from the catalog, per table.
pub const STORAGE_SETTINGS: [&str; 3] = ["s3.region", "s3.endpoint", "s3.path-style-access"];

/// A user who may sign in with a password (tests).
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UserConfig {
    pub name: String,
    /// `user` (default) or `service`. Only users sign in with a password.
    #[serde(default = "default_kind")]
    pub kind: String,
    /// A disabled principal cannot sign in at all.
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    /// The purposes a service principal's assertions may name.
    #[serde(default)]
    pub purposes: Vec<String>,
    /// Password sign-in (tests): hex salt, and `SHA-256(salt || password)`
    /// in hex. Without them the principal signs in only by assertion.
    #[serde(default)]
    pub salt: Option<String>,
    #[serde(default)]
    pub password_sha256: Option<String>,
    /// The role a password session starts with; one of `roles`.
    #[serde(default)]
    pub default_role: Option<String>,
    /// The roles the principal may activate.
    pub roles: Vec<String>,
}

fn default_kind() -> String {
    "user".into()
}

fn default_enabled() -> bool {
    true
}

/// A role and the tables it may read.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RoleConfig {
    pub name: String,
    pub grants: Vec<GrantConfig>,
}

/// Read access to one table, with its policies as SQL expressions over the
/// table's columns.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GrantConfig {
    pub table: String,
    #[serde(default)]
    pub row_filter: Option<String>,
    /// Column name to the expression read in its place.
    #[serde(default)]
    pub masks: BTreeMap<String, String>,
}

impl GatewayConfig {
    /// Parses and checks the file's own consistency. Policy expressions are
    /// compiled later, against the tables' schemas.
    pub fn parse(text: &str) -> Result<Self, String> {
        let config: GatewayConfig =
            serde_json::from_str(text).map_err(|e| format!("the configuration is invalid: {e}"))?;
        config.check()?;
        Ok(config)
    }

    fn check(&self) -> Result<(), String> {
        if self.tls.is_none() && !self.listen.ip().is_loopback() {
            return Err(format!(
                "listening on {} needs TLS; set tls, or listen on a loopback address",
                self.listen
            ));
        }
        let mut tables = BTreeSet::new();
        for t in &self.tables {
            let parts: Vec<&str> = t.name.split('.').collect();
            if parts.len() != 3 || parts.iter().any(|p| p.is_empty()) {
                return Err(format!(
                    "table {} needs a three-part name: database.schema.table",
                    t.name
                ));
            }
            if !tables.insert(t.name.as_str()) {
                return Err(format!("table {} is listed twice", t.name));
            }
            match (&t.parquet, &t.iceberg) {
                (Some(_), None) => {}
                (None, Some(ident)) => {
                    if self.iceberg.is_none() {
                        return Err(format!(
                            "table {} is an Iceberg table, but there is no iceberg catalog",
                            t.name
                        ));
                    }
                    if ident.split('.').count() < 2 || ident.split('.').any(str::is_empty) {
                        return Err(format!("table {}: iceberg needs namespace.table", t.name));
                    }
                }
                _ => {
                    return Err(format!(
                        "table {} needs exactly one of parquet and iceberg",
                        t.name
                    ));
                }
            }
        }
        if let Some(i) = &self.iceberg {
            if let Some(key) = i
                .storage
                .keys()
                .find(|k| !STORAGE_SETTINGS.contains(&k.as_str()))
            {
                return Err(format!(
                    "iceberg storage setting {key} is not allowed; storage credentials \
                     are vended by the catalog per table"
                ));
            }
            if i.credential
                .split_once(':')
                .is_none_or(|(id, secret)| id.is_empty() || secret.is_empty())
            {
                return Err("iceberg credential must be client_id:client_secret".into());
            }
        }
        let mut roles = BTreeSet::new();
        for r in &self.roles {
            if r.name.is_empty() || !roles.insert(r.name.as_str()) {
                return Err(format!("role {:?} is empty or listed twice", r.name));
            }
            for g in &r.grants {
                if !tables.contains(g.table.as_str()) {
                    return Err(format!(
                        "role {} grants table {}, which is not configured",
                        r.name, g.table
                    ));
                }
            }
        }
        let mut users = BTreeSet::new();
        for u in &self.users {
            if u.name.is_empty() || !users.insert(u.name.as_str()) {
                return Err(format!("user {:?} is empty or listed twice", u.name));
            }
            if let Some(r) = u.roles.iter().find(|r| !roles.contains(r.as_str())) {
                return Err(format!(
                    "user {} names role {r}, which is not configured",
                    u.name
                ));
            }
            if u.kind != "user" && u.kind != "service" {
                return Err(format!("user {}'s kind must be user or service", u.name));
            }
            if u.kind == "user" && !u.purposes.is_empty() {
                return Err(format!(
                    "user {} is not a service; it has no purposes",
                    u.name
                ));
            }
            match (&u.salt, &u.password_sha256, &u.default_role) {
                (None, None, None) => {}
                (Some(salt), Some(hash), Some(role)) if u.kind == "user" => {
                    if !u.roles.contains(role) {
                        return Err(format!(
                            "user {}'s default role must be one of the user's roles",
                            u.name
                        ));
                    }
                    if hex(salt).is_none() || hex(hash).map(|h| h.len()) != Some(32) {
                        return Err(format!(
                            "user {} needs a hex salt and a hex SHA-256 password hash",
                            u.name
                        ));
                    }
                }
                _ => {
                    return Err(format!(
                        "user {}: password sign-in needs salt, password_sha256 and \
                         default_role together, and only for kind user",
                        u.name
                    ));
                }
            }
        }
        Ok(())
    }
}

/// Bytes of a hex string; `None` when it is not hex.
pub(crate) fn hex(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::GatewayConfig;

    fn config(listen: &str, extra: &str) -> String {
        format!(
            r#"{{
              "listen": "{listen}",
              "tables": [{{"name": "nova.public.t", "parquet": "/x"}}],
              "users": [{{"name": "alice", "salt": "00ff",
                          "password_sha256": "{h}",
                          "default_role": "analyst", "roles": ["analyst"]}}],
              "roles": [{{"name": "analyst", "grants": [{{"table": "nova.public.t"}}]}}]
              {extra}
            }}"#,
            h = "ab".repeat(32)
        )
    }

    #[test]
    fn a_consistent_file_parses() {
        let c = GatewayConfig::parse(&config("127.0.0.1:0", "")).unwrap();
        assert_eq!(c.session_ttl_secs, 3600);
    }

    #[test]
    fn inconsistent_files_are_refused() {
        // Plain text off loopback.
        let e = GatewayConfig::parse(&config("0.0.0.0:32010", ""))
            .err()
            .unwrap();
        assert!(e.contains("needs TLS"), "{e}");
        // Unknown settings, such as a switch to turn policy off, are refused.
        let e = GatewayConfig::parse(&config("127.0.0.1:0", r#", "policy": "off""#))
            .err()
            .unwrap();
        assert!(e.contains("unknown field"), "{e}");
        let c = config("127.0.0.1:0", "");
        for (from, to) in [
            ("nova.public.t\", \"parquet", "t\", \"parquet"),
            ("\"roles\": [\"analyst\"]", "\"roles\": [\"admin\"]"),
            (
                "\"default_role\": \"analyst\"",
                "\"default_role\": \"admin\"",
            ),
            ("\"00ff\"", "\"xyz\""),
        ] {
            assert!(
                GatewayConfig::parse(&c.replacen(from, to, 1)).is_err(),
                "{to}"
            );
        }
    }

    /// An Iceberg catalog with vended credentials parses; a storage key in
    /// the file, a table with two sources, or an Iceberg table without a
    /// catalog is refused.
    #[test]
    fn iceberg_sources_take_no_storage_keys() {
        let catalog = |storage: &str| {
            format!(
                r#", "iceberg": {{"uri": "http://127.0.0.1:1/api/catalog", "warehouse": "w",
                     "credential": "id:secret", "lake_root": "s3://b/w",
                     "storage": {{{storage}}}}}"#
            )
        };
        let iceberg_table = |c: &str| {
            c.replacen(
                r#""parquet": "/x"}"#,
                r#""parquet": "/x"}, {"name": "nova.sales.o", "iceberg": "ns.o"}"#,
                1,
            )
        };
        let ok = iceberg_table(&config(
            "127.0.0.1:0",
            &catalog(r#""s3.region": "us-east-1", "s3.path-style-access": "true""#),
        ));
        let c = GatewayConfig::parse(&ok).unwrap();
        assert_eq!(c.iceberg.unwrap().scope, "PRINCIPAL_ROLE:ALL");

        for (bad, says) in [
            (
                iceberg_table(&config(
                    "127.0.0.1:0",
                    &catalog(r#""s3.secret-access-key": "k""#),
                )),
                "not allowed",
            ),
            (
                iceberg_table(&config("127.0.0.1:0", "")),
                "no iceberg catalog",
            ),
            (
                ok.replacen(
                    r#""parquet": "/x"}"#,
                    r#""parquet": "/x", "iceberg": "ns.t"}"#,
                    1,
                ),
                "exactly one",
            ),
            (
                ok.replacen(r#""iceberg": "ns.o""#, r#""iceberg": "o""#, 1),
                "namespace.table",
            ),
            (
                ok.replacen("id:secret", "secret", 1),
                "client_id:client_secret",
            ),
        ] {
            let e = GatewayConfig::parse(&bad).err().unwrap();
            assert!(e.contains(says), "{e}");
            assert!(!e.contains("secret\""), "{e}");
        }
    }
}
