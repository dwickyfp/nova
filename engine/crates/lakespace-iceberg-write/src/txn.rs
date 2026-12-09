//! The write transaction coordinator.
//!
//! Lifecycle: `begin` records an OPEN intent and a private write prefix;
//! writers put every file of the transaction under that prefix; `commit`
//! fixes the file set (COMMITTING) before any catalog call and then runs
//! attempts. Every attempt carries the transaction id in its snapshot summary
//! and requires `main` to still be at the attempt's parent, so at most one
//! attempt can ever land.
//!
//! An unknown outcome is reconciled, never blindly retried: reload the table;
//! if a snapshot carries the transaction id it committed; otherwise a new
//! attempt is safe because it requires the same or a newer `main`, which the
//! in-flight attempt either already failed or will fail. The transaction is
//! aborted (and its files removed) only when every attempt is provably dead.
//! One that used all [`MAX_ATTEMPTS`] is aborted as soon as that holds; until
//! then (its last outcome unknown and `main` not moved) it is left for
//! recovery, which aborts it once `main` moves on.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::Duration;

use iceberg::io::FileIO;
use iceberg::spec::MAIN_BRANCH;
use iceberg::table::Table;
use iceberg::{Error, Result, TableIdent};
use lakespace_iceberg::{StorageProfiles, legacy};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::changes;
use crate::files::{self, StoredChange, StoredFile, err};
use crate::intent::{Attempt, GATE_BUSY, Intent, IntentStore, Lease, TxnState};
use crate::producer::{self, CONFLICT, Change, SpecFile, TXN_PROPERTY, find_txn_snapshot};
use crate::rest::{CommitOutcome, CommitPort};

pub const MAX_ATTEMPTS: u32 = 6;
/// Directory (under the write prefix) where writer tasks leave commit fragments.
pub const FRAGMENT_DIR: &str = "_commit";

/// The fragment directory (under the write prefix) of job `job` of a
/// transaction; the empty job is the transaction's single job.
pub fn fragment_dir(job: &str) -> String {
    if job.is_empty() {
        FRAGMENT_DIR.to_string()
    } else {
        format!("{FRAGMENT_DIR}/jobs/{job}")
    }
}

/// What one writer task attempt wrote. A fragment is written only after every
/// data file of the attempt is closed, so its presence marks a complete attempt.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Fragment {
    pub txn_id: String,
    pub partition: usize,
    pub partitions: usize,
    pub attempt: String,
    pub rows: u64,
    pub files: Vec<StoredFile>,
    /// Executor label, for distribution evidence.
    #[serde(default)]
    pub executor: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CommitReport {
    pub txn_id: String,
    pub table_uuid: Option<String>,
    pub state: TxnState,
    pub snapshot_id: Option<i64>,
    pub attempts: Vec<Attempt>,
    pub orphans_removed: usize,
}

/// What [`Coordinator::begin_idempotent`] found for a request.
#[derive(Debug)]
pub enum Begun {
    /// The first attempt of the request: a new OPEN transaction.
    New(Box<Txn>),
    /// A retry: the transaction the first attempt began, in its current state.
    Existing(Box<Intent>),
}

/// One transaction handled by [`Coordinator::recover_unfinished`].
#[derive(Debug, Serialize)]
pub struct Recovered {
    pub txn_id: String,
    pub table: String,
    pub found: TxnState,
    /// The report, or why the transaction was left for a later sweep.
    pub outcome: std::result::Result<CommitReport, String>,
}

#[derive(Debug)]
pub struct Txn {
    pub intent: Intent,
    pub ident: TableIdent,
    pub base: Table,
}

/// A dispatched write must be reconciled against its original table.
pub const OUTCOME_UNKNOWN: &str = "LAKESPACE_COMMIT_OUTCOME_UNKNOWN";

pub struct Coordinator {
    pub port: Arc<dyn CommitPort>,
    pub store: IntentStore,
    pub profiles: StorageProfiles,
    pub profile: String,
}

pub fn parse_ident(table: &str) -> Result<TableIdent> {
    TableIdent::from_strs(table.split('.'))
}

fn is_conflict(e: &Error) -> bool {
    e.to_string().contains(CONFLICT)
}

pub const EXPLICIT_APPEND: &str = "explicit-append";

fn unresolved_target() -> Error {
    err(format!(
        "{OUTCOME_UNKNOWN}: the original write cannot be verified against the catalog"
    ))
}

