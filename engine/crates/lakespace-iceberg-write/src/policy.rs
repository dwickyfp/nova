//! Effective maintenance policy (M4-002).
//!
//! [`resolve_policy`] decides how maintenance may run on one table:
//!
//! 1. Polaris policies: the table's applicable `system.data-compaction`,
//!    `system.metadata-compaction`, `system.snapshot-expiry` and
//!    `system.orphan-file-removal` policies. Polaris resolves inheritance
//!    (catalog, then namespace, then table, the nearest attachment of a
//!    type replacing the others) and returns one policy per type.
//! 2. Otherwise the table's own Iceberg properties
//!    (`write.target-file-size-bytes`, `commit.manifest.target-size-bytes`,
//!    `history.expire.*`).
//! 3. Otherwise LakeSpace's defaults.
//!
//! LakeSpace then applies its own, stricter constraints, which no policy or
//! property can weaken:
//! - Polaris checks a policy's content version but not its fields' types
//!   or ranges (Polaris 1.9 stores `"min_snapshot_to_keep": "x"`), so LakeSpace
//!   validates the content itself. Content that is not valid JSON, has
//!   another version than `2025-02-03`, or a field of the wrong type or
//!   range disables that kind of maintenance on the table (fail closed),
//!   with the reason.
//! - Values below a safety floor are raised to it: at least one snapshot is
//!   kept, snapshots are kept for at least the minimum age, orphan files
//!   must be older than the orphan floor, and file and manifest target
//!   sizes stay within bounds.
//! - Orphan removal only ever looks under the table's own location; a policy
//!   location outside it is dropped, and the `delete` prefix-mismatch mode
//!   (deleting files whose scheme or authority differ) becomes `error`.
//! - Settings LakeSpace does not implement (reference expiry, concurrent group
//!   rewrites) are reported as not applied rather than silently ignored.
//!
//! Every setting carries where its value came from, and every adjustment is
//! a note on the result. A failure to read the policies is an error: the
//! caller must not fall back to defaults.

use std::collections::HashMap;
use std::fmt;
use std::time::Duration;

use iceberg::table::Table;
use iceberg::{Error, ErrorKind, Result, TableIdent};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::compaction::{CompactionOptions, Sort};
use crate::expire::ExpireOptions;
use crate::manifests::{ManifestOptions, TARGET_SIZE_PROPERTY};
use crate::orphan::OrphanOptions;
use crate::txn::{Coordinator, parse_ident};

pub const DATA_COMPACTION: &str = "system.data-compaction";
pub const METADATA_COMPACTION: &str = "system.metadata-compaction";
pub const SNAPSHOT_EXPIRY: &str = "system.snapshot-expiry";
pub const ORPHAN_FILE_REMOVAL: &str = "system.orphan-file-removal";
/// The policy content version LakeSpace understands.
pub const POLICY_VERSION: &str = "2025-02-03";
/// Error code of a policy LakeSpace refuses.
pub const INVALID_POLICY: &str = "LAKESPACE_INVALID_POLICY";

const TARGET_FILE_SIZE: &str = "write.target-file-size-bytes";
const MIN_SNAPSHOTS: &str = "history.expire.min-snapshots-to-keep";
const MAX_SNAPSHOT_AGE: &str = "history.expire.max-snapshot-age-ms";
const DAY_MS: u64 = 86_400_000;

/// One policy Polaris applies to a table.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppliedPolicy {
    pub name: String,
    #[serde(rename = "policy-type")]
    pub policy_type: String,
    /// The content as stored (a JSON document in a string).
    pub content: String,
    #[serde(default)]
    pub version: i64,
    /// Attached to an ancestor (namespace or catalog), not the table.
    #[serde(default)]
    pub inherited: bool,
    /// The namespace the policy is defined in.
    #[serde(default)]
    pub namespace: Vec<String>,
}

/// Where a table's applicable policies come from.
#[async_trait::async_trait]
pub trait PolicySource: Send + Sync {
    async fn applicable_policies(&self, table: &TableIdent) -> Result<Vec<AppliedPolicy>>;
}

/// LakeSpace's floors and bounds. Policies and properties cannot go below them.
#[derive(Debug, Clone)]
pub struct SafetyFloors {
    pub min_snapshots_to_keep: usize,
    pub min_snapshot_age: Duration,
    pub min_orphan_age: Duration,
    pub min_target_file_size: u64,
    pub max_target_file_size: u64,
    pub min_manifest_target: u64,
    pub max_manifest_target: u64,
}

