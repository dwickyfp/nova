//! The shared identity assertion vectors (IDENTITY_ASSERTION.md), signed by
//! the Python signer in `backend/` and verified here: every case, in order,
//! with one replay cache, gets the expected result and audit reason.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;

use datafusion::common::TableReference;
use lakespace_gateway::assertion::{
    AssertionVerifier, Delegation, ImpersonationGrants, Kind, PrincipalRecord, PrincipalStore,
};
use lakespace_sql::error::Result as LakeSpaceResult;
use lakespace_sql::plan::policy::{PolicyProvider, TablePolicy};
use serde_json::Value;

fn vectors() -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../backend/tests/fixtures/identity_assertion/vectors.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

struct Principals(BTreeMap<String, PrincipalRecord>);

impl PrincipalStore for Principals {
    fn principal(&self, name: &str) -> Option<PrincipalRecord> {
        self.0.get(name).cloned()
    }
}

/// Role grants by user.
#[derive(Debug)]
struct Grants(BTreeMap<String, Vec<String>>);

/// The users each role may act as, as the policy store holds them.
struct Impersonations(BTreeMap<String, Vec<String>>);

impl ImpersonationGrants for Impersonations {
    fn may_impersonate(&self, role: &str, user: &str) -> Option<bool> {
        Some(
            self.0
                .get(role)
                .is_some_and(|u| u.iter().any(|g| g == user)),
        )
    }
}

impl PolicyProvider for Grants {
    fn table_policy(&self, _: &TableReference, _: &str) -> LakeSpaceResult<TablePolicy> {
        Ok(TablePolicy::default())
    }

    fn may_activate(&self, user: &str, role: &str) -> LakeSpaceResult<bool> {
        Ok(self
            .0
            .get(user)
            .is_some_and(|r| r.iter().any(|g| g == role)))
    }

    fn revision(&self) -> LakeSpaceResult<String> {
        Ok("vectors".into())
    }
}

fn names(v: &Value) -> BTreeMap<String, Vec<String>> {
    v.as_object()
        .unwrap()
        .iter()
        .map(|(k, list)| {
            (
                k.clone(),
                list.as_array()
                    .unwrap()
                    .iter()
                    .map(|r| r.as_str().unwrap().to_owned())
                    .collect(),
            )
        })
        .collect()
}

fn verifier(v: &Value) -> AssertionVerifier {
    let keys: BTreeMap<String, String> = v["public_keys"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(k, key)| (k.clone(), key.as_str().unwrap().to_owned()))
        .collect();
    let principals = v["users"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(name, u)| {
            (
                name.clone(),
                PrincipalRecord {
                    enabled: u["enabled"].as_bool().unwrap(),
                    kind: match u["kind"].as_str().unwrap() {
                        "service" => Kind::Service,
                        _ => Kind::User,
                    },
                    purposes: u["purposes"]
                        .as_array()
                        .map(|p| p.iter().map(|x| x.as_str().unwrap().to_owned()).collect())
                        .unwrap_or_default(),
                },
            )
        })
        .collect();
    AssertionVerifier::new(
        &keys,
        v["gateway_started_at"].as_u64().unwrap(),
        Arc::new(Principals(principals)),
        Arc::new(Grants(names(&v["role_grants"]))),
        Arc::new(Impersonations(names(&v["impersonation_grants"]))),
    )
    .unwrap()
}

#[test]
fn every_shared_vector_gets_its_result_and_reason() {
    let v = vectors();
    let verifier = verifier(&v);
    let now = v["verify_at"].as_u64().unwrap();
    let cases = v["cases"].as_array().unwrap();
    assert!(cases.len() >= 20, "the vector set is complete");
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let got = verifier.verify(case["token"].as_str().unwrap(), now);
        match case["expect"].as_str().unwrap() {
            "ok" => {
                let id = got.unwrap_or_else(|(r, _)| panic!("{name}: refused {}", r.as_str()));
                assert!(!id.principal.role.is_empty(), "{name}");
            }
            _ => {
                let (reason, context) = got.err().unwrap_or_else(|| panic!("{name}: accepted"));
                assert_eq!(Some(reason.as_str()), case["reason"].as_str(), "{name}");
                // Past the header, the audit record can name the key.
                if reason.as_str() != "bad_header" {
                    assert!(context.kid.is_some(), "{name}");
                }
            }
        }
    }
}