fn marked_snapshot(table: &Table, intent: &Intent) -> Option<i64> {
    match intent.committed_snapshot_id {
        Some(id) => table
            .metadata()
            .snapshot_by_id(id)
            .filter(|s| {
                legacy::get(&s.summary().additional_properties, TXN_PROPERTY)
                    == Some(&intent.txn_id)
            })
            .map(|_| id),
        None => find_txn_snapshot(table, &intent.txn_id),
    }
}

// A legacy intent can acquire an identity only from its bound change or
// from its own retained transaction marker.
fn restore_bound_identity(intent: &mut Intent) -> Result<()> {
    if intent.table_uuid.is_none()
        && let Some(json) = &intent.change_json
    {
        let stored: StoredChange = serde_json::from_str(json).map_err(|_| unresolved_target())?;
        intent.table_uuid = stored.write_base.map(|base| base.table_uuid);
    }
    Ok(())
}

fn original_table(table: &Table, intent: &mut Intent, dispatched: bool) -> bool {
    let uuid = table.metadata().uuid().to_string();
    if intent.table_uuid.is_none() && dispatched && marked_snapshot(table, intent).is_some() {
        intent.table_uuid = Some(uuid.clone());
    }
    intent.table_uuid.as_ref() == Some(&uuid)
}

fn committed_snapshot(table: &Table, intent: &Intent) -> Result<i64> {
    // After expiry an accepted attempt on the bound table still proves
    // the committed snapshot, even though time travel can no longer open it.
    marked_snapshot(table, intent)
        .or_else(|| {
            intent.committed_snapshot_id.filter(|id| {
                table.metadata().snapshot_by_id(*id).is_none()
                    && intent
                        .attempts
                        .iter()
                        .any(|a| a.snapshot_id == *id && a.outcome == "COMMITTED")
            })
        })
        .ok_or_else(unresolved_target)
}

impl Coordinator {
    /// Storage access to `location`, a file of `table` (`namespace.name`): the
    /// profile's key, or the table's credential vended to this process.
    pub async fn file_io(&self, table: &str, location: &str) -> Result<FileIO> {
        self.profiles
            .table_file_io(&self.profile, table, location)
            .await
            .map_err(err)
    }

    pub async fn load(&self, ident: &TableIdent) -> Result<Table> {
        // The profile root bounds every location this coordinator touches.
        let io = self
            .profiles
            .table_io(&self.profile, &ident.to_string())
            .await
            .map_err(err)?;
        let table = self.port.load(ident, &io).await?;
        self.profiles
            .check_location(&self.profile, table.metadata().location())
            .map_err(err)?;
        Ok(table)
    }

    /// Reloads, retrying transient load failures (reconcile must not give up early).
    async fn reload(&self, ident: &TableIdent) -> Result<Table> {
        let mut delay = Duration::from_millis(100);
        let mut last = None;
        for _ in 0..8 {
            match self.load(ident).await {
                Ok(t) => return Ok(t),
                // A missing table is not transient: fail now, recover later.
                Err(e) if e.to_string().contains("TableNotFound") => return Err(e),
                Err(e) => last = Some(e),
            }
            tokio::time::sleep(delay).await;
            delay *= 2;
        }
        Err(last.unwrap())
    }

    /// Mutations and recovery may follow newer snapshots of the original
    /// table, but the catalog name can now identify a different table.
    async fn reload_intent(&self, ident: &TableIdent, intent: &mut Intent) -> Result<Table> {
        let dispatched = matches!(intent.state, TxnState::Unknown | TxnState::Committed)
            || intent
                .attempts
                .iter()
                .any(|a| a.outcome == "SENT" || a.outcome.starts_with("UNKNOWN"));
        let table = self
            .reload(ident)
            .await
            .map_err(|e| if dispatched { unresolved_target() } else { e })?;
        if original_table(&table, intent, dispatched) {
            return Ok(table);
        }
        if dispatched {
            return Err(unresolved_target());
        }
        // No dispatch can have landed. Leave cleanup of the old write
        // prefix to orphan collection; the name now vends different access.
        intent.transition(
            TxnState::Aborted,
            "original table identity is missing or has changed",
        );
        self.store.put(intent).await?;
        Err(err(format!(
            "{CONFLICT}: the bound write target is missing or has changed identity"
        )))
    }

