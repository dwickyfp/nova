//! Effective maintenance policy (M4-002) against the catalog stack.
//!
//! The catalog content administrator (`lakespace_policy_admin`) writes and
//! attaches Polaris policies; LakeSpace resolves them as the maintenance
//! principal.
//! - Without policies, a table's own properties win over LakeSpace's defaults.
//! - A catalog policy is inherited; a namespace policy replaces it and a
//!   table policy replaces both (Polaris's override), and each setting
//!   reports where it came from.
//! - LakeSpace's floors: a tiny manifest target, a one-day orphan age and a
//!   location outside the table are adjusted, `delete` prefix mismatch
//!   becomes `error`, unsupported settings are noted.
//! - Content Polaris accepts but LakeSpace cannot trust (a string where a
//!   number belongs; Polaris checks the version but not field types)
//!   disables that maintenance with `LAKESPACE_INVALID_POLICY`;
//!   `enable: false` disables it.
//! - An unreadable policy source is an error, never a fallback.
//! - The resolved expiry options drive snapshot expiry.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored policy::`
//! after setting up `engine/catalog-stack/`.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use iceberg::spec::FormatVersion;
use iceberg::{Catalog, NamespaceIdent, TableCreation, TableIdent};
use lakespace_iceberg::{StorageProfiles, catalog};
use lakespace_iceberg_write::alter::set_properties;
use lakespace_iceberg_write::compaction::Sort;
use lakespace_iceberg_write::expire::expire_snapshots;
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::policy::{
    DATA_COMPACTION, EffectivePolicy, INVALID_POLICY, METADATA_COMPACTION, ORPHAN_FILE_REMOVAL,
    PrefixMismatch, SNAPSHOT_EXPIRY, SafetyFloors, Source, Strategy, resolve_policy,
};
use lakespace_iceberg_write::producer::Change;
use lakespace_iceberg_write::rest::RestCommitPort;
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::catalog_stack::{CatalogStack, MAINTENANCE, WRITER};
use lakespace_testkit::write_support::*;
use serde_json::json;

const LAKE: &str = "lake";
const POLICY_ADMIN: &str = "lakespace_policy_admin";
const DAY_MS: u64 = 86_400_000;

/// Polaris's policy API as the policy administrator.
struct Policies {
    http: reqwest::Client,
    base: String,
    token: String,
    ns: String,
    created: Vec<String>,
}

impl Policies {
    async fn connect(stack: &CatalogStack, ns: &str) -> Self {
        let cfg = stack.catalog_config(POLICY_ADMIN);
        let (id, secret) = cfg.credential.split_once(':').unwrap();
        let http = reqwest::Client::new();
        let tok: serde_json::Value = http
            .post(format!("{}/v1/oauth/tokens", cfg.uri))
            .form(&[
                ("grant_type", "client_credentials"),
                ("client_id", id),
                ("client_secret", secret),
                ("scope", "PRINCIPAL_ROLE:ALL"),
            ])
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        Self {
            http,
            base: format!("{}/polaris/v1/{}", cfg.uri, cfg.warehouse),
            token: tok["access_token"].as_str().unwrap().to_string(),
            ns: ns.to_string(),
            created: vec![],
        }
    }

    /// Creates policy `name` and attaches it to `target`.
    async fn attach(
        &mut self,
        name: &str,
        policy_type: &str,
        content: serde_json::Value,
        target: serde_json::Value,
    ) {
        let r = self
            .http
            .post(format!("{}/namespaces/{}/policies", self.base, self.ns))
            .bearer_auth(&self.token)
            .json(&json!({"name": name, "type": policy_type, "content": content.to_string()}))
            .send()
            .await
            .unwrap();
        assert!(r.status().is_success(), "create {name}: {}", r.status());
        self.created.push(name.to_string());
        let r = self
            .http
            .put(format!(
                "{}/namespaces/{}/policies/{name}/mappings",
                self.base, self.ns
            ))
            .bearer_auth(&self.token)
            .json(&json!({ "target": target }))
            .send()
            .await
            .unwrap();
        assert!(r.status().is_success(), "attach {name}: {}", r.status());
    }

