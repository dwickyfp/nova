//! Identity assertions (IDENTITY_ASSERTION.md, ADR-003 D3.4).
//!
//! The LakeSpace app signs a short-lived statement of who the caller is (an
//! Ed25519 compact JWS) and sends it in the Flight SQL handshake as
//! `authorization: LakeSpace-Assertion <jws>`. [`AssertionVerifier::verify`] checks
//! it in the contract's order and stops at the first failure:
//!
//! 1. the header is exactly `alg: EdDSA`, `typ: lakespace-assertion+jwt` and a
//!    `kid` [`Refusal::BadHeader`], naming a configured key
//!    [`Refusal::UnknownKid`];
//! 2. the signature verifies [`Refusal::BadSignature`];
//! 3. the claims are exactly the contract's set with `iss`, `aud`, a
//!    non-empty `role`, and `purpose` only on a service assertion
//!    [`Refusal::BadClaims`];
//! 4. the lifetime is at most 60 seconds [`Refusal::BadLifetime`], `iat` is
//!    at most 5 seconds ahead [`Refusal::NotYetValid`], `exp` has not passed
//!    [`Refusal::Expired`], and `iat` is not before the gateway started
//!    [`Refusal::BeforeStart`];
//! 5. `jti` has not been used [`Refusal::Replayed`]; it is spent here;
//! 6. `sub` exists, is enabled and of the asserted kind
//!    [`Refusal::UnknownPrincipal`], and a service names one of its purposes
//!    [`Refusal::BadPurpose`];
//! 7. `PolicyProvider::may_activate(sub, role)` allows exactly that role
//!    [`Refusal::RoleNotGranted`];
//! 8. a `task_worker_impersonation` assertion, which only [`TASK_WORKER`]
//!    may sign in with ([`Refusal::BadPurpose`]), acts as the task owner its
//!    `act` claim names: the owner exists, is enabled and is a user
//!    [`Refusal::OwnerUnavailable`]; the service's role holds `IMPERSONATE`
//!    on that user [`Refusal::ImpersonationNotGranted`]; and the owner holds
//!    the claimed role now [`Refusal::RoleNotGranted`]. The session runs as
//!    the owner under that role, and its audit records name the service, its
//!    role and the task. With `act.check` = [`STREAM_TRIGGER_CHECK`] the
//!    session is the scheduler's check of the task's stream condition: it
//!    runs `SHOW STREAMS` and nothing else (W5 R7). The `act` claim is
//!    `{sub, role, task: "task:<id>"}` (with `check` for a trigger check),
//!    `{sub, role, work_ref: "feature_view:<uuid>"}` for a scheduled Feature
//!    View build, `{sub, role, work_ref: "automation:<id>"}` for a Studio
//!    agent automation's scheduled run, or an Autopilot form with `work_ref`, `revision`,
//!    `enrollment` and, for a sandbox, `sandbox_database`.
//!
//! Every refusal reaches the client as the same `Unauthenticated` "invalid
//! identity assertion"; the reason goes only to the audit record. Used IDs
//! live in memory until their `exp`; the start-time rule keeps a restart
//! from reopening them. A verified assertion opens a session whose role is
//! fixed (`Sessions::open_asserted`).

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};

use aws_lc_rs::signature::{ED25519, UnparsedPublicKey};
use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use lakespace_sql::plan::feature_view::feature_view_key;
use lakespace_sql::plan::policy::PolicyProvider;
use serde_json::Value;

use crate::auth::Principal;