    pub async fn begin(&self, table: &str, operation: &str) -> Result<Txn> {
        let ident = parse_ident(table)?;
        let base = self.load(&ident).await?;
        let txn_id = Uuid::now_v7().to_string();
        let md = base.metadata();
        if legacy::contains(md.properties(), producer::DYNAMIC_OBJECT)
            && operation != "dynamic-refresh"
        {
            return Err(err("dynamic tables are read-only"));
        }
        let mut intent = Intent {
            table_uuid: Some(md.uuid().to_string()),
            txn_id: txn_id.clone(),
            table: table.to_string(),
            operation: operation.to_string(),
            state: TxnState::Open,
            base_snapshot_id: md.snapshot_for_ref(MAIN_BRANCH).map(|s| s.snapshot_id()),
            base_schema_id: md.current_schema_id(),
            write_prefix: format!(
                "{}/data/lakespace-txn-{txn_id}",
                md.location().trim_end_matches('/')
            ),
            data_files: vec![],
            delete_files: vec![],
            change_json: None,
            attempts: vec![],
            committed_snapshot_id: None,
            history: vec![format!("OPEN on base {:?}", md.current_snapshot_id())],
            version: 0,
        };
        self.store.put(&mut intent).await?;
        Ok(Txn {
            intent,
            ident,
            base,
        })
    }

    /// Writes batches in this process (no Ballista) under the transaction prefix.
    pub async fn write_local(
        &self,
        txn: &Txn,
        name: &str,
        with_lineage: bool,
        batches: Vec<datafusion::arrow::record_batch::RecordBatch>,
    ) -> Result<Vec<SpecFile>> {
        let mut writer = self.local_writer(txn, name, with_lineage).await?;
        let spec_id = writer.spec_id();
        for batch in batches {
            writer.write(&batch).await?;
        }
        let written = writer.close().await?;
        Ok(written
            .into_iter()
            .map(|file| SpecFile { file, spec_id })
            .collect())
    }

    pub(crate) async fn local_writer(
        &self,
        txn: &Txn,
        name: &str,
        with_lineage: bool,
    ) -> Result<files::TableWriter> {
        let metadata = txn.base.metadata();
        let io = self
            .file_io(&txn.intent.table, &txn.intent.write_prefix)
            .await?;
        files::TableWriter::new(
            &io,
            files::write_schema(metadata.current_schema(), with_lineage)?,
            metadata.default_partition_spec().clone(),
            &txn.intent.write_prefix,
            name,
            &files::WriteOptions::from_table(metadata)?,
        )
    }

    /// Reads the fragments distributed writers left, one complete attempt per
    /// partition (the lowest attempt id), and checks every partition reported.
    pub async fn collect_fragments(&self, txn: &Txn) -> Result<(Vec<SpecFile>, u64)> {
        self.collect_job_fragments(txn, "").await
    }

    /// [`Self::collect_fragments`] for job `job` of the transaction.
    pub async fn collect_job_fragments(
        &self,
        txn: &Txn,
        job: &str,
    ) -> Result<(Vec<SpecFile>, u64)> {
        let dir = format!("{}/{}", txn.intent.write_prefix, fragment_dir(job));
        let own_dir = format!("/{}", fragment_dir(job));
        let io = self.file_io(&txn.intent.table, &dir).await?;
        let mut chosen: BTreeMap<usize, Fragment> = BTreeMap::new();
        let mut partitions = None;
        for path in self
            .profiles
            .table_list_prefix(&self.profile, &txn.intent.table, &dir)
            .await
            .map_err(err)?
        {
            // Only this job's own fragments, not those of nested jobs.
            let own = path
                .rsplit_once('/')
                .is_some_and(|(parent, _)| parent.ends_with(&own_dir));
            if !own {
                continue;
            }
            let bytes = io.new_input(&path)?.read().await?;
            let f: Fragment = serde_json::from_slice(&bytes).map_err(err)?;
            if f.txn_id != txn.intent.txn_id {
                return Err(err(format!(
                    "fragment {path} belongs to another transaction"
                )));
            }
            if *partitions.get_or_insert(f.partitions) != f.partitions {
                return Err(err("fragments disagree on the partition count"));
            }
            match chosen.get(&f.partition) {
                Some(c) if c.attempt <= f.attempt => {}
                _ => {
                    chosen.insert(f.partition, f);
                }
            }
        }
        let n = partitions.unwrap_or(0);
        if chosen.len() != n || chosen.keys().copied().ne(0..n) {
            return Err(err(format!(
                "only {} of {n} write partitions completed",
                chosen.len()
            )));
        }
        let md = txn.base.metadata();
        let mut out = Vec::new();
        let mut rows = 0;
        for f in chosen.values() {
            rows += f.rows;
            for s in &f.files {
                out.push(files::load(s, md)?);
            }
        }
        Ok((out, rows))
    }

