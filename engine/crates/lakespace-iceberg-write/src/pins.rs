//! Reader snapshot pins (Storage Safety spec, "Reader acquisition"; SAFE-001).
//!
//! A query pins every snapshot it reads before it exposes scan tasks, renews
//! the pin while it runs and releases it when the query is terminal. Snapshot
//! expiry takes its protected set from the active pins. Both admissions
//! serialize on the table's row in `snapshot_pin_gates`, one short statement
//! each, so a reader that resolves a snapshot just before expiry either holds
//! a protecting pin or is refused with [`SNAPSHOT_EXPIRED`]; there is no gap.
//!
//! Expiry is two steps around its catalog commit: [`SnapshotPins::begin_expiry`]
//! blocks new pins on the candidates and returns which of them no active pin
//! protects; [`SnapshotPins::finish_expiry`] makes the removal permanent for
//! new pins and lets pins on the protected candidates resume.
//!
//! A pin whose heartbeat lapsed still protects its snapshot: the owner is
//! suspect, not gone. Only [`SnapshotPins::reclaim`], after the owner was
//! fenced, ends such a pin; the owner's next renewal then fails with
//! [`PIN_FENCED`] and it must stop reading.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use iceberg::{Catalog, Error, ErrorKind, Result, TableIdent};
use lakespace_iceberg::descriptor::TableBinding;
use tokio::task::JoinHandle;

/// Marker: the snapshot is expired or being expired; it cannot be pinned.
pub const SNAPSHOT_EXPIRED: &str = "LAKESPACE_SNAPSHOT_EXPIRED";
/// Marker: the pin was released or reclaimed; its owner must stop reading.
pub const PIN_FENCED: &str = "snapshot pin fenced";
/// Marker: another expiry superseded this one.
pub const EXPIRY_SUPERSEDED: &str = "snapshot expiry superseded";
/// Default time a pin stays fresh without a renewal.
pub const DEFAULT_PIN_TTL: Duration = Duration::from_secs(60);

fn pg(e: tokio_postgres::Error) -> Error {
    Error::new(ErrorKind::Unexpected, format!("snapshot pins: {e}"))
}

fn unavailable(e: crate::pg_connection::Unavailable) -> Error {
    Error::new(ErrorKind::Unexpected, format!("snapshot pins: {e}"))
}

fn fenced(pin: &Pin, state: &str) -> Error {
    Error::new(
        ErrorKind::DataInvalid,
        format!(
            "{PIN_FENCED}: pin {} on snapshot {} of {} is {state}",
            pin.pin_id, pin.snapshot_id, pin.table
        ),
    )
}

/// One reader's protection of one snapshot.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pin {
    pub pin_id: String,
    pub table: String,
    pub snapshot_id: i64,
    /// The table's pin generation when the pin was admitted.
    pub generation: i64,
}

/// What an expiry may remove, decided under the table's pin gate.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExpiryPlan {
    pub table: String,
    pub generation: i64,
    /// Candidates no active pin protects; new pins on them are refused.
    pub expirable: Vec<i64>,
    /// Candidates an active pin protects; they must be kept.
    pub protected: Vec<i64>,
    /// Active pins on candidates whose heartbeat lapsed (still protective).
    pub suspect_pins: Vec<String>,
}

/// Pin admission and expiry admission in the engine database.
#[derive(Clone)]
pub struct SnapshotPins {
    client: crate::pg_connection::PgConnection,
    schema: String,
    ttl: Duration,
}

impl std::fmt::Debug for SnapshotPins {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SnapshotPins")
            .field("schema", &self.schema)
            .field("ttl", &self.ttl)
            .finish()
    }
}

impl SnapshotPins {
    pub(crate) fn new(client: crate::pg_connection::PgConnection, schema: String) -> Self {
        Self {
            client,
            schema,
            ttl: DEFAULT_PIN_TTL,
        }
    }

    pub fn with_ttl(mut self, ttl: Duration) -> Self {
        self.ttl = ttl;
        self
    }

    pub fn ttl(&self) -> Duration {
        self.ttl
    }