/// The longest lifetime an assertion may have, in seconds.
pub const MAX_LIFETIME: u64 = 60;
/// How far `iat` may be ahead of the gateway's clock, in seconds.
pub const CLOCK_SKEW: u64 = 5;
/// The purpose under which a service acts as a task's owner.
pub const TASK_WORKER_IMPERSONATION: &str = "task_worker_impersonation";
/// The only service principal that may act as a task's owner.
pub const TASK_WORKER: &str = "task_worker";
/// The purpose of the syntax analysis service (W5 R11): its sessions may only
/// ask for analysis that reads no catalog and no data (`AnalyzeExpressions`)
/// and close themselves; the gateway refuses and audits anything else.
pub const SYNTAX_ANALYSIS: &str = "syntax_analysis";
/// The purpose of the monitoring service: its sessions may only read the
/// `Metrics` action and close themselves; the gateway refuses and audits
/// anything else.
pub const MONITORING: &str = "monitoring";
/// The prefix of the only work reference `act.task` may name.
pub const TASK_WORK: &str = "task:";
/// `act.check` of the scheduler's stream trigger check for a task (W5 R7):
/// the session may only run `SHOW STREAMS`.
pub const STREAM_TRIGGER_CHECK: &str = "stream_trigger";
/// The prefix of a scheduled Feature View build's `act.work_ref`, followed by
/// the view's UUID. Its session is confined to that view's build statements.
pub const FEATURE_VIEW_WORK: &str = "feature_view:";
/// The prefix of a Studio agent automation's `act.work_ref`, followed by the
/// automation's ID: 1 to 64 ASCII letters, digits or `-`.
pub const AUTOMATION_WORK: &str = "automation:";

/// Whether `id` is an automation ID as the app records it (a UUID or a
/// SHA-256 hex digest): 1 to 64 ASCII letters, digits or `-`.
fn automation_id(id: &str) -> Option<()> {
    (!id.is_empty() && id.len() <= 64 && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-'))
        .then_some(())
}

/// Why an assertion was refused; for the audit record only.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    BadHeader,
    UnknownKid,
    BadSignature,
    BadClaims,
    BadLifetime,
    NotYetValid,
    Expired,
    BeforeStart,
    Replayed,
    UnknownPrincipal,
    BadPurpose,
    RoleNotGranted,
    OwnerUnavailable,
    ImpersonationNotGranted,
}

impl Refusal {
    /// The audit reason, as the contract names it.
    pub fn as_str(self) -> &'static str {
        match self {
            Refusal::BadHeader => "bad_header",
            Refusal::UnknownKid => "unknown_kid",
            Refusal::BadSignature => "bad_signature",
            Refusal::BadClaims => "bad_claims",
            Refusal::BadLifetime => "bad_lifetime",
            Refusal::NotYetValid => "not_yet_valid",
            Refusal::Expired => "expired",
            Refusal::BeforeStart => "before_start",
            Refusal::Replayed => "replayed",
            Refusal::UnknownPrincipal => "unknown_principal",
            Refusal::BadPurpose => "bad_purpose",
            Refusal::RoleNotGranted => "role_not_granted",
            Refusal::OwnerUnavailable => "owner_unavailable",
            Refusal::ImpersonationNotGranted => "impersonation_not_granted",
        }
    }
}

/// Whether a principal is a person or a service.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    User,
    Service,
}

impl Kind {
    fn parse(s: &str) -> Option<Kind> {
        match s {
            "user" => Some(Kind::User),
            "service" => Some(Kind::Service),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Kind::User => "user",
            Kind::Service => "service",
        }
    }
}

/// A principal an assertion may name.
#[derive(Debug, Clone)]
pub struct PrincipalRecord {
    pub enabled: bool,
    pub kind: Kind,
    /// The purposes a service principal may act for.
    pub purposes: Vec<String>,
}

/// The principals assertions may name: the LakeSpace user store from W3; until
/// then, the gateway configuration.
pub trait PrincipalStore: Send + Sync {
    fn principal(&self, name: &str) -> Option<PrincipalRecord>;
}

/// Which role may act as which user: the policy store's `IMPERSONATE`
/// grants (metadata 0070). `None` when the grants cannot be answered now,
/// which refuses the impersonation.
#[async_trait::async_trait]
pub trait ImpersonationGrants: Send + Sync {
    fn may_impersonate(&self, role: &str, user: &str) -> Option<bool>;

    async fn grants_no_impersonation(&self, _roles: &[String]) -> bool {
        false
    }
}

/// The service acting as an owner and the typed work reference it signed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Delegation {
    pub service: String,
    /// The service's own role, which holds `IMPERSONATE` on the owner.
    pub service_role: String,
    pub work_ref: String,
    pub sandbox_database: Option<String>,
    /// The scheduler's stream trigger check: only `SHOW STREAMS` runs.
    pub stream_trigger_check: bool,
}

