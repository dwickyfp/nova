//! The gateway's durable query records in the engine database (migration
//! `0018_gateway_queries.sql`, M6-002).
//!
//! A gateway instance runs under a configured name. [`QueryLog::start`]
//! fences every live instance of that name in one transaction: their open
//! reads become `failed` and their open writes `interrupted`, both with the
//! reason `gateway_restarted`, and they are `fenced`. A write's outcome is
//! decided by its own intent recovery (lakespace-iceberg-write); nothing here
//! replays a statement.
//!
//! Each admitted statement is recorded `running` before it runs
//! ([`QueryLog::begin`]), which succeeds only while the instance is live, so
//! a fenced instance can run nothing more. Its end is recorded once
//! ([`QueryLog::finish`]); a record its instance's successor already closed
//! keeps the successor's outcome.
//!
//! No statement text and no value read is recorded.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use lakespace_sql::error::{ErrorCode, LakeSpaceError, Result};
use lakespace_sql::plan::queries::{QueryRow, Statistics};
use tokio_postgres::{Client, IsolationLevel};
use uuid::Uuid;

/// Whether a statement may change data (its outcome then belongs to its
/// own recovery after a crash) or only reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Read,
    Write,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Read => "read",
            Kind::Write => "write",
        }
    }
}

/// How a statement ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Succeeded,
    /// A write may have committed before its result was observed.
    Interrupted(&'static str),
    /// Failed with this LakeSpace error code.
    Failed(ErrorCode),
    /// Stopped before its rows were read (see [`crate::cancel`]).
    Cancelled(&'static str),
}

/// What a statement is recorded with.
#[derive(Debug, Clone)]
pub struct Begin<'a> {
    pub query_id: Uuid,
    pub session_id: &'a str,
    pub principal: &'a str,
    pub role: &'a str,
    pub pool: &'a str,
    pub kind: Kind,
}

/// A statement another instance left open, closed by a start or a stop.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Closed {
    pub query_id: Uuid,
    pub session_id: String,
    pub principal: String,
    pub role: String,
    pub pool: String,
    pub kind: Kind,
    /// `failed` for a read, `interrupted` for a write.
    pub state: String,
}

/// Whether this instance still holds its name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Liveness {
    Live,
    Fenced,
}

/// The reason recorded on statements a restart closed.
pub const RESTARTED: &str = "gateway_restarted";
/// The reason recorded on statements still open when the gateway stopped.
pub const STOPPED: &str = "gateway_stopped";

async fn connect(settings: &str) -> Result<Client> {
    let (client, connection) = tokio_postgres::connect(settings, tokio_postgres::NoTls)
        .await
        .map_err(|_| unavailable())?;
    tokio::spawn(async move {
        if connection.await.is_err() {
            log::warn!("query records connection closed");
        }
    });
    Ok(client)
}

/// The columns [`record`] reads.
const RECORD: &str = "query_id::text, principal, role, pool, kind, state, error_code, reason,
     (extract(epoch FROM started_at) * 1000)::int8,
     (extract(epoch FROM finished_at) * 1000)::int8,
     rows_scanned, bytes_read, estimated_rows, peak_memory_bytes, function_calls::text,
     cpu_time_ms, rows_produced";

fn record(r: &tokio_postgres::Row) -> Result<QueryRow> {
    let bad = |_| unavailable();
    Ok(QueryRow {
        query_id: r.try_get(0).map_err(bad)?,
        user: r.try_get(1).map_err(bad)?,
        role: r.try_get(2).map_err(bad)?,
        pool: r.try_get(3).map_err(bad)?,
        kind: r.try_get(4).map_err(bad)?,
        state: r.try_get(5).map_err(bad)?,
        error_code: r.try_get(6).map_err(bad)?,
        reason: r.try_get(7).map_err(bad)?,
        started_at_ms: r.try_get(8).map_err(bad)?,
        finished_at_ms: r.try_get(9).map_err(bad)?,
        statistics: {
            let scanned: Option<i64> = r.try_get(10).map_err(bad)?;
            let read: Option<i64> = r.try_get(11).map_err(bad)?;
            let estimated: Option<i64> = r.try_get(12).map_err(bad)?;
            let memory: Option<i64> = r.try_get(13).map_err(bad)?;
            match (scanned, read, memory) {
                (Some(rows_scanned), Some(bytes_read), Some(peak_memory_bytes)) => {
                    Some(Statistics {
                        rows_scanned,
                        bytes_read,
                        estimated_rows: estimated,
                        peak_memory_bytes,
                        cpu_time_ms: r.try_get(15).map_err(bad)?,
                        rows_produced: r.try_get(16).map_err(bad)?,
                    })
                }
                _ => None,
            }
        },
        function_calls: {
            let calls: Option<String> = r.try_get(14).map_err(bad)?;
            calls
                .map(|c| serde_json::from_str::<BTreeMap<String, u64>>(&c))
                .transpose()
                .map_err(|_| unavailable())?
        },
    })
}

