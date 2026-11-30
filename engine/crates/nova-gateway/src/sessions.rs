//! Signed-in sessions.
//!
//! A session is created at sign-in and found again by its bearer token: 128
//! random bits, opaque to the client, valid until it expires. Statements of
//! one session are planned one at a time, in order. A query's rows wait,
//! unproduced, under a handle until the client reads them, once; only the
//! same session can read them.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use arrow::datatypes::SchemaRef;
use nova_sql::plan::{NovaSession, Parameters, RowStream};

use crate::auth::Principal;

/// Builds the Nova session a principal signs in to: its catalogs and policy
/// provider. The gateway then sets the user and the active role.
pub type SessionFactory = dyn Fn(&Principal) -> NovaSession + Send + Sync;

/// One signed-in session.
pub struct GatewaySession {
    pub principal: Principal,
    /// The Nova session; one statement at a time.
    pub nova: tokio::sync::Mutex<NovaSession>,
    results: Mutex<HashMap<String, (SchemaRef, RowStream)>>,
    prepared: Mutex<HashMap<String, Prepared>>,
    expires: Instant,
}

/// A prepared statement: its text and the values bound to it last.
#[derive(Debug, Clone)]
pub struct Prepared {
    pub sql: String,
    pub parameters: Parameters,
}

impl GatewaySession {
    /// Keeps a query's rows until they are read.
    pub fn keep(&self, handle: String, schema: SchemaRef, rows: RowStream) {
        if let Ok(mut r) = self.results.lock() {
            r.insert(handle, (schema, rows));
        }
    }

    /// Keeps a prepared statement; returns its handle.
    pub fn prepare(&self, sql: String) -> String {
        let handle = uuid::Uuid::new_v4().simple().to_string();
        if let Ok(mut p) = self.prepared.lock() {
            p.insert(
                handle.clone(),
                Prepared {
                    sql,
                    parameters: Parameters::default(),
                },
            );
        }
        handle
    }

    /// A prepared statement of this session.
    pub fn prepared(&self, handle: &str) -> Option<Prepared> {
        self.prepared.lock().ok()?.get(handle).cloned()
    }

    /// Binds values to a prepared statement; false if there is none.
    pub fn bind(&self, handle: &str, parameters: Parameters) -> bool {
        match self.prepared.lock() {
            Ok(mut p) => match p.get_mut(handle) {
                Some(s) => {
                    s.parameters = parameters;
                    true
                }
                None => false,
            },
            Err(_) => false,
        }
    }

    /// Closes a prepared statement.
    pub fn unprepare(&self, handle: &str) {
        if let Ok(mut p) = self.prepared.lock() {
            p.remove(handle);
        }
    }

    /// Takes a result; a handle can be read once.
    pub fn take(&self, handle: &str) -> Option<(SchemaRef, RowStream)> {
        self.results.lock().ok()?.remove(handle)
    }
}

/// The signed-in sessions of a gateway.
pub struct Sessions {
    ttl: Duration,
    open: Mutex<HashMap<String, Arc<GatewaySession>>>,
}

impl Sessions {
    /// Sessions that expire `ttl` after sign-in.
    pub fn new(ttl: Duration) -> Self {
        Sessions {
            ttl,
            open: Mutex::new(HashMap::new()),
        }
    }

    /// Opens a session for `principal`; returns its bearer token.
    pub fn open(&self, principal: Principal, mut nova: NovaSession) -> String {
        nova.set_user(principal.user.clone());
        nova.set_role(principal.role.clone());
        let token = uuid::Uuid::new_v4().simple().to_string();
        let session = Arc::new(GatewaySession {
            principal,
            nova: tokio::sync::Mutex::new(nova),
            results: Mutex::new(HashMap::new()),
            prepared: Mutex::new(HashMap::new()),
            expires: Instant::now() + self.ttl,
        });
        if let Ok(mut open) = self.open.lock() {
            open.retain(|_, s| s.expires > Instant::now());
            open.insert(token.clone(), session);
        }
        token
    }

    /// The live session of `token`. An expired session is closed.
    pub fn find(&self, token: &str) -> Option<Arc<GatewaySession>> {
        let mut open = self.open.lock().ok()?;
        let session = open.get(token)?.clone();
        if session.expires <= Instant::now() {
            open.remove(token);
            return None;
        }
        Some(session)
    }

    /// Closes a session; its unread results are dropped.
    pub fn close(&self, token: &str) {
        if let Ok(mut open) = self.open.lock() {
            open.remove(token);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::time::Duration;

    use arrow::datatypes::Schema;
    use nova_sql::plan::NovaSession;

    use super::Sessions;
    use crate::auth::Principal;

    fn alice() -> Principal {
        Principal {
            user: "alice".into(),
            role: "analyst".into(),
        }
    }

    #[test]
    fn tokens_are_opaque_and_expire() {
        let live = Sessions::new(Duration::from_secs(60));
        let a = live.open(alice(), NovaSession::new());
        let b = live.open(alice(), NovaSession::new());
        assert_ne!(a, b);
        assert_eq!(a.len(), 32);
        assert_eq!(live.find(&a).unwrap().principal, alice());
        live.close(&a);
        assert!(live.find(&a).is_none());
        assert!(live.find(&b).is_some());

        let expired = Sessions::new(Duration::ZERO);
        let t = expired.open(alice(), NovaSession::new());
        assert!(expired.find(&t).is_none());
    }

    #[test]
    fn a_result_is_taken_once() {
        let live = Sessions::new(Duration::from_secs(60));
        let s = live.find(&live.open(alice(), NovaSession::new())).unwrap();
        s.keep(
            "q".into(),
            Arc::new(Schema::empty()),
            Box::pin(futures::stream::empty()),
        );
        assert!(s.take("q").is_some());
        assert!(s.take("q").is_none());
    }
}