/// A verified assertion: the identity a session opens with. For a task
/// worker's assertion, `principal` is the task owner under the claimed role
/// and `delegation` names the service.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AssertedIdentity {
    pub principal: Principal,
    pub kind: Kind,
    pub scv: u64,
    pub sid: String,
    pub purpose: Option<String>,
    pub delegation: Option<Delegation>,
}

/// What an audit record of a refusal names; never the token.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RefusalContext {
    pub kid: Option<String>,
    pub sub: Option<String>,
    pub jti: Option<String>,
    pub sid: Option<String>,
    /// The owner and task a task worker's assertion acts for.
    pub owner: Option<String>,
    pub work_ref: Option<String>,
}

/// Checks identity assertions against the configured public keys.
pub struct AssertionVerifier {
    keys: BTreeMap<String, Vec<u8>>,
    started_at: u64,
    principals: Arc<dyn PrincipalStore>,
    policy: Arc<dyn PolicyProvider>,
    impersonations: Arc<dyn ImpersonationGrants>,
    /// Spent `jti`s and their `exp`.
    used: Mutex<HashMap<String, u64>>,
}

impl AssertionVerifier {
    /// `keys` maps each `kid` to its standard-base64 Ed25519 public key;
    /// `started_at` is the gateway's start, in Unix seconds.
    pub fn new(
        keys: &BTreeMap<String, String>,
        started_at: u64,
        principals: Arc<dyn PrincipalStore>,
        policy: Arc<dyn PolicyProvider>,
        impersonations: Arc<dyn ImpersonationGrants>,
    ) -> Result<Self, String> {
        let keys = keys
            .iter()
            .map(|(kid, key)| match STANDARD.decode(key) {
                Ok(bytes) if bytes.len() == 32 => Ok((kid.clone(), bytes)),
                _ => Err(format!("assertion key {kid} is not an Ed25519 public key")),
            })
            .collect::<Result<_, _>>()?;
        Ok(AssertionVerifier {
            keys,
            started_at,
            principals,
            policy,
            impersonations,
            used: Mutex::new(HashMap::new()),
        })
    }

    pub(crate) async fn sandbox_identity(&self, user: &str, role: &str, roles: &[String]) -> bool {
        self.principals
            .principal(user)
            .is_some_and(|p| p.enabled && p.kind == Kind::User)
            && self.policy.may_activate(user, role).unwrap_or(false)
            && self.impersonations.grants_no_impersonation(roles).await
    }

