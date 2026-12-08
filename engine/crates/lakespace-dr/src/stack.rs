//! The catalog stack a drill runs against: its env files, its running
//! PostgreSQL container and its catalog.

use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;

use lakespace_iceberg::catalog::RestCatalogConfig;
use tokio::process::Command;

use crate::{Result, fail};

/// The stack's PostgreSQL superuser (compose `POSTGRES_USER`), used only
/// inside the container, where local connections need no password.
pub(crate) const DB_ADMIN: &str = "catalog_admin";
/// The catalog's database (compose `POSTGRES_DB`).
pub(crate) const POLARIS_DB: &str = "polaris";
/// The catalog principal that lists and reads every table.
const READER: &str = "lakespace_planner";
/// Labels of the catalog stack's PostgreSQL container.
const COMPOSE_PROJECT: &str = "nova-engine-catalog";
const COMPOSE_SERVICE: &str = "catalog-db";

/// The stack: settings and credentials from `.env` and `principals.env`,
/// and the PostgreSQL container. Debug shows the container only.
pub struct Stack {
    env: HashMap<String, String>,
    container: String,
}

impl std::fmt::Debug for Stack {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Stack")
            .field("container", &self.container)
            .finish_non_exhaustive()
    }
}

/// Engine settings renamed `NOVA_*` -> `LAKESPACE_*` (rebrand R1).
const RENAMED_PREFIXES: [&str; 4] = [
    "NOVA_ENGINE_",    // rebrand-r1: keep
    "NOVA_GATEWAY_",   // rebrand-r1: keep
    "NOVA_DR_",        // rebrand-r1: keep
    "NOVA_PROXY_E2E_", // rebrand-r1: keep
];
const RENAMED_NAMES: [&str; 3] = [
    "NOVA_CATALOG_NAME",        // rebrand-r1: keep
    "NOVA_CATALOG_POLARIS_URI", // rebrand-r1: keep
    "NOVA_CATALOG_S3_ENDPOINT", // rebrand-r1: keep
];

/// The old engine setting names among `keys`, sorted. There is no fallback
/// to them: a stack or process that still sets one is refused.
pub(crate) fn renamed_keys<'a>(keys: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut old: Vec<String> = keys
        .into_iter()
        .filter(|k| RENAMED_PREFIXES.iter().any(|p| k.starts_with(p)) || RENAMED_NAMES.contains(k))
        .map(str::to_owned)
        .collect();
    old.sort();
    old.dedup();
    old
}

/// `KEY=VALUE` lines; anything else is skipped.
fn parse_env(text: &str) -> impl Iterator<Item = (String, String)> + '_ {
    text.lines()
        .filter(|l| !l.trim_start().starts_with('#'))
        .filter_map(|l| l.split_once('='))
        .map(|(k, v)| (k.trim().to_owned(), v.trim().to_owned()))
}

impl Stack {
    /// Reads the env files in `dir` and finds the running PostgreSQL
    /// container (`container`, or the one labelled as the catalog stack's
    /// `catalog-db`). Never starts one.
    pub async fn load(dir: &Path, container: Option<String>) -> Result<Self> {
        let mut env = HashMap::new();
        for file in [".env", "principals.env"] {
            let text = tokio::fs::read_to_string(dir.join(file))
                .await
                .map_err(|_| fail(format!("{file} is missing in {}", dir.display())))?;
            env.extend(parse_env(&text));
        }
        let process: Vec<String> = std::env::vars_os()
            .filter_map(|(k, _)| k.into_string().ok())
            .collect();
        let old = renamed_keys(env.keys().chain(&process).map(String::as_str));
        if !old.is_empty() {
            return Err(fail(format!(
                "{} renamed to LAKESPACE_*: rename them in the environment or run \
                 scripts/rebrand/r1-engine-contracts.sh --env-file <file> on the stack's env files",
                old.join(", ")
            )));
        }
        if let Ok(db) = std::env::var("LAKESPACE_ENGINE_DB_NAME") {
            env.insert("LAKESPACE_ENGINE_DB_NAME".into(), db);
        }
        let container = match container {
            Some(c) => c,
            None => find_container().await?,
        };
        let stack = Stack { env, container };
        // The container must be running: a quick query proves it.
        stack.psql(POLARIS_DB, "SELECT 1").await?;
        Ok(stack)
    }

    fn get(&self, key: &str) -> Result<&str> {
        self.env
            .get(key)
            .map(String::as_str)
            .ok_or_else(|| fail(format!("{key} is missing from the stack's env files")))
    }

    /// Running PostgreSQL container used by this drill.
    pub fn database_container(&self) -> &str {
        &self.container
    }

    /// The engine database's name.
    pub fn engine_db(&self) -> String {
        self.env
            .get("LAKESPACE_ENGINE_DB_NAME")
            .cloned()
            .unwrap_or_else(|| "lakespace_engine".into())
    }