    /// Commits `change`. Added files must sit under the transaction prefix.
    pub async fn commit(&self, txn: &mut Txn, change: Change) -> Result<CommitReport> {
        self.commit_recorded(txn, change, None).await
    }

    pub async fn commit_recorded(
        &self,
        txn: &mut Txn,
        mut change: Change,
        observer: Option<std::sync::Arc<dyn crate::merge::BeforeMergeCommit>>,
    ) -> Result<CommitReport> {
        let prefix = format!("{}/", txn.intent.write_prefix);
        for f in change.added_data.iter().chain(&change.added_deletes) {
            if !f.file.file_path().starts_with(&prefix) {
                return Err(err(format!(
                    "{} is outside the transaction prefix",
                    f.file.file_path()
                )));
            }
        }
        if changes::tracked(txn.base.metadata())
            && !change.summary.contains_key(changes::CHANGES_PROPERTY)
        {
            let recorded = changes::record_implicit(self, txn, &mut change).await;
            if let Err(e) = recorded {
                self.abort(txn, &format!("change record: {e}")).await?;
                return Err(e);
            }
        }
        let intent = &mut txn.intent;
        intent.data_files = change
            .added_data
            .iter()
            .map(|f| f.file.file_path().to_string())
            .collect();
        intent.delete_files = change
            .added_deletes
            .iter()
            .map(|f| producer::delete_key(&f.file))
            .collect();
        intent.change_json = Some(
            serde_json::to_string(&StoredChange::from_change(&change, txn.base.metadata())?)
                .map_err(err)?,
        );
        if let Some(observer) = &observer
            && let Err(e) = observer.record(self, &intent.txn_id).await
        {
            self.abort_intent(intent, "write receipt unavailable")
                .await?;
            return Err(e);
        }
        intent.transition(TxnState::Committing, "file set fixed");
        // For a recorded MERGE keep the durable intent OPEN through staging and
        // gate acquisition. Its first attempt persists COMMITTING and SENT in
        // one CAS. Recovery cannot send a MERGE cancelled before that boundary.
        if observer.is_none() {
            self.store.put(intent).await?;
        }
        self.gated(&txn.ident, intent, &change, observer.as_deref())
            .await
    }

    /// Longest wait for another transaction's commit gate on the same table.
    const GATE_WAIT: Duration = Duration::from_secs(120);

    /// Runs the commit attempts holding the table's commit gate, waiting
    /// (bounded) while another transaction holds it.
    async fn gated(
        &self,
        ident: &TableIdent,
        intent: &mut Intent,
        change: &Change,
        observer: Option<&dyn crate::merge::BeforeMergeCommit>,
    ) -> Result<CommitReport> {
        let started = std::time::Instant::now();
        let mut delay = Duration::from_millis(50);
        let lease = loop {
            match self.store.acquire_gate(&intent.table, &intent.txn_id).await {
                Ok(l) => break l,
                Err(e)
                    if e.to_string().contains(GATE_BUSY) && started.elapsed() < Self::GATE_WAIT =>
                {
                    tokio::time::sleep(delay).await;
                    delay = (delay * 2).min(Duration::from_secs(2));
                }
                Err(e) => return Err(e),
            }
        };
        let result = self
            .run_attempts(ident, intent, change, lease, observer)
            .await;
        // An unresolved dispatch keeps the gate frozen for recovery. A failed
        // release only lets the lease run out.
        if let Err(e) = self.store.release(&intent.table, lease).await {
            log::warn!("commit gate of {} not released: {e}", intent.table);
        }
        result
    }

    /// Begins a transaction for a request carrying an idempotency key. A
    /// retried request (same key) gets the transaction its first attempt
    /// began, whatever its state, instead of a second one. Two concurrent
    /// first attempts race on the key; the loser aborts its own OPEN
    /// transaction. Needs the PostgreSQL store.
    pub async fn begin_idempotent(&self, table: &str, operation: &str, key: &str) -> Result<Begun> {
        if let Some(id) = self.store.idempotent_txn(key).await? {
            return self.existing(&id, table, operation).await;
        }
        let mut txn = self.begin(table, operation).await?;
        match self
            .store
            .claim_idempotency(key, &txn.intent.txn_id)
            .await?
        {
            None => Ok(Begun::New(Box::new(txn))),
            Some(winner) => {
                self.abort(&mut txn, "duplicate request (idempotency key)")
                    .await?;
                self.existing(&winner, table, operation).await
            }
        }
    }