    /// Verifies `token` at `now` (Unix seconds).
    pub fn verify(
        &self,
        token: &str,
        now: u64,
    ) -> Result<AssertedIdentity, (Refusal, RefusalContext)> {
        let mut context = RefusalContext::default();
        let refuse = |r: Refusal, c: &RefusalContext| Err((r, c.clone()));

        // 1. Header.
        let mut parts = token.split('.');
        let (Some(h), Some(p), Some(s), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return refuse(Refusal::BadHeader, &context);
        };
        let Some(header) = json_object(h) else {
            return refuse(Refusal::BadHeader, &context);
        };
        let kid = match (
            header.len(),
            header.get("alg").and_then(Value::as_str),
            header.get("typ").and_then(Value::as_str),
            header.get("kid").and_then(Value::as_str),
        ) {
            (3, Some("EdDSA"), Some("lakespace-assertion+jwt"), Some(kid)) => kid.to_owned(),
            _ => return refuse(Refusal::BadHeader, &context),
        };
        context.kid = Some(kid.clone());
        let Some(key) = self.keys.get(&kid) else {
            return refuse(Refusal::UnknownKid, &context);
        };

        // 2. Signature over `header.payload`.
        let Ok(signature) = URL_SAFE_NO_PAD.decode(s) else {
            return refuse(Refusal::BadSignature, &context);
        };
        let signed = &token[..h.len() + 1 + p.len()];
        if UnparsedPublicKey::new(&ED25519, key)
            .verify(signed.as_bytes(), &signature)
            .is_err()
        {
            return refuse(Refusal::BadSignature, &context);
        }

        // 3. Claims.
        let Some(claims) = json_object(p) else {
            return refuse(Refusal::BadClaims, &context);
        };
        let text = |k: &str| claims.get(k).and_then(Value::as_str);
        context.sub = text("sub").map(str::to_owned);
        context.jti = text("jti").map(str::to_owned);
        context.sid = text("sid").map(str::to_owned);
        if let Some(Value::Object(act)) = claims.get("act") {
            let field = |k: &str| act.get(k).and_then(Value::as_str).map(str::to_owned);
            context.owner = field("sub");
            context.work_ref = field("task").or_else(|| field("work_ref"));
        }
        let Some(c) = Claims::read(&claims) else {
            return refuse(Refusal::BadClaims, &context);
        };

        // 4. Time.
        if c.exp <= c.iat || c.exp - c.iat > MAX_LIFETIME {
            return refuse(Refusal::BadLifetime, &context);
        }
        if c.iat > now + CLOCK_SKEW {
            return refuse(Refusal::NotYetValid, &context);
        }
        if c.exp <= now {
            return refuse(Refusal::Expired, &context);
        }
        if c.iat < self.started_at {
            return refuse(Refusal::BeforeStart, &context);
        }

        // 5. Replay: the ID is spent whatever happens next.
        {
            let Ok(mut used) = self.used.lock() else {
                return refuse(Refusal::Replayed, &context);
            };
            used.retain(|_, exp| *exp > now);
            if used.insert(c.jti.clone(), c.exp).is_some() {
                return refuse(Refusal::Replayed, &context);
            }
        }

        // 6. Principal and purpose.
        match self.principals.principal(&c.sub) {
            Some(p) if p.enabled && p.kind == c.kind => {
                if c.kind == Kind::Service
                    && !c.purpose.as_ref().is_some_and(|u| p.purposes.contains(u))
                {
                    return refuse(Refusal::BadPurpose, &context);
                }
                if c.act.is_some() && c.sub != TASK_WORKER {
                    return refuse(Refusal::BadPurpose, &context);
                }
            }
            _ => return refuse(Refusal::UnknownPrincipal, &context),
        }

        // 7. The role, exactly as signed.
        if !self.policy.may_activate(&c.sub, &c.role).unwrap_or(false) {
            return refuse(Refusal::RoleNotGranted, &context);
        }

        // 8. Acting as a task's owner.
        let Some(act) = c.act else {
            return Ok(AssertedIdentity {
                principal: Principal {
                    user: c.sub,
                    role: c.role,
                },
                kind: c.kind,
                scv: c.scv,
                sid: c.sid,
                purpose: c.purpose,
                delegation: None,
            });
        };
        match self.principals.principal(&act.sub) {
            Some(p) if p.enabled && p.kind == Kind::User => {}
            _ => return refuse(Refusal::OwnerUnavailable, &context),
        }
        if self.impersonations.may_impersonate(&c.role, &act.sub) != Some(true) {
            return refuse(Refusal::ImpersonationNotGranted, &context);
        }
        if !self
            .policy
            .may_activate(&act.sub, &act.role)
            .unwrap_or(false)
        {
            return refuse(Refusal::RoleNotGranted, &context);
        }
        Ok(AssertedIdentity {
            principal: Principal {
                user: act.sub,
                role: act.role,
            },
            kind: c.kind,
            scv: c.scv,
            sid: c.sid,
            purpose: c.purpose,
            delegation: Some(Delegation {
                service: c.sub,
                service_role: c.role,
                work_ref: act.work_ref,
                sandbox_database: act.sandbox_database,
                stream_trigger_check: act.stream_trigger_check,
            }),
        })
    }
}

/// A base64url JSON object.
fn json_object(part: &str) -> Option<serde_json::Map<String, Value>> {
    let bytes = URL_SAFE_NO_PAD.decode(part).ok()?;
    match serde_json::from_slice(&bytes).ok()? {
        Value::Object(m) => Some(m),
        _ => None,
    }
}