fn unavailable() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::StorageUnavailable,
        "the query records cannot be reached",
    )
}

fn fenced() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::ResourceExhausted,
        "this gateway is stopping and takes no new statement",
    )
    .with_hint("try again; another gateway instance serves new statements")
}

/// One instance's query records.
pub struct QueryLog {
    /// Replaced when the connection drops (the database restarted): the
    /// instance lives in its rows, not in the connection.
    client: std::sync::RwLock<Arc<Client>>,
    reconnecting: tokio::sync::Mutex<()>,
    /// libpq settings with the password: never printed.
    settings: String,
    schema: String,
    instance: Uuid,
    name: String,
    epoch: i64,
}

impl std::fmt::Debug for QueryLog {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("QueryLog")
            .field("name", &self.name)
            .field("epoch", &self.epoch)
            .finish_non_exhaustive()
    }
}

/// Whether `name` is a valid instance name: lowercase letters, digits, `_`
/// and `-`, at most 64, starting with a letter or digit.
pub fn valid_name(name: &str) -> bool {
    let mut chars = name.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_lowercase() || c.is_ascii_digit())
        && name.len() <= 64
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

fn plain_identifier(schema: &str) -> bool {
    !schema.is_empty()
        && schema
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
}

fn closed(row: &tokio_postgres::Row) -> Result<Closed> {
    let get = |i: usize| -> Result<String> { row.try_get(i).map_err(|_| unavailable()) };
    let kind = match get(5)?.as_str() {
        "read" => Kind::Read,
        _ => Kind::Write,
    };
    Ok(Closed {
        query_id: get(0)?.parse().map_err(|_| unavailable())?,
        session_id: get(1)?,
        principal: get(2)?,
        role: get(3)?,
        pool: get(4)?,
        kind,
        state: get(6)?,
    })
}