    async fn existing(&self, txn_id: &str, table: &str, operation: &str) -> Result<Begun> {
        let intent = self.store.get(txn_id).await?;
        if intent.table != table || intent.operation != operation {
            return Err(Error::new(
                iceberg::ErrorKind::DataInvalid,
                format!(
                    "idempotency key reused for a different request ({} on {}, not {operation} on {table})",
                    intent.operation, intent.table
                ),
            ));
        }
        Ok(Begun::Existing(Box::new(intent)))
    }

    /// The recovery sweep: resumes every transaction a coordinator left
    /// unfinished. COMMITTING, UNKNOWN and COMMITTED intents idle for at
    /// least `committing_after` are recovered under the commit gate (a live
    /// coordinator still holding the gate makes this one wait or report
    /// busy). OPEN intents idle for at least `open_after` are aborted; their
    /// coordinator, if it still runs, fails its next write of the intent.
    /// `open_after` must exceed the longest write phase, since an OPEN
    /// intent is not updated while its files are written.
    pub async fn recover_unfinished(
        &self,
        committing_after: Duration,
        open_after: Duration,
    ) -> Result<Vec<Recovered>> {
        // A dispatch whose transaction is DONE or ABORTED has a known
        // outcome; a coordinator that died before resolving it must not
        // freeze the table forever.
        for (table, txn_id) in self.store.unfreeze_terminal().await? {
            log::info!("commit gate of {table} unfrozen: {txn_id} is terminal");
        }
        let mut todo: Vec<Intent> = self
            .store
            .unfinished(committing_after)
            .await?
            .into_iter()
            .filter(|i| i.state != TxnState::Open)
            .collect();
        todo.extend(
            self.store
                .unfinished(open_after)
                .await?
                .into_iter()
                .filter(|i| i.state == TxnState::Open),
        );
        let mut out = Vec::with_capacity(todo.len());
        for intent in todo {
            let outcome = self
                .recover(&intent.txn_id)
                .await
                .map_err(|e| e.to_string());
            if let Err(e) = &outcome {
                log::warn!("recovery of {} left for later: {e}", intent.txn_id);
            }
            out.push(Recovered {
                txn_id: intent.txn_id,
                table: intent.table,
                found: intent.state,
                outcome,
            });
        }
        Ok(out)
    }

    /// Observes an interrupted MERGE without resending its change. A snapshot
    /// carrying this intent's unique marker is sufficient to finish cleanup.
    pub async fn observe_merge(
        &self,
        table_uuid: &str,
        txn_id: &str,
    ) -> Result<Option<CommitReport>> {
        self.observe_recorded(table_uuid, txn_id, &["merge-mor", "merge-cow"])
            .await
    }

    /// Observes an interrupted pinned UPDATE or DELETE
    /// ([`crate::actions::change_rows_at`]) or transaction rewrite
    /// ([`crate::actions::rewrite_rows_at`]) the same way.
    pub async fn observe_row_change(
        &self,
        table_uuid: &str,
        txn_id: &str,
    ) -> Result<Option<CommitReport>> {
        use crate::actions::{
            PINNED_DELETE_COW, PINNED_DELETE_MOR, PINNED_REWRITE_COW, PINNED_REWRITE_MOR,
            PINNED_UPDATE_COW, PINNED_UPDATE_MOR,
        };
        self.observe_recorded(
            table_uuid,
            txn_id,
            &[
                PINNED_UPDATE_COW,
                PINNED_UPDATE_MOR,
                PINNED_DELETE_COW,
                PINNED_DELETE_MOR,
                PINNED_REWRITE_COW,
                PINNED_REWRITE_MOR,
            ],
        )
        .await
    }

    pub async fn observe_append(
        &self,
        table_uuid: &str,
        txn_id: &str,
    ) -> Result<Option<CommitReport>> {
        self.observe_recorded(table_uuid, txn_id, &[EXPLICIT_APPEND])
            .await
    }