#[test]
fn the_verified_identity_is_the_signed_one() {
    let v = vectors();
    let checker = verifier(&v);
    let now = v["verify_at"].as_u64().unwrap();
    let token = |name: &str| {
        v["cases"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["name"] == name)
            .unwrap()["token"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let user = checker.verify(&token("valid_user"), now).unwrap();
    assert_eq!(
        (user.principal.user.as_str(), user.principal.role.as_str()),
        ("alice", "ANALYST")
    );
    assert_eq!(
        (user.kind, user.scv, user.sid.as_str()),
        (Kind::User, 3, "session-1")
    );
    assert_eq!((user.purpose, user.delegation), (None, None));
    // The task worker's session runs as the task's owner under the owner's
    // role, and names the service and the task.
    let service = checker.verify(&token("valid_service"), now).unwrap();
    assert_eq!(
        (
            service.principal.user.as_str(),
            service.principal.role.as_str()
        ),
        ("alice", "ANALYST")
    );
    assert_eq!(service.kind, Kind::Service);
    assert_eq!(
        service.purpose.as_deref(),
        Some("task_worker_impersonation")
    );
    assert_eq!(
        service.delegation,
        Some(Delegation {
            service: "task_worker".into(),
            service_role: "TASK_ROLE".into(),
            work_ref: "task:7".into(),
            sandbox_database: None,
            stream_trigger_check: false,
        })
    );

    // The scheduler's stream trigger check (W5 R7): the same owner, role and
    // task, flagged so the session runs SHOW STREAMS only.
    let check = checker
        .verify(&token("valid_stream_trigger_check"), now)
        .unwrap();
    assert_eq!(
        (check.principal.user.as_str(), check.principal.role.as_str()),
        ("alice", "ANALYST")
    );
    let delegation = check.delegation.unwrap();
    assert!(delegation.stream_trigger_check);
    assert_eq!(delegation.work_ref, "task:7");

    let job = checker.verify(&token("valid_autopilot"), now).unwrap();
    assert_eq!(job.principal.user, "alice");
    assert_eq!(job.principal.role, "ANALYST");
    assert_eq!(job.delegation.unwrap().work_ref, "autopilot:job-7");

    // A scheduled Feature View build runs as the view's owner, for that view.
    let build = checker.verify(&token("valid_feature_view"), now).unwrap();
    assert_eq!(
        (build.principal.user.as_str(), build.principal.role.as_str()),
        ("alice", "ANALYST")
    );
    let delegation = build.delegation.unwrap();
    assert_eq!(
        delegation.work_ref,
        "feature_view:0f8e7d6c-5b4a-3928-1706-f5e4d3c2b1a0"
    );
    assert_eq!(delegation.sandbox_database, None);

    // A Studio agent automation's scheduled run, as its owner (W5 R7).
    let run = checker.verify(&token("valid_automation"), now).unwrap();
    assert_eq!(
        (run.principal.user.as_str(), run.principal.role.as_str()),
        ("alice", "ANALYST")
    );
    assert_eq!(
        run.delegation.unwrap().work_ref,
        "automation:3f0c9a2e8b7d4c1fa6e5d4c3b2a19087f6e5d4c3b2a1908f7e6d5c4b3a291807"
    );

    // A refusal's audit context names the owner and the task acted for.
    let (reason, context) = checker
        .verify(&token("impersonation_not_granted"), now)
        .err()
        .unwrap();
    assert_eq!(reason.as_str(), "impersonation_not_granted");
    assert_eq!(
        (
            context.sub.as_deref(),
            context.owner.as_deref(),
            context.work_ref.as_deref()
        ),
        (Some("task_worker"), Some("carol"), Some("task:7"))
    );

    // A fresh verifier started after the vectors were signed refuses them.
    let mut later = v.clone();
    later["gateway_started_at"] = (now + 1).into();
    let (reason, _) = verifier(&later)
        .verify(&token("valid_user"), now)
        .err()
        .unwrap();
    assert_eq!(reason.as_str(), "before_start");
}