    /// Databases a restore must never target.
    pub fn live_dbs(&self) -> Vec<String> {
        vec![
            self.engine_db(),
            POLARIS_DB.into(),
            "lakespace_engine".into(),
            // The engine database of a deployment from before rebrand R7b.
            "nova_engine".into(), // rebrand-r7b: keep
            self.env
                .get("LAKESPACE_METADATA_DATABASE")
                .cloned()
                .unwrap_or_else(|| "lakespace_control".into()),
            "postgres".into(),
            "template0".into(),
            "template1".into(),
        ]
    }

    /// The catalog's warehouse (catalog) name.
    pub(crate) fn warehouse(&self) -> Result<String> {
        Ok(self.get("LAKESPACE_CATALOG_NAME")?.to_owned())
    }

    fn settings(&self, db: &str, user: &str, password_key: &str) -> Result<String> {
        Ok(format!(
            "host={} port={} dbname={db} user={user} password={}",
            self.get("LAKESPACE_ENGINE_DB_HOST")?,
            self.get("LAKESPACE_ENGINE_DB_PORT")?,
            self.get(password_key)?
        ))
    }

    /// A read connection to the live engine database as its schema owner.
    pub(crate) async fn engine_owner(&self) -> Result<tokio_postgres::Client> {
        connect(&self.settings(
            &self.engine_db(),
            "lakespace_engine_owner",
            "LAKESPACE_ENGINE_DB_OWNER_PASSWORD",
        )?)
        .await
    }

    /// A read connection to the live catalog database as its owner.
    pub(crate) async fn polaris_owner(&self) -> Result<tokio_postgres::Client> {
        connect(&self.settings(POLARIS_DB, "polaris_owner", "POLARIS_OWNER_PASSWORD")?).await
    }

    /// Credential references used by this checkpoint. The catalog stack
    /// uses vended S3 credentials and has no KMS key versions to record.
    pub(crate) fn key_inventory(&self) -> serde_json::Value {
        let references = [
            "LAKESPACE_ENGINE_DB_OWNER_PASSWORD",
            "POLARIS_OWNER_PASSWORD",
            "LAKESPACE_PLANNER_CLIENT_ID",
            "LAKESPACE_PLANNER_CLIENT_SECRET",
            "POLARIS_TOKEN_KEY",
            "POLARIS_S3_ACCESS_KEY",
            "POLARIS_S3_SECRET_KEY",
        ];
        serde_json::json!({
            "credential_references": references.into_iter()
                .filter(|key| self.env.get(*key).is_some_and(|v| !v.is_empty()))
                .collect::<Vec<_>>(),
            "storage_access": "polaris-vended",
            "kms_key_versions": [],
        })
    }

    /// The catalog as the principal that reads every table.
    pub(crate) fn catalog(&self) -> Result<RestCatalogConfig> {
        let key = READER.to_uppercase();
        Ok(RestCatalogConfig {
            uri: self.get("LAKESPACE_CATALOG_POLARIS_URI")?.to_owned(),
            warehouse: self.warehouse()?,
            credential: format!(
                "{}:{}",
                self.get(&format!("{key}_CLIENT_ID"))?,
                self.get(&format!("{key}_CLIENT_SECRET"))?
            ),
            scope: "PRINCIPAL_ROLE:ALL".into(),
        })
    }