struct Claims {
    sub: String,
    kind: Kind,
    role: String,
    scv: u64,
    sid: String,
    purpose: Option<String>,
    act: Option<Act>,
    iat: u64,
    exp: u64,
    jti: String,
}

/// The owner, role and work reference extracted from a signed delegation.
struct Act {
    sandbox_database: Option<String>,
    stream_trigger_check: bool,
    sub: String,
    role: String,
    work_ref: String,
}

impl Act {
    fn read(v: &Value) -> Option<Act> {
        let m = v.as_object()?;
        let text = |k: &str| {
            m.get(k)?
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        };
        let work_ref = match m.len() {
            3 | 4 if m.contains_key("task") => {
                if m.len() == 4 && text("check")? != STREAM_TRIGGER_CHECK {
                    return None;
                }
                let task = text("task")?;
                if task.strip_prefix(TASK_WORK).is_none_or(str::is_empty) {
                    return None;
                }
                task
            }
            3 => {
                let work = text("work_ref")?;
                match work.strip_prefix(AUTOMATION_WORK) {
                    Some(id) => automation_id(id)?,
                    None => {
                        feature_view_key(work.strip_prefix(FEATURE_VIEW_WORK)?)?;
                    }
                }
                work
            }
            5 | 6 => {
                let prefix = if m.len() == 6 {
                    text("sandbox_database")?;
                    "autopilot-sandbox:"
                } else {
                    "autopilot:"
                };
                let work = text("work_ref")?;
                let id = work.strip_prefix(prefix)?;
                let revision = text("revision")?;
                text("enrollment")?;
                if id.is_empty()
                    || id.chars().any(char::is_whitespace)
                    || revision.starts_with('0')
                    || revision.len() > 18
                    || !revision.bytes().all(|c| c.is_ascii_digit())
                {
                    return None;
                }
                work
            }
            _ => return None,
        };
        Some(Act {
            stream_trigger_check: m.len() == 4,
            sandbox_database: text("sandbox_database"),
            sub: text("sub")?,
            role: text("role")?,
            work_ref,
        })
    }
}