    async fn observe_recorded(
        &self,
        table_uuid: &str,
        txn_id: &str,
        operations: &[&str],
    ) -> Result<Option<CommitReport>> {
        let mut intent = self.store.get(txn_id).await?;
        if !operations.contains(&intent.operation.as_str()) {
            return Ok(None);
        }
        restore_bound_identity(&mut intent)?;
        let table = self.load(&parse_ident(&intent.table)?).await?;
        let dispatched = matches!(
            intent.state,
            TxnState::Committing | TxnState::Unknown | TxnState::Committed | TxnState::Done
        );
        if table.metadata().uuid().to_string() != table_uuid
            || !original_table(&table, &mut intent, dispatched)
        {
            return Ok(None);
        }
        match intent.state {
            TxnState::Open => {
                self.abort_intent(&mut intent, "the original write stopped before commit")
                    .await?;
            }
            TxnState::Committing | TxnState::Unknown => {
                let Some(snapshot) = marked_snapshot(&table, &intent) else {
                    return Ok(None);
                };
                self.mark_committed(&mut intent, snapshot, "verified for the original query")
                    .await?;
            }
            TxnState::Committed => {
                intent.committed_snapshot_id = Some(committed_snapshot(&table, &intent)?);
                self.finish(&mut intent).await?;
            }
            TxnState::Done => {
                intent.committed_snapshot_id = Some(committed_snapshot(&table, &intent)?);
            }
            TxnState::Aborted => {}
        }
        self.store.release_terminal(&intent.table, txn_id).await?;
        Ok(Some(report(&intent, 0)))
    }

    /// Resumes a transaction from its intent alone (after a coordinator crash).
    pub async fn recover(&self, txn_id: &str) -> Result<CommitReport> {
        let mut intent = self.store.get(txn_id).await?;
        let ident = parse_ident(&intent.table)?;
        match intent.state {
            TxnState::Committing | TxnState::Unknown => {
                let stored: StoredChange =
                    serde_json::from_str(intent.change_json.as_deref().unwrap_or("null"))
                        .map_err(err)?;
                // Older bound writes persisted the original UUID with the
                // change. Plain legacy appends provide no equivalent proof.
                if intent.table_uuid.is_none() {
                    intent.table_uuid = stored.write_base.as_ref().map(|b| b.table_uuid.clone());
                }
                let unbound = intent.table_uuid.is_none();
                let table = self.reload_intent(&ident, &mut intent).await?;
                if unbound {
                    let landed = marked_snapshot(&table, &intent).ok_or_else(unresolved_target)?;
                    return self
                        .mark_committed(
                            &mut intent,
                            landed,
                            "recovered original transaction marker",
                        )
                        .await;
                }
                let change = stored.to_change(table.metadata())?;
                intent.history.push("recovering".into());
                self.gated(&ident, &mut intent, &change, None).await
            }
            TxnState::Committed => {
                let legacy = intent.table_uuid.is_none();
                restore_bound_identity(&mut intent)?;
                let table = self.reload_intent(&ident, &mut intent).await?;
                if legacy {
                    intent.committed_snapshot_id = Some(committed_snapshot(&table, &intent)?);
                }
                self.finish(&mut intent).await
            }
            TxnState::Open => {
                // Check identity before using the catalog name to clean old files.
                self.reload_intent(&ident, &mut intent).await?;
                self.abort_intent(&mut intent, "recovered an OPEN transaction")
                    .await?;
                Ok(report(&intent, 0))
            }
            TxnState::Done | TxnState::Aborted => Ok(report(&intent, 0)),
        }
    }

