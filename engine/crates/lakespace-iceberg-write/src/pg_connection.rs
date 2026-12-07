//! A PostgreSQL connection to the engine database that is made again after
//! the server closes it.
//!
//! A restart of the engine database, or a crash that makes PostgreSQL reset
//! every connection, closes each client the gateway holds. Before this, a
//! closed client failed every later statement until the gateway restarted.
//! Now the next statement dials again. A failed dial waits a backoff before
//! the next try ([`Backoff`]), and a statement inside that wait fails at
//! once, so a database that stays down is not dialled by every statement.
//!
//! A statement that was running when the connection closed still fails; it
//! is never replayed, because its outcome is unknown. Only later statements
//! reconnect.

use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use tokio_postgres::Client;

/// The wait between failed reconnects: 100 ms, doubling to 10 s.
#[derive(Debug, Clone, Copy)]
pub struct Backoff {
    next: Option<Instant>,
    delay: Duration,
}

impl Default for Backoff {
    fn default() -> Self {
        Backoff {
            next: None,
            delay: Self::FIRST,
        }
    }
}

impl Backoff {
    /// The wait after the first failed reconnect.
    pub const FIRST: Duration = Duration::from_millis(100);
    /// The longest wait.
    pub const MAX: Duration = Duration::from_secs(10);

    /// Whether a reconnect may be tried at `now`.
    pub fn ready(&self, now: Instant) -> bool {
        self.next.is_none_or(|next| now >= next)
    }

    /// A reconnect failed at `now`: wait, then wait twice as long next time.
    pub fn failed(&mut self, now: Instant) {
        self.next = Some(now + self.delay);
        self.delay = (self.delay * 2).min(Self::MAX);
    }

    /// A reconnect succeeded.
    pub fn reset(&mut self) {
        *self = Self::default();
    }
}

/// Why no connection is available now.
#[derive(Debug)]
pub enum Unavailable {
    /// The dial failed.
    Dial(tokio_postgres::Error),
    /// A dial failed recently; the next one waits for its backoff.
    Waiting,
}

impl std::fmt::Display for Unavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            // The error names the server and the failure, never the password.
            Unavailable::Dial(e) => write!(f, "the engine database cannot be reached: {e}"),
            Unavailable::Waiting => {
                f.write_str("the engine database cannot be reached; reconnecting after a backoff")
            }
        }
    }
}

/// Opens a connection and runs its task on the current runtime. `what`
/// names the holder in the line logged when the connection closes.
pub async fn dial(config: &str, what: &'static str) -> Result<Client, tokio_postgres::Error> {
    let (client, connection) = tokio_postgres::connect(config, tokio_postgres::NoTls).await?;
    tokio::spawn(async move {
        if connection.await.is_err() {
            eprintln!(
                "lakespace: the {what} connection to the engine database closed; \
                 the next statement reconnects"
            );
        }
    });
    Ok(client)
}

/// A shared connection that is dialled again once it is closed. Clones share
/// the connection.
#[derive(Clone)]
pub struct PgConnection {
    inner: Arc<Inner>,
}

struct Inner {
    /// libpq settings. Never printed.
    config: String,
    what: &'static str,
    client: RwLock<Arc<Client>>,
    /// Held while dialling, so one caller dials and the rest wait for it.
    retry: tokio::sync::Mutex<Backoff>,
}

impl std::fmt::Debug for PgConnection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PgConnection")
            .field("what", &self.inner.what)
            .finish_non_exhaustive()
    }
}

impl PgConnection {
    /// Connects now; a first connection that fails is an error.
    pub async fn connect(config: &str, what: &'static str) -> Result<Self, tokio_postgres::Error> {
        let client = dial(config, what).await?;
        Ok(PgConnection {
            inner: Arc::new(Inner {
                config: config.to_owned(),
                what,
                client: RwLock::new(Arc::new(client)),
                retry: tokio::sync::Mutex::new(Backoff::default()),
            }),
        })
    }

    fn current(&self) -> Arc<Client> {
        self.inner
            .client
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// The connection, dialled again first if the server closed it.
    pub async fn get(&self) -> Result<Arc<Client>, Unavailable> {
        let client = self.current();
        if !client.is_closed() {
            return Ok(client);
        }
        let mut retry = self.inner.retry.lock().await;
        // Another caller may have reconnected while this one waited.
        let client = self.current();
        if !client.is_closed() {
            return Ok(client);
        }
        if !retry.ready(Instant::now()) {
            return Err(Unavailable::Waiting);
        }
        match dial(&self.inner.config, self.inner.what).await {
            Ok(fresh) => {
                let fresh = Arc::new(fresh);
                *self.inner.client.write().unwrap_or_else(|e| e.into_inner()) = fresh.clone();
                retry.reset();
                eprintln!(
                    "lakespace: the {} connection to the engine database is open again",
                    self.inner.what
                );
                Ok(fresh)
            }
            Err(e) => {
                retry.failed(Instant::now());
                Err(Unavailable::Dial(e))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failed_reconnect_waits_and_the_wait_doubles_to_its_cap() {
        let start = Instant::now();
        let mut b = Backoff::default();
        assert!(b.ready(start), "the first reconnect is tried at once");
        b.failed(start);
        assert!(!b.ready(start));
        assert!(!b.ready(start + Backoff::FIRST - Duration::from_millis(1)));
        assert!(b.ready(start + Backoff::FIRST));
        let mut at = start;
        for _ in 0..20 {
            at += Backoff::MAX;
            b.failed(at);
        }
        assert!(!b.ready(at + Backoff::MAX - Duration::from_millis(1)));
        assert!(b.ready(at + Backoff::MAX), "the wait never passes its cap");
        b.reset();
        assert!(b.ready(at), "a success clears the wait");
    }
}
