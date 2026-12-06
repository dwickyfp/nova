//! Small, complete query results retained in memory by one gateway process.
//! The gateway supplies the codec and the providers it can pin to immutable
//! input. Every lookup starts with the newly bound and authorized logical plan.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use arrow::datatypes::SchemaRef;
use arrow::record_batch::RecordBatch;
use datafusion::catalog::TableProvider;
use datafusion::common::tree_node::{Transformed, TreeNode};
use datafusion::datasource::{provider_as_source, source_as_provider};
use datafusion::logical_expr::{Expr, LogicalPlan, Volatility};
use datafusion_proto::bytes::logical_plan_to_bytes_with_extension_codec;
use datafusion_proto::logical_plan::LogicalExtensionCodec;
use futures::StreamExt;
use sha2::{Digest, Sha256};

use super::{LakeSpaceSession, RowStream, policy::PolicyProvider};
use crate::error::{ErrorCode, LakeSpaceError, Result};

const MAX_BYTES: usize = 1 << 20;
const MAX_BATCHES: usize = 64;
const MAX_ENTRIES: usize = 32;
const MAX_CAPTURES: usize = 8;
const TTL: Duration = Duration::from_secs(60);

/// Returns a provider bound to the exact snapshot used both in the key and
/// by execution. External files and mutable providers have no such binding.
pub type PinProvider = fn(Arc<dyn TableProvider>, usize) -> Option<Arc<dyn TableProvider>>;
type Key = [u8; 32];

struct Entry {
    key: Key,
    deadline: Instant,
    schema: SchemaRef,
    batches: Vec<RecordBatch>,
}

/// Shared by a gateway's sessions. A session's random identity is part of
/// every key, including for users with the same role and policy revision.
pub struct ResultCache {
    entries: Mutex<VecDeque<Entry>>,
    captures: AtomicUsize,
    hits: AtomicU64,
    codec: Arc<dyn LogicalExtensionCodec>,
    pin: PinProvider,
}

impl ResultCache {
    pub fn new(codec: Arc<dyn LogicalExtensionCodec>, pin: PinProvider) -> Self {
        Self {
            entries: Default::default(),
            captures: Default::default(),
            hits: Default::default(),
            codec,
            pin,
        }
    }

    /// Number of completed results selected for reuse.
    pub fn hits(&self) -> u64 {
        self.hits.load(Ordering::Relaxed)
    }

    fn start(self: &Arc<Self>, key: Key, schema: SchemaRef) -> Option<Capture> {
        let bytes = schema
            .fields()
            .iter()
            .map(|field| field.size())
            .sum::<usize>()
            + schema
                .metadata()
                .iter()
                .map(|(key, value)| key.len() + value.len())
                .sum::<usize>();
        if bytes > MAX_BYTES {
            return None;
        }
        self.captures
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |n| {
                (n < MAX_CAPTURES).then_some(n + 1)
            })
            .ok()?;
        Some(Capture {
            cache: self.clone(),
            key,
            schema,
            bytes,
            batches: vec![],
        })
    }
}

/// Retains batches only until EOF. Cancellation, errors, or exceeding either
/// cap drop the partial capture while the caller can continue streaming.
struct Capture {
    cache: Arc<ResultCache>,
    key: Key,
    schema: SchemaRef,
    bytes: usize,
    batches: Vec<RecordBatch>,
}

impl Drop for Capture {
    fn drop(&mut self) {
        self.cache.captures.fetch_sub(1, Ordering::Relaxed);
    }
}

impl Capture {
    fn push(&mut self, batch: &RecordBatch) -> bool {
        self.bytes = self.bytes.saturating_add(batch.get_array_memory_size());
        if self.bytes > MAX_BYTES || self.batches.len() >= MAX_BATCHES {
            return false;
        }
        self.batches.push(batch.clone());
        true
    }