    async fn run_attempts(
        &self,
        ident: &TableIdent,
        intent: &mut Intent,
        change: &Change,
        lease: Lease,
        observer: Option<&dyn crate::merge::BeforeMergeCommit>,
    ) -> Result<CommitReport> {
        let commit_uuid = Uuid::new_v4();
        let mut props = change.summary.clone();
        props.insert(TXN_PROPERTY.to_string(), intent.txn_id.clone());
        loop {
            let table = self.reload_intent(ident, intent).await?;
            if legacy::contains(table.metadata().properties(), producer::DYNAMIC_OBJECT)
                && (intent.operation != "dynamic-refresh" || change.write_base.is_none())
            {
                return Err(err("a dynamic table requires a fenced refresh"));
            }
            if let Some(base) = &change.write_base {
                base.verify_table(&table)?;
            }
            if let Some(id) = find_txn_snapshot(&table, &intent.txn_id) {
                return self.mark_committed(intent, id, "found on main").await;
            }
            // An explicit COMMIT may observe a dispatched attempt, but cannot submit another.
            if intent.operation == EXPLICIT_APPEND && !intent.attempts.is_empty() {
                return self
                    .abort_if_safe(intent, &table, "explicit COMMIT was already dispatched")
                    .await;
            }
            // MERGE intents from before the target UUID was persisted can
            // reconcile a landed attempt above, but cannot prove a safe replay.
            if change.write_base.is_none()
                && matches!(intent.operation.as_str(), "merge-cow" | "merge-mor")
            {
                return self
                    .abort_if_safe(intent, &table, "legacy MERGE has no bound target identity")
                    .await;
            }
            if table.metadata().current_schema_id() != intent.base_schema_id {
                return self
                    .abort_if_safe(
                        intent,
                        &table,
                        "table schema changed since the transaction began",
                    )
                    .await;
            }
            if intent.attempts.len() as u32 >= MAX_ATTEMPTS {
                // Recovery would only find the attempts used up again: abort
                // once no attempt can land, instead of leaving it in doubt.
                return self
                    .abort_if_safe(
                        intent,
                        &table,
                        &format!("not committed after {MAX_ATTEMPTS} attempts"),
                    )
                    .await;
            }
            let number = intent.attempts.len() as u32 + 1;
            let produced =
                match producer::produce(&table, change, &props, commit_uuid, number).await {
                    Ok(p) => p,
                    Err(e) if is_conflict(&e) => {
                        return self.abort_if_safe(intent, &table, &e.to_string()).await;
                    }
                    Err(e) => return Err(e),
                };
            // Fence, then persist the attempt, then send it. A coordinator
            // that lost the gate stops here; its intent stays recoverable.
            self.store
                .dispatch(&intent.table, &intent.txn_id, lease)
                .await?;
            intent.attempts.push(Attempt {
                number,
                snapshot_id: produced.snapshot_id,
                parent_snapshot_id: produced.parent_snapshot_id,
                metadata_files: produced.written.clone(),
                outcome: "SENT".into(),
            });
            if let Some(observer) = observer {
                observer.dispatching(&intent.txn_id);
            }
            self.store.put(intent).await?;
            let outcome = self
                .port
                .commit(ident, produced.requirements, produced.updates)
                .await;
            let attempt = intent.attempts.last_mut().unwrap();
            if !matches!(outcome, Ok(CommitOutcome::Unknown(_))) {
                // A known outcome: the next dispatch (or another transaction) may go.
                self.store
                    .resolve(&intent.table, &intent.txn_id, lease)
                    .await?;
            }
            match outcome {
                Ok(CommitOutcome::Committed) => {
                    attempt.outcome = "COMMITTED".into();
                    return self
                        .mark_committed(intent, produced.snapshot_id, "catalog accepted")
                        .await;
                }
                Ok(CommitOutcome::Conflict(m)) => {
                    attempt.outcome =
                        format!("CONFLICT {}", m.chars().take(120).collect::<String>());
                    self.store.put(intent).await?;
                }
                Ok(CommitOutcome::Unknown(m)) => {
                    attempt.outcome = format!("UNKNOWN {m}");
                    intent.transition(TxnState::Unknown, "commit outcome unknown");
                    self.store.put(intent).await?;
                    // Reconcile: the next loop iteration reloads and looks for the
                    // marker before producing anything new.
                    let t = self.reload_intent(ident, intent).await?;
                    if let Some(base) = &change.write_base {
                        base.verify_table(&t)?;
                    }
                    let landed = find_txn_snapshot(&t, &intent.txn_id);
                    if intent.operation == EXPLICIT_APPEND && landed.is_none() {
                        return self
                            .abort_if_safe(intent, &t, "explicit COMMIT has an uncertain outcome")
                            .await;
                    }
                    self.store
                        .resolve(&intent.table, &intent.txn_id, lease)
                        .await?;
                    if let Some(id) = landed {
                        return self.mark_committed(intent, id, "reconciled: landed").await;
                    }
                    intent.transition(TxnState::Committing, "reconciled: not on main");
                    self.store.put(intent).await?;
                }
                Err(e) => {
                    attempt.outcome = format!("REJECTED {e}");
                    // A rejected request was not applied.
                    let t = self.reload_intent(ident, intent).await?;
                    if let Some(base) = &change.write_base {
                        base.verify_table(&t)?;
                    }
                    return self.abort_if_safe(intent, &t, &e.to_string()).await;
                }
            }
        }
    }

