//! Lifetime of a Flight connection that owns an explicit SQL transaction.
use std::collections::HashMap;
use std::io;
use std::pin::Pin;
use std::sync::{Arc, Mutex, Weak};
use std::task::{Context, Poll};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tonic::Request;
use tonic::transport::server::{Connected, TlsConnectInfo};
use uuid::Uuid;

use crate::sessions::GatewaySession;

#[derive(Clone)]
pub struct Connection(Arc<Inner>);
struct Inner {
    id: Uuid,
    sessions: Mutex<Option<HashMap<String, Weak<GatewaySession>>>>,
}

impl Connection {
    pub(crate) fn id(&self) -> Uuid {
        self.0.id
    }
    pub(crate) fn from_request<T>(r: &Request<T>) -> Option<Self> {
        r.extensions().get::<Self>().cloned().or_else(|| {
            r.extensions()
                .get::<TlsConnectInfo<Self>>()
                .map(|c| c.get_ref().clone())
        })
    }
    pub(crate) fn attach(&self, session: &Arc<GatewaySession>) -> Result<Uuid, tonic::Status> {
        let mut sessions = self.0.sessions.lock().expect("connection sessions");
        let sessions = sessions
            .as_mut()
            .ok_or_else(|| tonic::Status::cancelled("the Flight connection closed"))?;
        sessions.retain(|_, weak| weak.strong_count() != 0);
        sessions.insert(session.id.clone(), Arc::downgrade(session));
        Ok(self.0.id)
    }
}

pub struct FlightSocket {
    tcp: TcpStream,
    connection: Connection,
}
impl FlightSocket {
    pub fn new(tcp: TcpStream) -> Self {
        Self {
            tcp,
            connection: Connection(Arc::new(Inner {
                id: Uuid::new_v4(),
                sessions: Mutex::new(Some(HashMap::new())),
            })),
        }
    }
}
impl Connected for FlightSocket {
    type ConnectInfo = Connection;
    fn connect_info(&self) -> Connection {
        self.connection.clone()
    }
}
impl Drop for FlightSocket {
    fn drop(&mut self) {
        let id = self.connection.0.id;
        let sessions = self
            .connection
            .0
            .sessions
            .lock()
            .expect("connection sessions")
            .take()
            .unwrap_or_default();
        for (_, session) in sessions {
            if let Some(s) = session.upgrade() {
                tokio::spawn(async move {
                    s.disconnect(id).await;
                });
            }
        }
    }
}
impl AsyncRead for FlightSocket {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.tcp).poll_read(cx, buf)
    }
}
impl AsyncWrite for FlightSocket {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.tcp).poll_write(cx, buf)
    }
    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.tcp).poll_write_vectored(cx, bufs)
    }
    fn is_write_vectored(&self) -> bool {
        self.tcp.is_write_vectored()
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.tcp).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.tcp).poll_shutdown(cx)
    }
}