    /// Drops catalog policies an earlier, failed run of this test left.
    async fn drop_leftovers(&self) {
        let body: serde_json::Value = self
            .http
            .get(format!("{}/applicable-policies", self.base))
            .bearer_auth(&self.token)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        for p in body["applicable-policies"].as_array().unwrap() {
            let name = p["name"].as_str().unwrap();
            if !name.starts_with("cat_compaction_") {
                continue;
            }
            let ns: Vec<&str> = p["namespace"]
                .as_array()
                .unwrap()
                .iter()
                .map(|n| n.as_str().unwrap())
                .collect();
            let r = self
                .http
                .delete(format!(
                    "{}/namespaces/{}/policies/{name}?detach-all=true",
                    self.base,
                    ns.join("\u{1f}")
                ))
                .bearer_auth(&self.token)
                .send()
                .await
                .unwrap();
            assert!(
                r.status().is_success(),
                "drop leftover {name}: {}",
                r.status()
            );
        }
    }

    async fn drop_all(&mut self) {
        for name in std::mem::take(&mut self.created) {
            let r = self
                .http
                .delete(format!(
                    "{}/namespaces/{}/policies/{name}?detach-all=true",
                    self.base, self.ns
                ))
                .bearer_auth(&self.token)
                .send()
                .await
                .unwrap();
            assert!(r.status().is_success(), "drop {name}: {}", r.status());
        }
    }
}

fn v(enable: bool, config: serde_json::Value) -> serde_json::Value {
    json!({"version": "2025-02-03", "enable": enable, "config": config})
}

fn polaris(policy: &str, inherited: bool) -> Source {
    Source::Polaris {
        policy: policy.into(),
        inherited,
    }
}

async fn coordinator(stack: &CatalogStack, store: &IntentStore, principal: &str) -> Coordinator {
    Coordinator {
        port: Arc::new(
            RestCommitPort::connect(&stack.catalog_config(principal))
                .await
                .unwrap(),
        ),
        store: store.clone(),
        profiles: StorageProfiles::new().with_profile(LAKE, stack.vended_profile(principal, None)),
        profile: LAKE.into(),
    }
}