    async fn mark_committed(
        &self,
        intent: &mut Intent,
        snapshot_id: i64,
        note: &str,
    ) -> Result<CommitReport> {
        intent.committed_snapshot_id = Some(snapshot_id);
        intent.transition(TxnState::Committed, note);
        self.store.put(intent).await?;
        self.finish(intent).await
    }

    /// Removes files no committed snapshot references, then marks DONE.
    async fn finish(&self, intent: &mut Intent) -> Result<CommitReport> {
        let keep: BTreeSet<&str> = intent
            .data_files
            .iter()
            .map(String::as_str)
            .chain(
                intent
                    .delete_files
                    .iter()
                    .map(|k| k.split('#').next().unwrap_or_default()),
            )
            .collect();
        let io = self.file_io(&intent.table, &intent.write_prefix).await?;
        let mut removed = 0;
        for path in self
            .profiles
            .table_list_prefix(&self.profile, &intent.table, &intent.write_prefix)
            .await
            .map_err(err)?
        {
            if !keep.contains(path.as_str()) && !changes::is_artifact(&intent.write_prefix, &path) {
                io.delete(&path).await?;
                removed += 1;
            }
        }
        // Other attempts can never land now: main has moved past their parents.
        let committed = intent.committed_snapshot_id;
        for a in &intent.attempts {
            if Some(a.snapshot_id) != committed {
                for f in &a.metadata_files {
                    self.file_io(&intent.table, f).await?.delete(f).await?;
                    removed += 1;
                }
            }
        }
        intent.transition(TxnState::Done, &format!("{removed} orphan files removed"));
        self.store.put(intent).await?;
        Ok(report(intent, removed))
    }

    /// Aborts only when no attempt can still land; otherwise leaves the
    /// transaction for recovery and reports the conflict.
    async fn abort_if_safe(
        &self,
        intent: &mut Intent,
        table: &Table,
        reason: &str,
    ) -> Result<CommitReport> {
        let main = table
            .metadata()
            .snapshot_for_ref(MAIN_BRANCH)
            .map(|s| s.snapshot_id());
        let live: Vec<u32> = intent
            .attempts
            .iter()
            .filter(|a| !a.outcome.starts_with("CONFLICT") && !a.outcome.starts_with("REJECTED"))
            .filter(|a| a.parent_snapshot_id == main)
            .map(|a| a.number)
            .collect();
        if !live.is_empty() {
            intent.history.push(format!(
                "conflict ({reason}) but attempts {live:?} may still land; not aborting"
            ));
            self.store.put(intent).await?;
            return Err(err(format!(
                "{OUTCOME_UNKNOWN}: {reason}; attempts {live:?} unresolved"
            )));
        }
        self.abort_intent(intent, reason).await?;
        Err(err(format!("{CONFLICT}: transaction aborted: {reason}")))
    }

    /// Marks the transaction ABORTED, then deletes its files. The
    /// compare-and-swap comes first: a coordinator that still holds an older
    /// copy (for example one a recovery sweep judged dead) can then no longer
    /// move it to COMMITTING, so no commit can reference the deleted files.
    /// Files left by a failed delete stay under the ABORTED prefix for GC.
    async fn abort_intent(&self, intent: &mut Intent, reason: &str) -> Result<()> {
        intent.transition(TxnState::Aborted, reason);
        self.store.put(intent).await?;
        let io = self.file_io(&intent.table, &intent.write_prefix).await?;
        io.delete_prefix(&intent.write_prefix).await?;
        for a in &intent.attempts {
            for f in &a.metadata_files {
                self.file_io(&intent.table, f).await?.delete(f).await?;
            }
        }
        Ok(())
    }

    /// Aborts an OPEN transaction (for example after a failed write job).
    pub async fn abort(&self, txn: &mut Txn, reason: &str) -> Result<()> {
        if txn.intent.state != TxnState::Open {
            return Err(err("only OPEN transactions can be aborted directly"));
        }
        self.abort_intent(&mut txn.intent, reason).await
    }
}

pub(crate) fn report(intent: &Intent, removed: usize) -> CommitReport {
    CommitReport {
        table_uuid: intent.table_uuid.clone(),
        txn_id: intent.txn_id.clone(),
        state: intent.state,
        snapshot_id: intent.committed_snapshot_id,
        attempts: intent.attempts.clone(),
        orphans_removed: removed,
    }
}