impl Claims {
    /// The contract's claims, exactly: no unknown claim, every value of its
    /// type, `purpose` on service assertions only, and `act` exactly on a
    /// `task_worker_impersonation` assertion.
    fn read(m: &serde_json::Map<String, Value>) -> Option<Claims> {
        const REQUIRED: [&str; 10] = [
            "iss", "aud", "sub", "kind", "role", "scv", "sid", "iat", "exp", "jti",
        ];
        if m.keys()
            .any(|k| !REQUIRED.contains(&k.as_str()) && k != "purpose" && k != "act")
        {
            return None;
        }
        let text = |k: &str| m.get(k)?.as_str().map(str::to_owned);
        if text("iss")? != "lakespace-app" || text("aud")? != "lakespace-gateway" {
            return None;
        }
        let kind = Kind::parse(&text("kind")?)?;
        let purpose = match (kind, m.get("purpose")) {
            (Kind::User, Some(_)) => return None,
            (Kind::User, None) => None,
            (Kind::Service, Some(v)) => Some(v.as_str()?.to_owned()),
            (Kind::Service, None) => None,
        };
        let act = match (purpose.as_deref(), m.get("act")) {
            (Some(TASK_WORKER_IMPERSONATION), Some(v)) => Some(Act::read(v)?),
            (Some(TASK_WORKER_IMPERSONATION), None) | (_, Some(_)) => return None,
            (_, None) => None,
        };
        let role = text("role")?;
        let sub = text("sub")?;
        let jti = text("jti")?;
        let scv = m.get("scv")?.as_u64()?;
        if role.is_empty() || sub.is_empty() || jti.is_empty() || scv == 0 {
            return None;
        }
        Some(Claims {
            sub,
            kind,
            role,
            scv,
            sid: text("sid")?,
            purpose,
            act,
            iat: m.get("iat")?.as_u64()?,
            exp: m.get("exp")?.as_u64()?,
            jti,
        })
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const VIEW: &str = "0f8e7d6c-5b4a-3928-1706-f5e4d3c2b1a0";

    #[test]
    fn a_feature_view_build_names_the_owner_the_role_and_the_view() {
        let act = Act::read(&json!({
            "sub": "alice",
            "role": "ANALYST",
            "work_ref": format!("feature_view:{VIEW}"),
        }))
        .unwrap();
        assert_eq!(
            (
                act.sub.as_str(),
                act.role.as_str(),
                act.work_ref.as_str(),
                act.sandbox_database
            ),
            (
                "alice",
                "ANALYST",
                "feature_view:0f8e7d6c-5b4a-3928-1706-f5e4d3c2b1a0",
                None
            )
        );
    }

    #[test]
    fn a_feature_view_work_reference_must_name_one_view() {
        for act in [
            json!({"sub": "alice", "role": "ANALYST", "work_ref": "feature_view:"}),
            json!({"sub": "alice", "role": "ANALYST", "work_ref": "feature_view:churn"}),
            json!({"sub": "alice", "role": "ANALYST", "work_ref": format!("feature_view:{VIEW} ")}),
            json!({"sub": "alice", "role": "ANALYST", "work_ref": format!("feature_view:{}", VIEW.to_uppercase())}),
            json!({"sub": "alice", "role": "ANALYST", "work_ref": format!("feature-view:{VIEW}")}),
            json!({"sub": "alice", "role": "ANALYST", "work_ref": format!("task:{VIEW}")}),
            json!({"sub": "alice", "role": "ANALYST", "task": format!("feature_view:{VIEW}")}),
            json!({"sub": "alice", "role": "", "work_ref": format!("feature_view:{VIEW}")}),
            json!({"role": "ANALYST", "work_ref": format!("feature_view:{VIEW}"), "x": 1}),
            json!({
                "sub": "alice",
                "role": "ANALYST",
                "work_ref": format!("feature_view:{VIEW}"),
                "sandbox_database": "sales",
            }),
        ] {
            assert!(Act::read(&act).is_none(), "{act}");
        }
        // The task form is unchanged.
        let task =
            Act::read(&json!({"sub": "alice", "role": "ANALYST", "task": "task:7"})).unwrap();
        assert_eq!(task.work_ref, "task:7");
    }

    #[test]
    fn an_automation_run_names_the_owner_the_role_and_the_automation() {
        let id = "3f0c9a2e8b7d4c1fa6e5d4c3b2a19087f6e5d4c3b2a1908f7e6d5c4b3a291807";
        let act = Act::read(&json!({
            "sub": "alice", "role": "ANALYST", "work_ref": format!("automation:{id}"),
        }))
        .unwrap();
        assert_eq!(
            (act.sub.as_str(), act.role.as_str(), act.work_ref.as_str()),
            ("alice", "ANALYST", format!("automation:{id}").as_str())
        );
        assert!(!act.stream_trigger_check);
        let uuid = Act::read(&json!({
            "sub": "alice", "role": "ANALYST",
            "work_ref": "automation:0f8e7d6c-5b4a-3928-1706-f5e4d3c2b1a0",
        }));
        assert!(uuid.is_some());
    }

    #[test]
    fn an_automation_work_reference_must_name_one_automation() {
        for act in [
            json!({"sub": "alice", "role": "ANALYST", "work_ref": "automation:"}),
            json!({"sub": "alice", "role": "ANALYST", "work_ref": "automation:a b"}),
            json!({"sub": "alice", "role": "ANALYST", "work_ref": "automation:a_b"}),
            json!({"sub": "alice", "role": "ANALYST", "work_ref": format!("automation:{}", "a".repeat(65))}),
            json!({"sub": "alice", "role": "ANALYST", "work_ref": "automation:é"}),
            json!({"sub": "alice", "role": "ANALYST", "task": "automation:a1"}),
            json!({"sub": "alice", "role": "", "work_ref": "automation:a1"}),
            json!({"sub": "alice", "role": "ANALYST", "work_ref": "automation:a1", "check": "stream_trigger"}),
            json!({"sub": "alice", "role": "ANALYST", "work_ref": "automation:a1", "sandbox_database": "sales"}),
        ] {
            assert!(Act::read(&act).is_none(), "{act}");
        }
    }
}
