//! The shared identity assertion vectors (IDENTITY_ASSERTION.md), signed by
//! the Python signer in `backend/` and verified here: every case, in order,
//! with one replay cache, gets the expected result and audit reason.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;

use datafusion::common::TableReference;
use lakespace_gateway::assertion::{AssertionVerifier, Kind, PrincipalRecord, PrincipalStore};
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

#[derive(Debug)]
struct Grants(BTreeMap<String, Vec<String>>);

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
    let grants = v["role_grants"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(u, roles)| {
            (
                u.clone(),
                roles
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|r| r.as_str().unwrap().to_owned())
                    .collect(),
            )
        })
        .collect();
    AssertionVerifier::new(
        &keys,
        v["gateway_started_at"].as_u64().unwrap(),
        Arc::new(Principals(principals)),
        Arc::new(Grants(grants)),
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
    assert_eq!(user.purpose, None);
    let service = checker.verify(&token("valid_service"), now).unwrap();
    assert_eq!(service.kind, Kind::Service);
    assert_eq!(
        service.purpose.as_deref(),
        Some("task_worker_impersonation")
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