    /// Pins `snapshot_id` of `table` for `owner` (a query id). Fails with
    /// [`SNAPSHOT_EXPIRED`] while the snapshot is expiring or expired.
    pub async fn pin(
        &self,
        table: &str,
        table_uuid: &str,
        snapshot_id: i64,
        metadata_location: &str,
        owner: &str,
    ) -> Result<Pin> {
        let s = &self.schema;
        let pin_id = uuid::Uuid::now_v7().to_string();
        // The upsert takes the gate row's lock (waiting for a concurrent
        // expiry admission) and returns its latest state; the pin is inserted
        // in the same statement only if that state admits the snapshot.
        let row = self
            .client
            .get()
            .await
            .map_err(unavailable)?
            .query_opt(
                &format!(
                    "WITH g AS ( \
                       INSERT INTO {s}.snapshot_pin_gates AS g (table_name) VALUES ($1) \
                       ON CONFLICT (table_name) DO UPDATE SET updated_at = now() \
                       RETURNING g.generation, g.expiring_snapshots, g.expired_snapshots) \
                     INSERT INTO {s}.snapshot_pins (pin_id, table_name, table_uuid, snapshot_id, \
                       metadata_location, owner_id, generation, state, expires_at) \
                     SELECT $2, $1, $3, $4, $5, $6, g.generation, 'ACTIVE', \
                       now() + make_interval(secs => $7) \
                     FROM g WHERE NOT ($4 = ANY(g.expiring_snapshots || g.expired_snapshots)) \
                     RETURNING generation"
                ),
                &[
                    &table,
                    &pin_id,
                    &table_uuid,
                    &snapshot_id,
                    &metadata_location,
                    &owner,
                    &self.ttl.as_secs_f64(),
                ],
            )
            .await
            .map_err(pg)?;
        match row {
            Some(r) => Ok(Pin {
                pin_id,
                table: table.to_string(),
                snapshot_id,
                generation: r.get(0),
            }),
            None => Err(Error::new(
                ErrorKind::DataInvalid,
                format!(
                    "{SNAPSHOT_EXPIRED}: snapshot {snapshot_id} of {table} is expired or expiring"
                ),
            )),
        }
    }

    /// Pins a binding's snapshot, then checks with the catalog that the table
    /// is the same table and still has the snapshot. A snapshot that expired
    /// between binding and pinning is released and refused.
    pub async fn pin_binding(
        &self,
        catalog: &dyn Catalog,
        binding: &TableBinding,
        owner: &str,
    ) -> Result<Pin> {
        let pin = self
            .pin(
                &binding.table_ident,
                &binding.table_uuid,
                binding.snapshot_id,
                &binding.metadata_location,
                owner,
            )
            .await?;
        let ident = TableIdent::from_strs(binding.table_ident.split('.'))?;
        let check = async {
            let table = catalog.load_table(&ident).await?;
            let meta = table.metadata();
            if meta.uuid().to_string() != binding.table_uuid {
                return Err(Error::new(
                    ErrorKind::DataInvalid,
                    format!(
                        "table {} was replaced since it was bound",
                        binding.table_ident
                    ),
                ));
            }
            // A current read of a table without a snapshot (ID 0) reads no
            // files, so there is nothing to keep.
            let empty = binding.current && binding.snapshot_id == 0;
            if !empty && meta.snapshot_by_id(binding.snapshot_id).is_none() {
                return Err(Error::new(
                    ErrorKind::DataInvalid,
                    format!(
                        "{SNAPSHOT_EXPIRED}: snapshot {} of {} was expired",
                        binding.snapshot_id, binding.table_ident
                    ),
                ));
            }
            Ok(())
        };
        if let Err(e) = check.await {
            if let Err(r) = self.release(&pin).await {
                log::warn!("pin {} not released after a failed check: {r}", pin.pin_id);
            }
            return Err(e);
        }
        Ok(pin)
    }

    /// Extends an active pin. Fails with [`PIN_FENCED`] once it was released
    /// or reclaimed.
    pub async fn renew(&self, pin: &Pin) -> Result<()> {
        let n = self
            .client
            .get()
            .await
            .map_err(unavailable)?
            .execute(
                &format!(
                    "UPDATE {}.snapshot_pins SET expires_at = now() + make_interval(secs => $2), \
                       updated_at = now() WHERE pin_id = $1 AND state = 'ACTIVE'",
                    self.schema
                ),
                &[&pin.pin_id, &self.ttl.as_secs_f64()],
            )
            .await
            .map_err(pg)?;
        if n == 1 {
            Ok(())
        } else {
            Err(fenced(pin, "no longer active"))
        }
    }