impl Default for SafetyFloors {
    fn default() -> Self {
        Self {
            min_snapshots_to_keep: 1,
            min_snapshot_age: Duration::from_secs(60 * 60),
            // The orphan sweep's own default grace.
            min_orphan_age: Duration::from_secs(3 * 24 * 60 * 60),
            min_target_file_size: 8 << 20,
            max_target_file_size: 2 << 30,
            min_manifest_target: 1 << 20,
            max_manifest_target: 64 << 20,
        }
    }
}

/// Where a setting's value came from.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Source {
    LakeSpaceDefault,
    TableProperty {
        key: String,
    },
    Polaris {
        policy: String,
        inherited: bool,
    },
    /// Raised or lowered to LakeSpace's bound from `requested`.
    LakeSpaceFloor {
        requested: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Setting<T> {
    pub value: T,
    pub source: Source,
}

impl<T> Setting<T> {
    fn default_(value: T) -> Self {
        Self {
            value,
            source: Source::LakeSpaceDefault,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Strategy {
    BinPack,
    Sort,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrefixMismatch {
    Error,
    Ignore,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DataCompaction {
    pub enabled: Setting<bool>,
    pub target_file_size: Setting<u64>,
    pub strategy: Setting<Strategy>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MetadataCompaction {
    pub enabled: Setting<bool>,
    pub target_manifest_size: Setting<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SnapshotExpiry {
    pub enabled: Setting<bool>,
    pub min_snapshots_to_keep: Setting<usize>,
    pub max_snapshot_age_ms: Setting<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OrphanRemoval {
    pub enabled: Setting<bool>,
    pub min_age_ms: Setting<u64>,
    /// Locations to sweep: the table's location, or policy locations inside it.
    pub locations: Setting<Vec<String>>,
    pub prefix_mismatch: Setting<PrefixMismatch>,
}

/// How maintenance may run on one table.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EffectivePolicy {
    pub table: String,
    /// The Polaris policies considered: (name, type, version).
    pub policies: Vec<(String, String, i64)>,
    pub data_compaction: DataCompaction,
    pub metadata_compaction: MetadataCompaction,
    pub snapshot_expiry: SnapshotExpiry,
    pub orphan_removal: OrphanRemoval,
    /// Every adjustment and refusal, in order.
    pub notes: Vec<String>,
}

impl EffectivePolicy {
    /// Compaction options, or `None` when compaction is disabled.
    pub fn compaction_options(&self) -> Option<CompactionOptions> {
        let d = &self.data_compaction;
        d.enabled.value.then(|| CompactionOptions {
            target_file_size: Some(d.target_file_size.value),
            sort: match d.strategy.value {
                Strategy::BinPack => Sort::None,
                Strategy::Sort => Sort::TableOrder,
            },
            ..Default::default()
        })
    }

    pub fn manifest_options(&self) -> Option<ManifestOptions> {
        let m = &self.metadata_compaction;
        m.enabled.value.then(|| ManifestOptions {
            target_bytes: Some(m.target_manifest_size.value),
            ..Default::default()
        })
    }

    /// Expiry options as of `now_ms`.
    pub fn expire_options(&self, now_ms: i64) -> Option<ExpireOptions> {
        let e = &self.snapshot_expiry;
        e.enabled.value.then(|| ExpireOptions {
            older_than_ms: Some(now_ms - e.max_snapshot_age_ms.value as i64),
            retain_last: Some(e.min_snapshots_to_keep.value),
            ..Default::default()
        })
    }

    pub fn orphan_options(&self) -> Option<OrphanOptions> {
        let o = &self.orphan_removal;
        o.enabled.value.then(|| OrphanOptions {
            grace: Duration::from_millis(o.min_age_ms.value),
            ..Default::default()
        })
    }
}

/// A policy content field that is invalid.
#[derive(Debug)]
struct Invalid(String);

impl fmt::Display for Invalid {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// The parsed content of one policy: `enable` and its config fields.
struct Content {
    enable: bool,
    fields: Map<String, Value>,
}

/// Parses and checks the common part of a policy's content. Fields of the
/// type are returned flat (`config` merged in, top level first).
fn content(p: &AppliedPolicy) -> std::result::Result<Content, Invalid> {
    let v: Value = serde_json::from_str(&p.content)
        .map_err(|e| Invalid(format!("content is not JSON: {e}")))?;
    let Value::Object(mut top) = v else {
        return Err(Invalid("content is not a JSON object".into()));
    };
    match top.remove("version") {
        Some(Value::String(s)) if s == POLICY_VERSION => {}
        Some(other) => {
            return Err(Invalid(format!(
                "content version {other} is not {POLICY_VERSION}"
            )));
        }
        None => return Err(Invalid("content has no version".into())),
    }
    let enable = match top.remove("enable") {
        Some(Value::Bool(b)) => b,
        Some(other) => return Err(Invalid(format!("enable is {other}, not a boolean"))),
        None => return Err(Invalid("content has no enable".into())),
    };
    let mut fields = Map::new();
    match top.remove("config") {
        None | Some(Value::Null) => {}
        Some(Value::Object(c)) => fields.extend(c),
        Some(other) => return Err(Invalid(format!("config is {other}, not an object"))),
    }
    fields.extend(top);
    Ok(Content { enable, fields })
}

fn positive(fields: &Map<String, Value>, key: &str) -> std::result::Result<Option<u64>, Invalid> {
    match fields.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_u64()
            .filter(|n| *n > 0)
            .map(Some)
            .ok_or_else(|| Invalid(format!("{key} is {v}, not a positive integer"))),
    }
}

fn prop<T: std::str::FromStr>(t: &Table, key: &str) -> Result<Option<T>> {
    match t.metadata().properties().get(key) {
        None => Ok(None),
        Some(v) => v.parse().map(Some).map_err(|_| {
            Error::new(
                ErrorKind::DataInvalid,
                format!("table property {key} is not valid: {v}"),
            )
        }),
    }
}

/// Raises or lowers `s` into `[lo, hi]`, noting the change.
fn bound(s: &mut Setting<u64>, lo: u64, hi: u64, what: &str, notes: &mut Vec<String>) {
    let v = s.value;
    let clamped = v.clamp(lo, hi);
    if clamped != v {
        notes.push(format!(
            "{what} {v} is outside LakeSpace's bounds [{lo}, {hi}]; using {clamped}"
        ));
        s.value = clamped;
        s.source = Source::LakeSpaceFloor {
            requested: v.to_string(),
        };
    }
}

fn polaris(p: &AppliedPolicy) -> Source {
    Source::Polaris {
        policy: p.name.clone(),
        inherited: p.inherited,
    }
}

fn refuse(p: &AppliedPolicy, why: impl fmt::Display, notes: &mut Vec<String>) -> Setting<bool> {
    notes.push(format!(
        "{INVALID_POLICY}: policy {} ({}) is refused, so this maintenance is disabled: {why}",
        p.name, p.policy_type
    ));
    Setting {
        value: false,
        source: polaris(p),
    }
}

/// Resolves the effective policy of `t` from `policies` (its applicable
/// Polaris policies).
pub fn effective_policy(
    table: &str,
    t: &Table,
    policies: &[AppliedPolicy],
    floors: &SafetyFloors,
) -> Result<EffectivePolicy> {
    let mut notes = Vec::new();
    let mut by_type: HashMap<&str, &AppliedPolicy> = HashMap::new();
    for p in policies {
        if ![
            DATA_COMPACTION,
            METADATA_COMPACTION,
            SNAPSHOT_EXPIRY,
            ORPHAN_FILE_REMOVAL,
        ]
        .contains(&p.policy_type.as_str())
        {
            notes.push(format!(
                "policy {} of type {} is not a maintenance policy; not applied",
                p.name, p.policy_type
            ));
            continue;
        }
        if by_type.insert(p.policy_type.as_str(), p).is_some() {
            // Polaris returns one inheritable policy per type; two mean
            // the resolution is ambiguous.
            return Err(Error::new(
                ErrorKind::DataInvalid,
                format!(
                    "{INVALID_POLICY}: more than one {} policy applies to {table}",
                    p.policy_type
                ),
            ));
        }
    }
    let location = t.metadata().location().trim_end_matches('/').to_string();

    // Data compaction.
    let mut dc = DataCompaction {
        enabled: Setting::default_(true),
        target_file_size: match prop::<u64>(t, TARGET_FILE_SIZE)? {
            Some(v) => Setting {
                value: v,
                source: Source::TableProperty {
                    key: TARGET_FILE_SIZE.into(),
                },
            },
            None => Setting::default_(
                crate::files::WriteOptions::from_table(t.metadata())?.target_file_size as u64,
            ),
        },
        strategy: Setting::default_(Strategy::BinPack),
    };
    if let Some(p) = by_type.get(DATA_COMPACTION) {
        match content(p).and_then(|c| {
            let size = positive(&c.fields, "target_file_size_bytes")?;
            let strategy = match c.fields.get("compaction_strategy") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) if s == "bin-pack" => Some(Strategy::BinPack),
                Some(Value::String(s)) if s == "sort" => Some(Strategy::Sort),
                Some(v) => {
                    return Err(Invalid(format!(
                        "compaction_strategy is {v}, not bin-pack or sort"
                    )));
                }
            };
            let concurrent = positive(&c.fields, "max-concurrent-file-group-rewrites")?;
            Ok((c.enable, size, strategy, concurrent))
        }) {
            Ok((enable, size, strategy, concurrent)) => {
                dc.enabled = Setting {
                    value: enable,
                    source: polaris(p),
                };
                if let Some(v) = size {
                    dc.target_file_size = Setting {
                        value: v,
                        source: polaris(p),
                    };
                }
                if let Some(s) = strategy {
                    dc.strategy = Setting {
                        value: s,
                        source: polaris(p),
                    };
                }
                if let Some(n) = concurrent {
                    notes.push(format!(
                        "max-concurrent-file-group-rewrites {n} is not applied: \
                         LakeSpace rewrites one group at a time per job"
                    ));
                }
            }
            Err(e) => dc.enabled = refuse(p, e, &mut notes),
        }
    }
    bound(
        &mut dc.target_file_size,
        floors.min_target_file_size,
        floors.max_target_file_size,
        "target file size",
        &mut notes,
    );

    // Metadata (manifest) compaction.
    let mut mc = MetadataCompaction {
        enabled: Setting::default_(true),
        target_manifest_size: match prop::<u64>(t, TARGET_SIZE_PROPERTY)? {
            Some(v) => Setting {
                value: v,
                source: Source::TableProperty {
                    key: TARGET_SIZE_PROPERTY.into(),
                },
            },
            None => Setting::default_(crate::manifests::DEFAULT_TARGET_SIZE),
        },
    };
    if let Some(p) = by_type.get(METADATA_COMPACTION) {
        match content(p)
            .and_then(|c| Ok((c.enable, positive(&c.fields, "target_file_size_bytes")?)))
        {
            Ok((enable, size)) => {
                mc.enabled = Setting {
                    value: enable,
                    source: polaris(p),
                };
                if let Some(v) = size {
                    mc.target_manifest_size = Setting {
                        value: v,
                        source: polaris(p),
                    };
                }
            }
            Err(e) => mc.enabled = refuse(p, e, &mut notes),
        }
    }
    bound(
        &mut mc.target_manifest_size,
        floors.min_manifest_target,
        floors.max_manifest_target,
        "manifest target size",
        &mut notes,
    );

    // Snapshot expiry.
    let mut se = SnapshotExpiry {
        enabled: Setting::default_(true),
        min_snapshots_to_keep: match prop::<usize>(t, MIN_SNAPSHOTS)? {
            Some(v) => Setting {
                value: v,
                source: Source::TableProperty {
                    key: MIN_SNAPSHOTS.into(),
                },
            },
            None => Setting::default_(1),
        },
        max_snapshot_age_ms: match prop::<u64>(t, MAX_SNAPSHOT_AGE)? {
            Some(v) => Setting {
                value: v,
                source: Source::TableProperty {
                    key: MAX_SNAPSHOT_AGE.into(),
                },
            },
            None => Setting::default_(5 * DAY_MS),
        },
    };
    if let Some(p) = by_type.get(SNAPSHOT_EXPIRY) {
        match content(p).and_then(|c| {
            Ok((
                c.enable,
                positive(&c.fields, "min_snapshot_to_keep")?,
                positive(&c.fields, "max_snapshot_age_days")?,
                positive(&c.fields, "max_ref_age_days")?,
            ))
        }) {
            Ok((enable, keep, age_days, ref_days)) => {
                se.enabled = Setting {
                    value: enable,
                    source: polaris(p),
                };
                if let Some(k) = keep {
                    se.min_snapshots_to_keep = Setting {
                        value: k as usize,
                        source: polaris(p),
                    };
                }
                if let Some(d) = age_days {
                    se.max_snapshot_age_ms = Setting {
                        value: d.saturating_mul(DAY_MS),
                        source: polaris(p),
                    };
                }
                if let Some(d) = ref_days {
                    notes.push(format!(
                        "max_ref_age_days {d} is not applied: LakeSpace expires snapshots, \
                         not branches or tags"
                    ));
                }
            }
            Err(e) => se.enabled = refuse(p, e, &mut notes),
        }
    }
    if se.min_snapshots_to_keep.value < floors.min_snapshots_to_keep {
        notes.push(format!(
            "min snapshots to keep {} is below LakeSpace's floor; using {}",
            se.min_snapshots_to_keep.value, floors.min_snapshots_to_keep
        ));
        se.min_snapshots_to_keep = Setting {
            value: floors.min_snapshots_to_keep,
            source: Source::LakeSpaceFloor {
                requested: se.min_snapshots_to_keep.value.to_string(),
            },
        };
    }
    bound(
        &mut se.max_snapshot_age_ms,
        floors.min_snapshot_age.as_millis() as u64,
        u64::MAX,
        "max snapshot age (ms)",
        &mut notes,
    );

    // Orphan file removal.
    let mut or = OrphanRemoval {
        enabled: Setting::default_(true),
        min_age_ms: Setting::default_(OrphanOptions::default().grace.as_millis() as u64),
        locations: Setting::default_(vec![location.clone()]),
        prefix_mismatch: Setting::default_(PrefixMismatch::Error),
    };
    if let Some(p) = by_type.get(ORPHAN_FILE_REMOVAL) {
        let parsed = content(p).and_then(|c| {
            let age = positive(&c.fields, "max_orphan_file_age_in_days")?;
            let locations = match c.fields.get("locations") {
                None | Some(Value::Null) => None,
                Some(Value::Array(a)) => Some(
                    a.iter()
                        .map(|l| {
                            l.as_str()
                                .map(|s| s.trim_end_matches('/').to_string())
                                .ok_or_else(|| Invalid(format!("location {l} is not a string")))
                        })
                        .collect::<std::result::Result<Vec<_>, _>>()?,
                ),
                Some(v) => return Err(Invalid(format!("locations is {v}, not a list"))),
            };
            let mode = match c.fields.get("prefix_mismatch_mode") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) => Some(s.to_ascii_lowercase()),
                Some(v) => return Err(Invalid(format!("prefix_mismatch_mode is {v}"))),
            };
            if let Some(m) = &mode
                && !["error", "ignore", "delete"].contains(&m.as_str())
            {
                return Err(Invalid(format!(
                    "prefix_mismatch_mode {m} is not error, ignore or delete"
                )));
            }
            Ok((c.enable, age, locations, mode))
        });
        match parsed {
            Ok((enable, age, locations, mode)) => {
                or.enabled = Setting {
                    value: enable,
                    source: polaris(p),
                };
                if let Some(d) = age {
                    or.min_age_ms = Setting {
                        value: d.saturating_mul(DAY_MS),
                        source: polaris(p),
                    };
                }
                if let Some(ls) = locations {
                    let inside =
                        |l: &String| *l == location || l.starts_with(&format!("{location}/"));
                    for l in ls.iter().filter(|l| !inside(l)) {
                        notes.push(format!(
                            "orphan location {l} is outside the table location; it is not swept"
                        ));
                    }
                    let kept: Vec<String> = ls.into_iter().filter(inside).collect();
                    or.locations = if kept.is_empty() {
                        Setting {
                            value: vec![location.clone()],
                            source: Source::LakeSpaceFloor {
                                requested: "no location inside the table".into(),
                            },
                        }
                    } else {
                        Setting {
                            value: kept,
                            source: polaris(p),
                        }
                    };
                }
                match mode.as_deref() {
                    Some("ignore") => {
                        or.prefix_mismatch = Setting {
                            value: PrefixMismatch::Ignore,
                            source: polaris(p),
                        }
                    }
                    Some("delete") => {
                        notes.push(
                            "prefix_mismatch_mode delete is not allowed: files whose scheme or \
                             authority differ are never deleted; using error"
                                .into(),
                        );
                        or.prefix_mismatch = Setting {
                            value: PrefixMismatch::Error,
                            source: Source::LakeSpaceFloor {
                                requested: "delete".into(),
                            },
                        };
                    }
                    Some(_) => {
                        or.prefix_mismatch = Setting {
                            value: PrefixMismatch::Error,
                            source: polaris(p),
                        }
                    }
                    None => {}
                }
            }
            Err(e) => or.enabled = refuse(p, e, &mut notes),
        }
    }
    bound(
        &mut or.min_age_ms,
        floors.min_orphan_age.as_millis() as u64,
        u64::MAX,
        "orphan file age (ms)",
        &mut notes,
    );

    Ok(EffectivePolicy {
        table: table.to_string(),
        policies: policies
            .iter()
            .map(|p| (p.name.clone(), p.policy_type.clone(), p.version))
            .collect(),
        data_compaction: dc,
        metadata_compaction: mc,
        snapshot_expiry: se,
        orphan_removal: or,
        notes,
    })
}

/// Reads `table`'s applicable Polaris policies and resolves its effective
/// maintenance policy. Fails when the policies cannot be read.
pub async fn resolve_policy(
    c: &Coordinator,
    source: &dyn PolicySource,
    table: &str,
    floors: &SafetyFloors,
) -> Result<EffectivePolicy> {
    let ident = parse_ident(table)?;
    let t = c.load(&ident).await?;
    let policies = source.applicable_policies(&ident).await?;
    effective_policy(table, &t, &policies, floors)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy(content: Value) -> AppliedPolicy {
        AppliedPolicy {
            name: "p".into(),
            policy_type: SNAPSHOT_EXPIRY.into(),
            content: content.to_string(),
            version: 0,
            inherited: false,
            namespace: vec![],
        }
    }

    #[test]
    fn content_is_checked() {
        let ok = content(&policy(serde_json::json!({
            "version": POLICY_VERSION, "enable": true,
            "config": {"min_snapshot_to_keep": 2}, "locations": ["s3://b/t"]
        })))
        .unwrap();
        assert!(ok.enable);
        assert_eq!(
            positive(&ok.fields, "min_snapshot_to_keep").unwrap(),
            Some(2)
        );
        assert!(ok.fields.contains_key("locations"));
        for (bad, why) in [
            (serde_json::json!({"enable": true}), "no version"),
            (
                serde_json::json!({"version": "2024-01-01", "enable": true}),
                "is not 2025-02-03",
            ),
            (serde_json::json!({"version": POLICY_VERSION}), "no enable"),
            (
                serde_json::json!({"version": POLICY_VERSION, "enable": "yes"}),
                "not a boolean",
            ),
            (
                serde_json::json!({"version": POLICY_VERSION, "enable": true, "config": 3}),
                "not an object",
            ),
            (serde_json::json!([1]), "not a JSON object"),
        ] {
            let e = content(&policy(bad)).err().unwrap().to_string();
            assert!(e.contains(why), "{e}");
        }
        let mut p = policy(Value::Null);
        p.content = "{".into();
        assert!(content(&p).err().unwrap().to_string().contains("not JSON"));
    }

    #[test]
    fn positive_numbers_only() {
        let f: Map<String, Value> =
            serde_json::from_value(serde_json::json!({"a": 0, "b": -1, "c": "1", "d": 1.5}))
                .unwrap();
        for k in ["a", "b", "c", "d"] {
            assert!(positive(&f, k).is_err(), "{k}");
        }
        assert_eq!(positive(&f, "missing").unwrap(), None);
    }

    #[test]
    fn bounds_note_the_change() {
        let mut notes = vec![];
        let mut s = Setting::default_(5_u64);
        bound(&mut s, 10, 20, "x", &mut notes);
        assert_eq!(s.value, 10);
        assert_eq!(
            s.source,
            Source::LakeSpaceFloor {
                requested: "5".into()
            }
        );
        let mut s = Setting::default_(15_u64);
        bound(&mut s, 10, 20, "x", &mut notes);
        assert_eq!((s.value, s.source), (15, Source::LakeSpaceDefault));
        assert_eq!(notes.len(), 1);
    }
}