async fn create(writer: &dyn Catalog, ns: &NamespaceIdent, name: &str) -> String {
    writer
        .create_table(
            ns,
            TableCreation::builder()
                .name(name.into())
                .schema(orders_schema())
                .format_version(FormatVersion::V2)
                .properties(HashMap::from([(
                    "format-version".to_string(),
                    "2".to_string(),
                )]))
                .build(),
        )
        .await
        .unwrap();
    format!("{}.{name}", ns.as_ref()[0])
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn polaris_policies_resolve_within_lakespace_floors() {
    let stack = CatalogStack::load();
    let writer = catalog::connect(&stack.catalog_config(WRITER))
        .await
        .unwrap();
    // A namespace of its own: catalog policies are attached only while
    // this test runs, and namespace policies stay inside it.
    let ns_name = format!("policy_{}", uuid::Uuid::now_v7().simple());
    let ns = NamespaceIdent::new(ns_name.clone());
    writer
        .create_namespace(&ns, Default::default())
        .await
        .unwrap();
    let store = IntentStore::postgres(&stack.engine_db_config())
        .await
        .unwrap();
    let w = coordinator(&stack, &store, WRITER).await;
    let m = coordinator(&stack, &store, MAINTENANCE).await;
    let port = RestCommitPort::connect(&stack.catalog_config(MAINTENANCE))
        .await
        .unwrap();
    let floors = SafetyFloors::default();
    let mut admin = Policies::connect(&stack, &ns_name).await;
    admin.drop_leftovers().await;
    let uniq = uuid::Uuid::now_v7().simple().to_string();
    let name = |n: &str| format!("{n}_{}", &uniq[uniq.len() - 8..]);

    let a = create(writer.as_ref(), &ns, "a").await;
    let b = create(writer.as_ref(), &ns, "b").await;
    let props: BTreeMap<String, String> = [
        ("write.target-file-size-bytes", "67108864"),
        ("history.expire.min-snapshots-to-keep", "3"),
    ]
    .iter()
    .map(|(k, v)| (k.to_string(), v.to_string()))
    .collect();
    set_properties(&w, &a, &props).await.unwrap();

    // 1. No policies: table properties, then LakeSpace's defaults.
    let p = resolve_policy(&m, &port, &a, &floors).await.unwrap();
    assert!(p.policies.is_empty() && p.notes.is_empty(), "{p:?}");
    let dc = &p.data_compaction;
    assert_eq!(dc.target_file_size.value, 64 << 20);
    assert!(matches!(
        dc.target_file_size.source,
        Source::TableProperty { .. }
    ));
    assert_eq!(p.snapshot_expiry.min_snapshots_to_keep.value, 3);
    assert_eq!(p.snapshot_expiry.max_snapshot_age_ms.value, 5 * DAY_MS);
    assert_eq!(
        p.snapshot_expiry.max_snapshot_age_ms.source,
        Source::LakeSpaceDefault
    );
    assert_eq!(p.orphan_removal.min_age_ms.value, 3 * DAY_MS);
    let table_location = w
        .load(&TableIdent::from_strs([ns_name.as_str(), "a"]).unwrap())
        .await
        .unwrap()
        .metadata()
        .location()
        .trim_end_matches('/')
        .to_string();
    assert_eq!(
        p.orphan_removal.locations.value,
        std::slice::from_ref(&table_location)
    );

    // 2. Inheritance and override.
    let cat = name("cat_compaction");
    admin
        .attach(
            &cat,
            DATA_COMPACTION,
            v(
                true,
                json!({"target_file_size_bytes": 134217728, "compaction_strategy": "sort",
                       "max-concurrent-file-group-rewrites": 4}),
            ),
            json!({"type": "catalog"}),
        )
        .await;
    let ns_expiry = name("ns_expiry");
    admin
        .attach(
            &ns_expiry,
            SNAPSHOT_EXPIRY,
            v(
                true,
                json!({"min_snapshot_to_keep": 5, "max_snapshot_age_days": 1,
                           "max_ref_age_days": 7}),
            ),
            json!({"type": "namespace", "path": [ns_name]}),
        )
        .await;
    let p = resolve_policy(&m, &port, &a, &floors).await.unwrap();
    let dc = &p.data_compaction;
    assert_eq!(
        (dc.target_file_size.value, &dc.target_file_size.source),
        (128 << 20, &polaris(&cat, true))
    );
    assert_eq!(dc.strategy.value, Strategy::Sort);
    let opts = p.compaction_options().unwrap();
    assert_eq!(opts.target_file_size, Some(128 << 20));
    assert!(matches!(opts.sort, Sort::TableOrder));
    let se = &p.snapshot_expiry;
    assert_eq!(
        (
            se.min_snapshots_to_keep.value,
            &se.min_snapshots_to_keep.source
        ),
        (5, &polaris(&ns_expiry, true))
    );
    assert_eq!(se.max_snapshot_age_ms.value, DAY_MS);
    assert!(
        p.notes
            .iter()
            .any(|n| n.contains("max-concurrent-file-group-rewrites"))
    );
    assert!(
        p.notes
            .iter()
            .any(|n| n.contains("max_ref_age_days 7 is not applied"))
    );

    let t_expiry = name("t_expiry");
    admin
        .attach(
            &t_expiry,
            SNAPSHOT_EXPIRY,
            v(true, json!({"min_snapshot_to_keep": 10})),
            json!({"type": "table-like", "path": [ns_name, "a"]}),
        )
        .await;
    let p = resolve_policy(&m, &port, &a, &floors).await.unwrap();
    let se = &p.snapshot_expiry;
    assert_eq!(
        (
            se.min_snapshots_to_keep.value,
            &se.min_snapshots_to_keep.source
        ),
        (10, &polaris(&t_expiry, false))
    );
    // The table policy replaces the namespace one whole: its age is the default.
    assert_eq!(se.max_snapshot_age_ms.value, 5 * DAY_MS);
    // Table b still inherits the namespace policy.
    let pb = resolve_policy(&m, &port, &b, &floors).await.unwrap();
    assert_eq!(pb.snapshot_expiry.min_snapshots_to_keep.value, 5);

    // 3. LakeSpace's floors.
    admin
        .attach(
            &name("t_manifests"),
            METADATA_COMPACTION,
            v(true, json!({"target_file_size_bytes": 1024})),
            json!({"type": "table-like", "path": [ns_name, "a"]}),
        )
        .await;
    admin
        .attach(
            &name("t_orphans"),
            ORPHAN_FILE_REMOVAL,
            json!({"version": "2025-02-03", "enable": true, "max_orphan_file_age_in_days": 1,
                   "locations": [format!("{table_location}/data"), "s3://elsewhere/x"],
                   "config": {"prefix_mismatch_mode": "delete"}}),
            json!({"type": "table-like", "path": [ns_name, "a"]}),
        )
        .await;
    let p = resolve_policy(&m, &port, &a, &floors).await.unwrap();
    let mc = &p.metadata_compaction;
    assert_eq!(mc.target_manifest_size.value, 1 << 20);
    assert!(matches!(
        mc.target_manifest_size.source,
        Source::LakeSpaceFloor { .. }
    ));
    let or = &p.orphan_removal;
    assert_eq!(or.min_age_ms.value, 3 * DAY_MS);
    assert!(matches!(
        or.min_age_ms.source,
        Source::LakeSpaceFloor { .. }
    ));
    assert_eq!(or.locations.value, [format!("{table_location}/data")]);
    assert_eq!(or.prefix_mismatch.value, PrefixMismatch::Error);
    assert_eq!(
        p.orphan_options().unwrap().grace.as_millis() as u64,
        3 * DAY_MS
    );
    for want in [
        "outside LakeSpace's bounds",
        "s3://elsewhere/x is outside",
        "delete is not allowed",
    ] {
        assert!(
            p.notes.iter().any(|n| n.contains(want)),
            "{want}: {:?}",
            p.notes
        );
    }

    // 4. Content LakeSpace refuses, and a disabled type (table b).
    admin
        .attach(
            &name("b_expiry"),
            SNAPSHOT_EXPIRY,
            v(true, json!({"min_snapshot_to_keep": "x"})),
            json!({"type": "table-like", "path": [ns_name, "b"]}),
        )
        .await;
    admin
        .attach(
            &name("b_compaction"),
            DATA_COMPACTION,
            v(true, json!({"target_file_size_bytes": "big"})),
            json!({"type": "table-like", "path": [ns_name, "b"]}),
        )
        .await;
    admin
        .attach(
            &name("b_orphans"),
            ORPHAN_FILE_REMOVAL,
            json!({"version": "2025-02-03", "enable": false}),
            json!({"type": "table-like", "path": [ns_name, "b"]}),
        )
        .await;
    let pb: EffectivePolicy = resolve_policy(&m, &port, &b, &floors).await.unwrap();
    assert!(!pb.snapshot_expiry.enabled.value && pb.expire_options(0).is_none());
    assert!(!pb.data_compaction.enabled.value && pb.compaction_options().is_none());
    assert!(!pb.orphan_removal.enabled.value && pb.orphan_options().is_none());
    // The catalog's manifest default still applies.
    assert!(pb.manifest_options().is_some());
    let refusals: Vec<&String> = pb
        .notes
        .iter()
        .filter(|n| n.starts_with(INVALID_POLICY))
        .collect();
    assert_eq!(refusals.len(), 2, "{:?}", pb.notes);
    assert!(
        refusals
            .iter()
            .any(|n| n.contains("min_snapshot_to_keep is \"x\""))
    );
    assert!(
        refusals
            .iter()
            .any(|n| n.contains("target_file_size_bytes is \"big\""))
    );

    // 5. An unreadable source fails: no fallback to defaults.
    let e = resolve_policy(&m, &port, &format!("{ns_name}.missing"), &floors)
        .await
        .unwrap_err();
    assert!(!e.to_string().is_empty());

    // 6. The resolved expiry drives snapshot expiry: keep 10 of 12.
    for i in 0..12 {
        let mut txn = w.begin(&a, "append").await.unwrap();
        let files = w
            .write_local(&txn, "a", false, vec![orders(i * 10..(i + 1) * 10)])
            .await
            .unwrap();
        let r = w
            .commit(
                &mut txn,
                Change {
                    added_data: files,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(r.state, TxnState::Done);
    }
    let p = resolve_policy(&m, &port, &a, &floors).await.unwrap();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    // Ten days on, every snapshot is past the five-day age.
    let opts = p.expire_options(now + 10 * DAY_MS as i64).unwrap();
    let r = expire_snapshots(&m, &store.snapshot_pins().unwrap(), &a, &opts)
        .await
        .unwrap();
    assert_eq!(r.expired.len(), 2, "{r:?}");

    admin.drop_all().await;
    std::fs::write(
        lakespace_testkit::cluster::evidence_dir().join("policy.json"),
        serde_json::to_string_pretty(&json!({
            "gate": "M4-002: Polaris maintenance policies resolved within LakeSpace's floors",
            "table_a": serde_json::to_value(&p).unwrap(),
            "table_b": serde_json::to_value(&pb).unwrap(),
        }))
        .unwrap(),
    )
    .unwrap();
}