    /// Ends a pin when its query is terminal. Idempotent.
    pub async fn release(&self, pin: &Pin) -> Result<()> {
        self.client
            .get()
            .await
            .map_err(unavailable)?
            .execute(
                &format!(
                    "UPDATE {}.snapshot_pins SET state = 'RELEASED', updated_at = now() \
                     WHERE pin_id = $1 AND state = 'ACTIVE'",
                    self.schema
                ),
                &[&pin.pin_id],
            )
            .await
            .map_err(pg)?;
        Ok(())
    }

    /// Ends a suspect pin. Call only once its owner is fenced: its query
    /// cancelled, its executors' task admission and credentials revoked and
    /// its outstanding reads drained. Returns whether the pin was active.
    pub async fn reclaim(&self, pin_id: &str) -> Result<bool> {
        let n = self
            .client
            .get()
            .await
            .map_err(unavailable)?
            .execute(
                &format!(
                    "UPDATE {}.snapshot_pins SET state = 'RECLAIMED', updated_at = now() \
                     WHERE pin_id = $1 AND state = 'ACTIVE'",
                    self.schema
                ),
                &[&pin_id],
            )
            .await
            .map_err(pg)?;
        Ok(n == 1)
    }

    /// Metadata files that active pins on `table` read (kept by the orphan
    /// sweep even when the table's metadata log no longer lists them).
    pub async fn active_metadata_locations(&self, table: &str) -> Result<Vec<String>> {
        let rows = self
            .client
            .get()
            .await
            .map_err(unavailable)?
            .query(
                &format!(
                    "SELECT DISTINCT metadata_location FROM {}.snapshot_pins \
                     WHERE table_name = $1 AND state = 'ACTIVE'",
                    self.schema
                ),
                &[&table],
            )
            .await
            .map_err(pg)?;
        Ok(rows.iter().map(|r| r.get(0)).collect())
    }

    /// Which of `candidates` an active pin holds now (read-only; for a dry
    /// run, so it blocks nothing and may be stale by the time it returns).
    pub async fn protected(&self, table: &str, candidates: &[i64]) -> Result<Vec<i64>> {
        let rows = self
            .client
            .get()
            .await
            .map_err(unavailable)?
            .query(
                &format!(
                    "SELECT DISTINCT snapshot_id FROM {}.snapshot_pins \
                     WHERE table_name = $1 AND state = 'ACTIVE' AND snapshot_id = ANY($2) \
                     ORDER BY snapshot_id",
                    self.schema
                ),
                &[&table, &candidates],
            )
            .await
            .map_err(pg)?;
        Ok(rows.iter().map(|r| r.get(0)).collect())
    }

    /// Starts an expiry of `candidates`: blocks new pins on them, then reads
    /// the active pins. Pins admitted before the block are visible to the
    /// read, so every candidate is either protected or no reader holds it.
    pub async fn begin_expiry(&self, table: &str, candidates: &[i64]) -> Result<ExpiryPlan> {
        let s = &self.schema;
        let generation: i64 = self
            .client.get().await.map_err(unavailable)?
            .query_one(
                &format!(
                    "INSERT INTO {s}.snapshot_pin_gates AS g (table_name, generation, expiring_snapshots) \
                     VALUES ($1, 1, $2) \
                     ON CONFLICT (table_name) DO UPDATE SET generation = g.generation + 1, \
                       expiring_snapshots = EXCLUDED.expiring_snapshots, updated_at = now() \
                     RETURNING generation"
                ),
                &[&table, &candidates],
            )
            .await
            .map_err(pg)?
            .get(0);
        let rows = self
            .client
            .get()
            .await
            .map_err(unavailable)?
            .query(
                &format!(
                    "SELECT pin_id, snapshot_id, expires_at < now() FROM {s}.snapshot_pins \
                     WHERE table_name = $1 AND state = 'ACTIVE' AND snapshot_id = ANY($2)"
                ),
                &[&table, &candidates],
            )
            .await
            .map_err(pg)?;
        let mut protected: Vec<i64> = rows.iter().map(|r| r.get(1)).collect();
        protected.sort_unstable();
        protected.dedup();
        let suspect_pins = rows
            .iter()
            .filter(|r| r.get::<_, bool>(2))
            .map(|r| r.get(0))
            .collect();
        let expirable = candidates
            .iter()
            .copied()
            .filter(|c| protected.binary_search(c).is_err())
            .collect();
        Ok(ExpiryPlan {
            table: table.to_string(),
            generation,
            expirable,
            protected,
            suspect_pins,
        })
    }