    async fn docker(
        &self,
        args: &[&str],
        stdin: Option<&Path>,
        stdout: Option<&Path>,
    ) -> Result<String> {
        let mut cmd = Command::new("docker");
        cmd.arg("exec");
        if stdin.is_some() {
            cmd.arg("-i");
        }
        cmd.arg(&self.container).args(args);
        let what = args.first().copied().unwrap_or("docker exec");
        match stdin {
            Some(p) => {
                let f =
                    std::fs::File::open(p).map_err(|e| fail(format!("{}: {e}", p.display())))?;
                cmd.stdin(Stdio::from(f));
            }
            None => {
                cmd.stdin(Stdio::null());
            }
        }
        match stdout {
            Some(p) => {
                let f =
                    std::fs::File::create(p).map_err(|e| fail(format!("{}: {e}", p.display())))?;
                cmd.stdout(Stdio::from(f));
            }
            None => {
                cmd.stdout(Stdio::piped());
            }
        }
        cmd.stderr(Stdio::piped());
        // Not `output()`: it would replace a configured stdout with a pipe.
        let out = cmd
            .spawn()
            .map_err(|e| fail(format!("docker exec {what} could not run: {e}")))?
            .wait_with_output()
            .await
            .map_err(|e| fail(format!("docker exec {what} failed: {e}")))?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr);
            let err: String = err.trim().chars().take(400).collect();
            return Err(fail(format!("{what} failed: {err}")));
        }
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    }

    /// `pg_dump -Fc` of `db` as of the exported `snapshot`, into `out`.
    pub(crate) async fn dump(&self, db: &str, snapshot: &str, out: &Path) -> Result<()> {
        let snapshot = format!("--snapshot={snapshot}");
        self.docker(
            &["pg_dump", "-U", DB_ADMIN, "-d", db, "-Fc", &snapshot],
            None,
            Some(out),
        )
        .await
        .map(|_| ())
    }

    /// How many entries the dump `file` lists (`pg_restore -l`): proves it
    /// is a complete, readable archive.
    pub(crate) async fn dump_entries(&self, file: &Path) -> Result<usize> {
        let list = self.docker(&["pg_restore", "-l"], Some(file), None).await?;
        Ok(list
            .lines()
            .filter(|l| !l.is_empty() && !l.starts_with(';'))
            .count())
    }

    /// Creates the scratch database `db`; fails if it exists.
    pub(crate) async fn create_db(&self, db: &str) -> Result<()> {
        self.docker(&["createdb", "-U", DB_ADMIN, db], None, None)
            .await
            .map(|_| ())
    }

    /// Drops the scratch database `db` if it exists.
    pub(crate) async fn drop_db(&self, db: &str) -> Result<()> {
        self.docker(&["dropdb", "-U", DB_ADMIN, "--if-exists", db], None, None)
            .await
            .map(|_| ())
    }

    /// Loads the dump `file` into the scratch database `db`.
    pub(crate) async fn restore(&self, db: &str, file: &Path) -> Result<()> {
        self.docker(
            &["pg_restore", "-U", DB_ADMIN, "-d", db, "--exit-on-error"],
            Some(file),
            None,
        )
        .await
        .map(|_| ())
    }

    /// Runs `sql` in `db` inside the container; returns its rows as
    /// tab-separated fields.
    pub(crate) async fn psql(&self, db: &str, sql: &str) -> Result<Vec<Vec<String>>> {
        let out = self
            .docker(
                &[
                    "psql",
                    "-X",
                    "-v",
                    "ON_ERROR_STOP=1",
                    "-U",
                    DB_ADMIN,
                    "-d",
                    db,
                    "-tA",
                    "-F",
                    "\t",
                    "-c",
                    sql,
                ],
                None,
                None,
            )
            .await?;
        Ok(out
            .lines()
            .filter(|l| !l.is_empty())
            .map(|l| l.split('\t').map(str::to_owned).collect())
            .collect())
    }

    /// Whether database `db` exists.
    pub async fn db_exists(&self, db: &str) -> Result<bool> {
        let rows = self
            .psql(
                "postgres",
                &format!("SELECT 1 FROM pg_database WHERE datname = '{db}'"),
            )
            .await?;
        Ok(!rows.is_empty())
    }
}

async fn find_container() -> Result<String> {
    let out = Command::new("docker")
        .args([
            "ps",
            "-q",
            "--filter",
            &format!("label=com.docker.compose.project={COMPOSE_PROJECT}"),
            "--filter",
            &format!("label=com.docker.compose.service={COMPOSE_SERVICE}"),
        ])
        .output()
        .await
        .map_err(|e| fail(format!("docker ps could not run: {e}")))?;
    let ids: Vec<String> = String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(str::to_owned)
        .filter(|l| !l.is_empty())
        .collect();
    match ids.as_slice() {
        [one] => Ok(one.clone()),
        [] => Err(fail(
            "no running catalog-db container of the catalog stack; this tool never starts one",
        )),
        _ => Err(fail(
            "more than one catalog-db container; name one with --container",
        )),
    }
}

async fn connect(settings: &str) -> Result<tokio_postgres::Client> {
    let (client, connection) = tokio_postgres::connect(settings, tokio_postgres::NoTls)
        .await
        .map_err(|_| fail("the stack's PostgreSQL refused the login"))?;
    tokio::spawn(connection);
    Ok(client)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_files_are_key_value_lines() {
        let got: Vec<_> = parse_env("# c\nA=1\n B = x=y \nnoise\n\n").collect();
        assert_eq!(got, [("A".into(), "1".into()), ("B".into(), "x=y".into())]);
    }

    #[test]
    fn old_engine_settings_are_named_and_never_used() {
        assert_eq!(
            renamed_keys([
                "NOVA_ENGINE_DB_HOST", // rebrand-r1: keep
                "LAKESPACE_ENGINE_DB_HOST",
                "NOVA_CATALOG_NAME",      // rebrand-r1: keep
                "NOVA_CATALOG_CONFLICT",  // rebrand-r1: keep
                "NOVA_DR_CHECKPOINT_DIR", // rebrand-r1: keep
                "LAKESPACE_PLANNER_CLIENT_ID",
                "NOVA_ENGINE_DB_HOST", // rebrand-r1: keep
            ]),
            [
                "NOVA_CATALOG_NAME",      // rebrand-r1: keep
                "NOVA_DR_CHECKPOINT_DIR", // rebrand-r1: keep
                "NOVA_ENGINE_DB_HOST"     // rebrand-r1: keep
            ]
        );
        assert!(renamed_keys(["LAKESPACE_ENGINE_DB_NAME", "POLARIS_TOKEN_KEY"]).is_empty());
    }
}