    fn finish(mut self) {
        let Ok(mut entries) = self.cache.entries.lock() else {
            return;
        };
        let now = Instant::now();
        entries.retain(|e| e.deadline > now && e.key != self.key);
        if entries.len() >= MAX_ENTRIES {
            entries.pop_front();
        }
        entries.push_back(Entry {
            key: self.key,
            deadline: now + TTL,
            schema: self.schema.clone(),
            batches: std::mem::take(&mut self.batches),
        });
    }
}

fn eligible(expr: &Expr) -> bool {
    match expr {
        Expr::ScalarFunction(f) => {
            f.func.signature().volatility == Volatility::Immutable
                && crate::functions::lookup(f.func.name()).is_none_or(|function| {
                    function.volatility == crate::functions::Volatility::Immutable
                })
        }
        Expr::AggregateFunction(f) => matches!(f.func.name(), "count" | "min" | "max"),
        Expr::Alias(_)
        | Expr::Column(_)
        | Expr::Literal(_, _)
        | Expr::BinaryExpr(_)
        | Expr::Cast(_)
        | Expr::TryCast(_)
        | Expr::IsNull(_)
        | Expr::IsNotNull(_)
        | Expr::Negative(_)
        | Expr::Not(_)
        | Expr::Between(_)
        | Expr::Case(_)
        | Expr::InList(_)
        | Expr::Like(_) => true,
        _ => false,
    }
}

fn unavailable() -> datafusion::common::DataFusionError {
    datafusion::common::DataFusionError::Plan("this query cannot reuse a result".into())
}

fn pinned(cache: &ResultCache, plan: &LogicalPlan, partitions: usize) -> Option<LogicalPlan> {
    plan.clone()
        .transform_up(|node| {
            if !matches!(
                node,
                LogicalPlan::Projection(_)
                    | LogicalPlan::Filter(_)
                    | LogicalPlan::Sort(_)
                    | LogicalPlan::Aggregate(_)
                    | LogicalPlan::SubqueryAlias(_)
                    | LogicalPlan::EmptyRelation(_)
                    | LogicalPlan::TableScan(_)
            ) {
                return Err(unavailable());
            }
            for expr in node.expressions() {
                if expr.exists(|e| Ok(!eligible(e)))? {
                    return Err(unavailable());
                }
            }
            if let LogicalPlan::TableScan(mut scan) = node {
                let src = source_as_provider(&scan.source)?;
                scan.source =
                    provider_as_source((cache.pin)(src, partitions).ok_or_else(unavailable)?);
                return Ok(Transformed::yes(LogicalPlan::TableScan(scan)));
            }
            Ok(Transformed::no(node))
        })
        .ok()
        .map(|t| t.data)
}

pub(super) struct Candidate {
    pub(super) plan: LogicalPlan,
    cache: Arc<ResultCache>,
    key: Key,
    access: Access,
}

#[derive(Clone, Debug)]
pub(super) struct Access {
    epoch: Arc<AtomicU64>,
    at: u64,
    provider: Arc<dyn PolicyProvider>,
    revision: String,
    user: String,
    role: String,
}

impl Access {
    pub(super) fn guard(self, rows: RowStream) -> RowStream {
        Box::pin(futures::stream::unfold(Some((self, rows)), |state| async {
            let (access, mut rows) = state?;
            let row = rows.next().await;
            match access.check() {
                Ok(()) => row.map(|row| (row, Some((access, rows)))),
                Err(e) => Some((Err(e), None)),
            }
        }))
    }
    pub(super) fn check(&self) -> Result<()> {
        if self.epoch.load(Ordering::Acquire) == self.at
            && self.provider.revision()? == self.revision
            && self.provider.may_activate(&self.user, &self.role)?
        {
            return Ok(());
        }
        Err(LakeSpaceError::new(
            ErrorCode::PermissionDenied,
            "the result's access context changed",
        ))
    }
}