impl QueryLog {
    /// Connects to the engine database (libpq `key=value` settings) as the
    /// application login, in schema `schema` (`lakespace_engine`; another in
    /// tests), fences every live instance named `name` and closes what
    /// they left open, and registers this instance under the next epoch.
    pub async fn start(settings: &str, schema: &str, name: &str) -> Result<(Self, Vec<Closed>)> {
        if !plain_identifier(schema) || !valid_name(name) {
            return Err(LakeSpaceError::new(
                ErrorCode::Internal,
                "the query records schema or instance name is not plain",
            ));
        }
        let mut client = connect(settings).await?;
        let instance = Uuid::now_v7();
        let (instances, queries) = (
            format!("{schema}.gateway_instances"),
            format!("{schema}.gateway_queries"),
        );
        let tx = client
            .build_transaction()
            .isolation_level(IsolationLevel::ReadCommitted)
            .start()
            .await
            .map_err(|_| unavailable())?;
        // Starts of one name take turns; each fences what came before it.
        tx.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended('lakespace-gateway-instance:' || $1, 0))",
            &[&name],
        )
        .await
        .map_err(|_| unavailable())?;
        // Locking the live rows first: a statement being recorded under one
        // of them (FOR SHARE in `begin`) is either committed before this
        // closes the open records, or sees the instance fenced.
        tx.execute(
            &format!(
                "SELECT 1 FROM {instances} WHERE name = $1 AND state IN ('running', 'draining')
                 FOR UPDATE"
            ),
            &[&name],
        )
        .await
        .map_err(|_| unavailable())?;
        let rows = tx
            .query(
                &format!(
                    "UPDATE {queries} q
                     SET state = CASE q.kind WHEN 'read' THEN 'failed' ELSE 'interrupted' END,
                         reason = $2, finished_at = now()
                     FROM {instances} i
                     WHERE q.instance_id = i.instance_id AND q.finished_at IS NULL
                       AND i.name = $1 AND i.state IN ('running', 'draining')
                     RETURNING q.query_id::text, q.session_id, q.principal, q.role, q.pool,
                               q.kind, q.state"
                ),
                &[&name, &RESTARTED],
            )
            .await
            .map_err(|_| unavailable())?;
        let recovered = rows.iter().map(closed).collect::<Result<Vec<_>>>()?;
        tx.execute(
            &format!(
                "UPDATE {instances} SET state = 'fenced', stopped_at = now()
                 WHERE name = $1 AND state IN ('running', 'draining')"
            ),
            &[&name],
        )
        .await
        .map_err(|_| unavailable())?;
        let row = tx
            .query_one(
                &format!(
                    "INSERT INTO {instances} (instance_id, name, epoch, state)
                     SELECT $1::text::uuid, $2, COALESCE(MAX(epoch), 0) + 1, 'running'
                     FROM {instances} WHERE name = $2
                     RETURNING epoch"
                ),
                &[&instance.to_string(), &name],
            )
            .await
            .map_err(|_| unavailable())?;
        let epoch: i64 = row.try_get(0).map_err(|_| unavailable())?;
        tx.commit().await.map_err(|_| unavailable())?;
        Ok((
            QueryLog {
                client: std::sync::RwLock::new(Arc::new(client)),
                reconnecting: tokio::sync::Mutex::new(()),
                settings: settings.to_owned(),
                schema: schema.to_owned(),
                instance,
                name: name.to_owned(),
                epoch,
            },
            recovered,
        ))
    }

    /// This instance's epoch: greater than every earlier one of its name.
    pub fn epoch(&self) -> i64 {
        self.epoch
    }

    /// This instance's ID.
    pub fn instance(&self) -> Uuid {
        self.instance
    }

    /// The connection, made again if it dropped.
    async fn client(&self) -> Result<Arc<Client>> {
        let current = || {
            self.client
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
        };
        let c = current();
        if !c.is_closed() {
            return Ok(c);
        }
        let _one = self.reconnecting.lock().await;
        let c = current();
        if !c.is_closed() {
            return Ok(c);
        }
        let fresh = Arc::new(connect(&self.settings).await?);
        *self.client.write().unwrap_or_else(|e| e.into_inner()) = fresh.clone();
        Ok(fresh)
    }

    fn instances(&self) -> String {
        format!("{}.gateway_instances", self.schema)
    }

    fn queries(&self) -> String {
        format!("{}.gateway_queries", self.schema)
    }

    /// Records a statement as running before it runs. Refused once this
    /// instance is draining, stopped or fenced.
    pub async fn begin(&self, b: &Begin<'_>) -> Result<()> {
        let n = self
            .client()
            .await?
            .execute(
                &format!(
                    "INSERT INTO {} (query_id, instance_id, session_id, principal, role, pool,
                                     kind, state)
                     SELECT $1::text::uuid, i.instance_id, $3, $4, $5, $6, $7, 'running'
                     FROM {} i WHERE i.instance_id = $2::text::uuid AND i.state = 'running'
                     FOR SHARE",
                    self.queries(),
                    self.instances()
                ),
                &[
                    &b.query_id.to_string(),
                    &self.instance.to_string(),
                    &b.session_id,
                    &b.principal,
                    &b.role,
                    &b.pool,
                    &b.kind.as_str(),
                ],
            )
            .await
            .map_err(|_| unavailable())?;
        if n == 1 { Ok(()) } else { Err(fenced()) }
    }

    /// Records how a statement ended, once; a record already closed (by
    /// this instance, or by a successor that fenced it) is left as it is.
    pub async fn finish(&self, query_id: Uuid, outcome: Outcome) -> Result<()> {
        self.finish_with_snapshots(query_id, outcome, Default::default(), None, None)
            .await
    }

    pub(crate) async fn finish_with_snapshots(
        &self,
        query_id: Uuid,
        outcome: Outcome,
        receipts: crate::query_history::Receipts,
        statistics: Option<Statistics>,
        function_calls: Option<BTreeMap<String, u64>>,
    ) -> Result<()> {
        let calls = function_calls
            .map(|c| serde_json::to_string(&c))
            .transpose()
            .map_err(|_| unavailable())?;
        let pins = if outcome == Outcome::Succeeded {
            serde_json::to_string(&receipts).map_err(|_| unavailable())?
        } else {
            "{}".to_owned()
        };
        let (state, code, reason) = match outcome {
            Outcome::Succeeded => ("succeeded", None, None),
            Outcome::Interrupted(reason) => (
                "interrupted",
                Some(ErrorCode::CommitOutcomeUnknown.as_str()),
                Some(reason),
            ),
            Outcome::Failed(code) => ("failed", Some(code.as_str()), None),
            Outcome::Cancelled(reason) => ("cancelled", None, Some(reason)),
        };
        self.client()
            .await?
            .execute(
                &format!(
                    "UPDATE {} SET state = $2, error_code = $3, reason = $4, finished_at = now(), snapshots = $5::text::jsonb,
                         rows_scanned = $6, bytes_read = $7, estimated_rows = $8, peak_memory_bytes = $9,
                         function_calls = $10::text::jsonb, cpu_time_ms = $11,
                         rows_produced = $12
                     WHERE query_id = $1::text::uuid AND finished_at IS NULL",
                    self.queries()
                ),
                &[
                    &query_id.to_string(),
                    &state,
                    &code,
                    &reason,
                    &pins,
                    &statistics.map(|s| s.rows_scanned),
                    &statistics.map(|s| s.bytes_read),
                    &statistics.and_then(|s| s.estimated_rows),
                    &statistics.map(|s| s.peak_memory_bytes),
                    &calls,
                    &statistics.and_then(|s| s.cpu_time_ms),
                    &statistics.and_then(|s| s.rows_produced),
                ],
            )
            .await
            .map_err(|_| unavailable())?;
        Ok(())
    }

    pub(crate) async fn lineage(
        &self,
        key: &crate::lineage::Endpoint,
        visible: &[&crate::lineage::Endpoint],
    ) -> Result<Vec<crate::lineage::Edge>> {
        let rows = self.client().await?.query(&format!(
            "WITH anchor AS (SELECT $1::text::jsonb AS key), candidates AS (
                SELECT src AS node,true AS upstream,l.statement_kind,l.committed_at,l.query_id
                FROM {schema}.query_write_lineage l,anchor,jsonb_array_elements(l.sources) src
                WHERE l.target_id=(anchor.key->>'object_id')::uuid
                UNION ALL
                SELECT jsonb_build_object('kind',CASE WHEN l.statement_kind='copy_into_stage' THEN 'stage' ELSE 'engine' END,'object_id',l.target_id),false,l.statement_kind,l.committed_at,l.query_id
                FROM {schema}.query_write_lineage l,anchor WHERE l.sources @> jsonb_build_array(anchor.key)
            ), latest AS (
                SELECT DISTINCT ON (node,upstream) * FROM candidates,anchor
                WHERE node<>anchor.key AND $2::text::jsonb @> jsonb_build_array(node)
                ORDER BY node,upstream,committed_at DESC,query_id DESC
            ) SELECT node::text,upstream,statement_kind,
                to_char(committed_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')
                ,approval.engine_id::text FROM latest
                LEFT JOIN {schema}.external_lineage_approvals approval
                  ON node->>'kind'='external_iceberg' AND approval.catalog_identity=node->>'catalog'
                  AND approval.iceberg_uuid=(node->>'table_uuid')::uuid
                ORDER BY committed_at DESC, node LIMIT 200",
            schema=self.schema
        ), &[&serde_json::json!(key).to_string(), &serde_json::json!(visible).to_string()])
        .await.map_err(|_| unavailable())?;
        rows.into_iter()
            .map(|r| {
                let raw: &str = r.try_get(0).map_err(|_| unavailable())?;
                Ok((
                    serde_json::from_str(raw).map_err(|_| unavailable())?,
                    r.try_get(1).map_err(|_| unavailable())?,
                    r.try_get(2).map_err(|_| unavailable())?,
                    r.try_get(3).map_err(|_| unavailable())?,
                    r.try_get(4).map_err(|_| unavailable())?,
                ))
            })
            .collect()
    }

    pub(crate) async fn bind_lineage(
        &self,
        id: Uuid,
        target: &str,
        kind: &str,
        sources: &std::collections::BTreeSet<crate::lineage::Endpoint>,
    ) -> Result<()> {
        let value = serde_json::json!({"target_id":target,"statement_kind":kind,"sources":sources});
        let n = self
            .client()
            .await?
            .execute(
                &format!(
                    "UPDATE {} SET lineage=$3::text::jsonb WHERE query_id=$1::text::uuid
             AND instance_id=$2::text::uuid AND state='running'
             AND (lineage IS NULL OR lineage->>'target_id'=$4)",
                    self.queries()
                ),
                &[
                    &id.to_string(),
                    &self.instance.to_string(),
                    &value.to_string(),
                    &target,
                ],
            )
            .await
            .map_err(|_| unavailable())?;
        if n == 1 { Ok(()) } else { Err(fenced()) }
    }

    pub(crate) async fn snapshot(
        &self,
        id: Uuid,
        table_uuid: &str,
        user: Option<&str>,
    ) -> Result<crate::query_history::Snapshot> {
        let row = self.client().await?.query_opt(
            &format!("SELECT (snapshots -> $2::text)::text FROM {} WHERE query_id = $1::text::uuid AND state = 'succeeded' AND ($3::text IS NULL OR principal = $3)", self.queries()),
            &[&id.to_string(), &table_uuid, &user],
        ).await.map_err(|_| unavailable())?.ok_or_else(crate::query_history::not_found)?;
        let pin: Option<String> = row.try_get(0).map_err(|_| unavailable())?;
        match pin.as_deref() {
            None => Err(LakeSpaceError::new(
                ErrorCode::SnapshotExpired,
                "the query has no recorded snapshot for this table",
            )),
            Some("null") => Err(LakeSpaceError::new(
                ErrorCode::AmbiguousName,
                "the query read multiple snapshots of this table",
            )),
            Some(json) => serde_json::from_str(json).map_err(|_| unavailable()),
        }
    }

    /// Only an admitted query on this still-live instance may acquire an intent.
    pub(crate) async fn record_merge(
        &self,
        id: Uuid,
        catalog: &str,
        table: &str,
        txn: &str,
    ) -> Result<()> {
        let sources = serde_json::to_string(&crate::query_history::pinned_sources()?)
            .map_err(|_| unavailable())?;
        let sql =
            format!(
            "INSERT INTO {schema}.merge_query_receipts (query_id, catalog_name, table_uuid, txn_id, source_snapshots)
             SELECT q.query_id, $3, $4::text::uuid, $5::text::uuid, $6::text::jsonb
             FROM {queries} q JOIN {instances} i USING (instance_id)
             WHERE q.query_id = $1::text::uuid AND i.instance_id = $2::text::uuid
               AND q.state = 'running' AND i.state IN ('running', 'draining')
             FOR SHARE OF q, i",
            schema = self.schema, queries = self.queries(), instances = self.instances(),
        );
        let n = self
            .client()
            .await?
            .execute(
                &sql,
                &[
                    &id.to_string(),
                    &self.instance.to_string(),
                    &catalog,
                    &table,
                    &txn,
                    &sources,
                ],
            )
            .await
            .map_err(|_| unavailable())?;
        if n == 1 { Ok(()) } else { Err(fenced()) }
    }

    pub(crate) async fn resolve_merge(
        &self,
        mut row: QueryRow,
        tables: &dyn lakespace_sql::plan::dml::TableWrite,
    ) -> Result<QueryRow> {
        use lakespace_sql::plan::dml::MergeOutcome;
        // Serialize observers across gateway instances through cleanup and publication.
        let mut client = connect(&self.settings).await?;
        let tx = client.transaction().await.map_err(|_| unavailable())?;
        let sql =
            format!(
            "SELECT r.catalog_name, r.table_uuid::text, r.txn_id::text, r.source_snapshots::text,
                    q.state, q.reason, q.error_code
             FROM {}.merge_query_receipts r JOIN {} q USING (query_id)
             WHERE r.query_id = $1::text::uuid FOR UPDATE OF q", self.schema, self.queries()
        );
        let Some(receipt) = tx
            .query_opt(&sql, &[&row.query_id])
            .await
            .map_err(|_| unavailable())?
        else {
            return Ok(row);
        };
        row.state = receipt.try_get(4).map_err(|_| unavailable())?;
        row.reason = receipt.try_get(5).map_err(|_| unavailable())?;
        row.error_code = receipt.try_get(6).map_err(|_| unavailable())?;
        if row.state != "interrupted" {
            return Ok(row);
        }
        let catalog: String = receipt.try_get(0).map_err(|_| unavailable())?;
        let table: String = receipt.try_get(1).map_err(|_| unavailable())?;
        let txn: String = receipt.try_get(2).map_err(|_| unavailable())?;
        use lakespace_sql::plan::dml::VerifiedWrite;
        let (proof, committed, aborted) = match tables.observed_write(&catalog, &table, &txn).await
        {
            Ok(Some(VerifiedWrite::Append(proof))) => {
                (proof, "append_commit_verified", "append_abort_verified")
            }
            Ok(Some(VerifiedWrite::Merge(proof))) => {
                (proof, "merge_commit_verified", "merge_abort_verified")
            }
            Ok(Some(VerifiedWrite::RowChange(proof))) => (
                proof,
                "row_change_commit_verified",
                "row_change_abort_verified",
            ),
            _ => {
                row.error_code = Some(ErrorCode::CommitOutcomeUnknown.as_str().into());
                return Ok(row);
            }
        };
        let (state, reason, pins) = match proof {
            MergeOutcome::Committed {
                table_uuid,
                snapshot_id,
                txn_id,
            } if table_uuid == table && txn_id == txn => {
                let sources: &str = receipt.try_get(3).map_err(|_| unavailable())?;
                let mut pins: crate::query_history::Receipts =
                    serde_json::from_str(sources).map_err(|_| unavailable())?;
                pins.insert(
                    table_uuid,
                    Some(crate::query_history::Snapshot {
                        id: snapshot_id,
                        transaction: Some(txn_id),
                    }),
                );
                (
                    "succeeded",
                    committed,
                    serde_json::to_string(&pins).map_err(|_| unavailable())?,
                )
            }
            MergeOutcome::Aborted => ("failed", aborted, "{}".into()),
            _ => {
                row.error_code = Some(ErrorCode::CommitOutcomeUnknown.as_str().into());
                return Ok(row);
            }
        };
        let sql = format!(
            "UPDATE {} SET state = $2, reason = $3, error_code = NULL, snapshots = $4::text::jsonb
             WHERE query_id = $1::text::uuid AND state = 'interrupted'",
            self.queries()
        );
        tx.execute(&sql, &[&row.query_id, &state, &reason, &pins])
            .await
            .map_err(|_| unavailable())?;
        tx.commit().await.map_err(|_| unavailable())?;
        row.state = state.into();
        row.reason = Some(reason.into());
        row.error_code = None;
        Ok(row)
    }

    /// Renews this instance's heartbeat; [`Liveness::Fenced`] once a
    /// successor took its name.
    pub async fn heartbeat(&self) -> Result<Liveness> {
        let n = self
            .client()
            .await?
            .execute(
                &format!(
                    "UPDATE {} SET heartbeat_at = now()
                     WHERE instance_id = $1::text::uuid AND state IN ('running', 'draining')",
                    self.instances()
                ),
                &[&self.instance.to_string()],
            )
            .await
            .map_err(|_| unavailable())?;
        Ok(if n == 1 {
            Liveness::Live
        } else {
            Liveness::Fenced
        })
    }

    /// Marks this instance draining: it records no new statement.
    pub async fn drain(&self) -> Result<()> {
        self.client()
            .await?
            .execute(
                &format!(
                    "UPDATE {} SET state = 'draining'
                     WHERE instance_id = $1::text::uuid AND state = 'running'",
                    self.instances()
                ),
                &[&self.instance.to_string()],
            )
            .await
            .map_err(|_| unavailable())?;
        Ok(())
    }

    /// Stops this instance: what it left open is closed (`failed` reads,
    /// `interrupted` writes, reason `gateway_stopped`) and it is `stopped`.
    pub async fn stop(&self) -> Result<Vec<Closed>> {
        let rows = self
            .client()
            .await?
            .query(
                &format!(
                    "WITH me AS (
                       UPDATE {i} SET state = 'stopped', stopped_at = now()
                       WHERE instance_id = $1::text::uuid AND state IN ('running', 'draining')
                       RETURNING instance_id)
                     UPDATE {q} q
                     SET state = CASE q.kind WHEN 'read' THEN 'failed' ELSE 'interrupted' END,
                         reason = $2, finished_at = now()
                     WHERE q.instance_id = $1::text::uuid AND q.finished_at IS NULL
                       AND EXISTS (SELECT 1 FROM me)
                     RETURNING q.query_id::text, q.session_id, q.principal, q.role, q.pool,
                               q.kind, q.state",
                    i = self.instances(),
                    q = self.queries()
                ),
                &[&self.instance.to_string(), &STOPPED],
            )
            .await
            .map_err(|_| unavailable())?;
        rows.iter().map(closed).collect()
    }

    /// The newest `limit` records, of `user` only when given, newest first.
    pub async fn list(&self, user: Option<&str>, limit: usize) -> Result<Vec<QueryRow>> {
        let limit = i64::try_from(limit).unwrap_or(i64::MAX);
        let rows = self
            .client()
            .await?
            .query(
                &format!(
                    "SELECT {RECORD} FROM {} WHERE ($1::text IS NULL OR principal = $1)
                     ORDER BY started_at DESC, query_id DESC LIMIT $2",
                    self.queries()
                ),
                &[&user, &limit],
            )
            .await
            .map_err(|_| unavailable())?;
        rows.iter().map(record).collect()
    }

    /// The record of `query_id` (a UUID), if there is one.
    pub async fn get(&self, query_id: Uuid) -> Result<Option<QueryRow>> {
        let row = self
            .client()
            .await?
            .query_opt(
                &format!(
                    "SELECT {RECORD} FROM {} WHERE query_id = $1::text::uuid",
                    self.queries()
                ),
                &[&query_id.to_string()],
            )
            .await
            .map_err(|_| unavailable())?;
        row.as_ref().map(record).transpose()
    }

    /// Removes records finished more than `age` ago, and stopped or fenced
    /// instances with no record left; returns how many records went.
    pub async fn purge(&self, age: Duration) -> Result<u64> {
        let seconds = age.as_secs_f64();
        let n = self
            .client()
            .await?
            .execute(
                &format!(
                    "DELETE FROM {} q WHERE finished_at < now() - make_interval(secs => $1)
                     AND (state <> 'interrupted' OR NOT EXISTS
                       (SELECT 1 FROM {}.merge_query_receipts r WHERE r.query_id=q.query_id))",
                    self.queries(),
                    self.schema
                ),
                &[&seconds],
            )
            .await
            .map_err(|_| unavailable())?;
        self.client()
            .await?
            .execute(
                &format!(
                    "DELETE FROM {i} i
                     WHERE i.state IN ('stopped', 'fenced')
                       AND i.stopped_at < now() - make_interval(secs => $1)
                       AND NOT EXISTS (SELECT 1 FROM {q} q WHERE q.instance_id = i.instance_id)",
                    i = self.instances(),
                    q = self.queries()
                ),
                &[&seconds],
            )
            .await
            .map_err(|_| unavailable())?;
        Ok(n)
    }
}

#[cfg(test)]
mod tests {
    use super::valid_name;

    #[test]
    fn instance_names_are_plain() {
        for ok in ["gateway", "gw-1", "a", "host_2-b", &"x".repeat(64)] {
            assert!(valid_name(ok), "{ok}");
        }
        for bad in [
            "",
            "-gw",
            "_gw",
            "GW",
            "gw 1",
            "gw;1",
            "gw.1",
            &"x".repeat(65),
        ] {
            assert!(!valid_name(bad), "{bad}");
        }
    }
}
