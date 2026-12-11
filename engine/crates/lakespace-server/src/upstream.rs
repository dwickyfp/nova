//! Upstream addresses and their kept-alive connections.
//!
//! A role's host name is resolved again every few seconds, so replicas added
//! with `--scale` join without a restart (as the edge's `resolve` does). Each
//! address keeps a small set of idle HTTP/1.1 connections. A connection goes
//! back to the set only once its response has been read to the end, so a long
//! stream never holds up another request.

use std::collections::HashMap;
use std::io;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Body;
use hyper::client::conn::http1::{self, SendRequest};
use hyper_util::rt::TokioIo;
use tokio::net::TcpStream;

use crate::config::Target;

/// Idle connections kept per address.
const IDLE_PER_ADDRESS: usize = 64;

/// One role's addresses, refreshed from DNS.
pub struct Pool {
    target: Target,
    resolve_interval: Duration,
    connect_timeout: Duration,
    resolved: Mutex<Option<(Instant, Arc<Vec<SocketAddr>>)>>,
    next: AtomicUsize,
    idle: Mutex<HashMap<SocketAddr, Vec<SendRequest<Body>>>>,
}

impl Pool {
    /// A pool for `target`; nothing is resolved until the first request.
    pub fn new(target: Target, resolve_interval: Duration, connect_timeout: Duration) -> Arc<Self> {
        Arc::new(Pool {
            target,
            resolve_interval,
            connect_timeout,
            resolved: Mutex::new(None),
            next: AtomicUsize::new(0),
            idle: Mutex::new(HashMap::new()),
        })
    }

    /// The upstream's addresses, sorted, from a lookup at most
    /// `resolve_interval` old. A failed lookup keeps the last good answer.
    pub async fn addresses(&self) -> io::Result<Arc<Vec<SocketAddr>>> {
        let cached = self.resolved.lock().expect("resolver lock").clone();
        if let Some((at, addresses)) = &cached
            && at.elapsed() < self.resolve_interval
        {
            return Ok(addresses.clone());
        }
        match tokio::net::lookup_host((self.target.host.as_str(), self.target.port)).await {
            Ok(found) => {
                let mut found: Vec<SocketAddr> = found.collect();
                found.sort();
                found.dedup();
                if found.is_empty() {
                    return cached
                        .map(|(_, a)| a)
                        .ok_or_else(|| io::Error::other("the upstream has no address"));
                }
                let found = Arc::new(found);
                *self.resolved.lock().expect("resolver lock") =
                    Some((Instant::now(), found.clone()));
                Ok(found)
            }
            Err(error) => match cached {
                Some((_, addresses)) => {
                    log::warn!(
                        "resolving {} failed ({error}); keeping the last addresses",
                        self.target.host
                    );
                    Ok(addresses)
                }
                None => Err(error),
            },
        }
    }

    /// The order in which to try `addresses`: from the address an affinity
    /// key selects (the same key always starts at the same address while the
    /// address set is unchanged), or round robin without one.
    pub fn order(&self, addresses: &[SocketAddr], affinity: Option<u64>) -> Vec<SocketAddr> {
        if addresses.is_empty() {
            return vec![];
        }
        let start = match affinity {
            Some(key) => (key % addresses.len() as u64) as usize,
            None => self.next.fetch_add(1, Ordering::Relaxed) % addresses.len(),
        };
        addresses[start..]
            .iter()
            .chain(&addresses[..start])
            .copied()
            .collect()
    }

    /// An idle connection to `address`, if one is still open.
    pub fn idle(&self, address: SocketAddr) -> Option<SendRequest<Body>> {
        let mut idle = self.idle.lock().expect("pool lock");
        let list = idle.get_mut(&address)?;
        while let Some(sender) = list.pop() {
            if sender.is_ready() && !sender.is_closed() {
                return Some(sender);
            }
        }
        None
    }

    /// A new connection to `address`, within the connect timeout.
    pub async fn connect(&self, address: SocketAddr) -> io::Result<SendRequest<Body>> {
        let stream = tokio::time::timeout(self.connect_timeout, TcpStream::connect(address))
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "connect timed out"))??;
        stream.set_nodelay(true)?;
        let (sender, connection) = http1::Builder::new()
            .handshake::<_, Body>(TokioIo::new(stream))
            .await
            .map_err(io::Error::other)?;
        tokio::spawn(async move {
            if let Err(error) = connection.await {
                log::debug!("upstream connection to {address} ended: {error}");
            }
        });
        Ok(sender)
    }

    /// Returns `sender` to the idle set once its current response has been
    /// read to the end; a connection that closes first is dropped.
    pub fn release(self: &Arc<Self>, address: SocketAddr, mut sender: SendRequest<Body>) {
        let pool = self.clone();
        tokio::spawn(async move {
            if sender.ready().await.is_ok() {
                let mut idle = pool.idle.lock().expect("pool lock");
                let list = idle.entry(address).or_default();
                if list.len() < IDLE_PER_ADDRESS {
                    list.push(sender);
                }
            }
        });
    }
}

/// FNV-1a: the same key gives the same address in every replica of the front
/// door, unlike the standard library's randomly seeded hasher.
pub fn affinity_key(value: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in value {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pool() -> Arc<Pool> {
        Pool::new(
            Target {
                host: "127.0.0.1".into(),
                port: 1,
            },
            Duration::from_secs(10),
            Duration::from_secs(1),
        )
    }

    #[test]
    fn affinity_keeps_a_key_on_one_address_and_rotates_from_it() {
        let pool = pool();
        let addresses: Vec<SocketAddr> = (1..=3)
            .map(|p| SocketAddr::from(([10, 0, 0, p], 8000)))
            .collect();
        let key = affinity_key(b"Bearer abc");
        let first = pool.order(&addresses, Some(key));
        assert_eq!(first, pool.order(&addresses, Some(key)));
        assert_eq!(first.len(), 3);
        assert_eq!(
            first[1],
            addresses[(addresses.iter().position(|a| *a == first[0]).unwrap() + 1) % 3]
        );
    }

    #[test]
    fn round_robin_without_affinity() {
        let pool = pool();
        let addresses: Vec<SocketAddr> = (1..=2)
            .map(|p| SocketAddr::from(([10, 0, 0, p], 8000)))
            .collect();
        let a = pool.order(&addresses, None)[0];
        let b = pool.order(&addresses, None)[0];
        assert_ne!(a, b);
        assert!(pool.order(&[], None).is_empty());
    }

    #[test]
    fn the_affinity_hash_is_stable() {
        assert_eq!(affinity_key(b""), 0xcbf2_9ce4_8422_2325);
        assert_eq!(affinity_key(b"a"), 0xaf63_dc4c_8601_ec8c);
    }

    #[tokio::test]
    async fn ip_targets_resolve_to_themselves() {
        let addresses = pool().addresses().await.unwrap();
        assert_eq!(
            addresses.as_slice(),
            &[SocketAddr::from(([127, 0, 0, 1], 1))]
        );
    }
}