impl Candidate {
    pub(super) fn hit(&self) -> Option<(SchemaRef, RowStream)> {
        let now = Instant::now();
        let mut entries = self.cache.entries.lock().ok()?;
        entries.retain(|e| e.deadline > now);
        let e = entries.iter().find(|e| e.key == self.key)?;
        self.cache.hits.fetch_add(1, Ordering::Relaxed);
        Some((
            e.schema.clone(),
            Box::pin(futures::stream::iter(e.batches.clone().into_iter().map(Ok))),
        ))
    }

    pub(super) fn rows(&self, input: RowStream, schema: SchemaRef, hit: bool) -> RowStream {
        let capture = if hit {
            None
        } else {
            self.cache.start(self.key, schema)
        };
        Box::pin(futures::stream::unfold(
            Some((self.access.clone(), input, capture)),
            |state| async {
                let (access, mut input, mut capture) = state?;
                let next = input.next().await;
                if let Err(e) = access.check() {
                    return Some((Err(e), None));
                }
                match next {
                    Some(Ok(batch)) => {
                        if let Some(c) = capture.as_mut()
                            && !c.push(&batch)
                        {
                            capture = None;
                        }
                        Some((Ok(batch), Some((access, input, capture))))
                    }
                    Some(Err(e)) => Some((Err(e), None)),
                    None => {
                        if let Some(c) = capture {
                            c.finish();
                        }
                        None
                    }
                }
            },
        ))
    }
}

impl LakeSpaceSession {
    pub(super) fn materialized_access(&self) -> Result<Access> {
        let (user, role, revision) = self.refresh_context()?;
        Ok(Access {
            epoch: self.access_epoch.clone(),
            at: self.access_epoch.load(Ordering::Acquire),
            provider: self.policy.clone().ok_or_else(|| {
                LakeSpaceError::new(
                    ErrorCode::PermissionDenied,
                    "missing materialization policy",
                )
            })?,
            revision,
            user,
            role,
        })
    }

    /// Installs the gateway's process-local cache for this signed-in session.
    pub fn set_result_cache(&mut self, cache: Arc<ResultCache>, session_id: String) {
        self.access_epoch.fetch_add(1, Ordering::Release);
        self.result_cache = Some((cache, session_id));
    }

    pub(super) fn candidate(
        &self,
        plan: &LogicalPlan,
        before: Option<&str>,
        sql: &str,
    ) -> Result<Option<Candidate>> {
        let (Some((cache, session)), Some(provider), Some(user), Some(role), Some(revision)) = (
            &self.result_cache,
            &self.policy,
            &self.user,
            &self.role,
            before,
        ) else {
            return Ok(None);
        };
        let Some(plan) = pinned(cache, plan, self.ctx.state().config().target_partitions()) else {
            return Ok(None);
        };
        let Ok(bytes) = logical_plan_to_bytes_with_extension_codec(&plan, cache.codec.as_ref())
        else {
            return Ok(None);
        };
        let access = Access {
            epoch: self.access_epoch.clone(),
            at: self.access_epoch.load(Ordering::Acquire),
            provider: provider.clone(),
            revision: revision.to_owned(),
            user: user.clone(),
            role: role.clone(),
        };
        access.check()?;
        let mut h = Sha256::new();
        let mut add = |s: &[u8]| {
            h.update((s.len() as u64).to_le_bytes());
            h.update(s);
        };
        for part in [session.as_str(), user, role, revision, sql] {
            add(part.as_bytes());
        }
        let (db, schema) = self.current();
        add(db.as_bytes());
        add(schema.as_bytes());
        for layer in [
            &self.account_parameters,
            &self.user_parameters,
            &self.parameters,
        ] {
            add(&(layer.len() as u64).to_le_bytes());
            for (k, v) in layer {
                add(k.as_bytes());
                add(v.to_string().as_bytes());
            }
        }
        add(&access.at.to_le_bytes());
        add(&bytes);
        Ok(Some(Candidate {
            plan,
            cache: cache.clone(),
            key: h.finalize().into(),
            access,
        }))
    }
}