    /// After the catalog removed `plan.expirable`: refuses pins on them for
    /// good and admits pins on the protected candidates again. Fails with
    /// [`EXPIRY_SUPERSEDED`] if another expiry began since.
    pub async fn finish_expiry(&self, plan: &ExpiryPlan) -> Result<()> {
        self.end_expiry(plan, &plan.expirable).await
    }

    /// Abandons an expiry whose catalog commit did not happen: every
    /// candidate can be pinned again.
    pub async fn abort_expiry(&self, plan: &ExpiryPlan) -> Result<()> {
        self.end_expiry(plan, &[]).await
    }

    async fn end_expiry(&self, plan: &ExpiryPlan, expired: &[i64]) -> Result<()> {
        let n = self
            .client.get().await.map_err(unavailable)?
            .execute(
                &format!(
                    "UPDATE {}.snapshot_pin_gates SET expiring_snapshots = '{{}}', \
                       expired_snapshots = ARRAY(SELECT DISTINCT unnest(expired_snapshots || $3::bigint[])), \
                       updated_at = now() \
                     WHERE table_name = $1 AND generation = $2",
                    self.schema
                ),
                &[&plan.table, &plan.generation, &expired],
            )
            .await
            .map_err(pg)?;
        if n == 1 {
            Ok(())
        } else {
            Err(Error::new(
                ErrorKind::DataInvalid,
                format!(
                    "{EXPIRY_SUPERSEDED}: expiry generation {} of {}",
                    plan.generation, plan.table
                ),
            ))
        }
    }

    /// Renews `pin` every third of the TTL until it is released. If a
    /// renewal is refused (the pin was reclaimed) the returned guard reports
    /// fenced and the reader must stop.
    pub fn keep_alive(&self, pin: Pin) -> PinGuard {
        let fenced = Arc::new(AtomicBool::new(false));
        let (pins, flag, p) = (self.clone(), fenced.clone(), pin.clone());
        let every = self.ttl / 3;
        let task = tokio::spawn(async move {
            loop {
                tokio::time::sleep(every).await;
                match pins.renew(&p).await {
                    Ok(()) => {}
                    Err(e) if e.to_string().contains(PIN_FENCED) => {
                        flag.store(true, Ordering::SeqCst);
                        return;
                    }
                    // A database error is retried; the pin stays protective.
                    Err(e) => log::warn!("pin {} not renewed: {e}", p.pin_id),
                }
            }
        });
        PinGuard {
            pins: self.clone(),
            pin,
            fenced,
            task,
        }
    }
}

/// A pin kept alive in the background for one query.
pub struct PinGuard {
    pins: SnapshotPins,
    pin: Pin,
    fenced: Arc<AtomicBool>,
    task: JoinHandle<()>,
}

impl PinGuard {
    pub fn pin(&self) -> &Pin {
        &self.pin
    }

    /// True once the pin was reclaimed: the reader must stop.
    pub fn is_fenced(&self) -> bool {
        self.fenced.load(Ordering::SeqCst)
    }

    /// Stops renewing and releases the pin (the query is terminal).
    pub async fn release(self) -> Result<()> {
        self.task.abort();
        self.pins.release(&self.pin).await
    }
}

impl Drop for PinGuard {
    /// A guard dropped without [`PinGuard::release`] stops renewing; its pin
    /// stays active (and protective) until it is released or reclaimed.
    fn drop(&mut self) {
        self.task.abort();
    }
}
