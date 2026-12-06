//! Cancelling a statement before it ends.
//!
//! Every statement gets a [`Cancel`] when its query ID is chosen, before it
//! waits for a place in its workload pool. Once it is cancelled, a
//! statement still waiting leaves the queue, one planning or running
//! without rows (DML, DDL) stops there, and one with rows stops at their
//! next read. Each ends with `LAKESPACE_QUERY_CANCELLED` and frees its place. A
//! result not being read yet is dropped at once.
//!
//! Reasons, as audited and counted: [`CLIENT`] (Flight SQL
//! `CancelFlightInfo` or `CancelQuery`), [`SESSION_CLOSED`], [`TIMEOUT`]
//! (the pool's statement timeout), [`EVICTED`] (a session keeping more
//! unread results than it may) and [`DISCONNECTED`] (the client went away
//! or stopped reading).

use std::sync::OnceLock;
use std::task::{Context, Poll};

use futures::task::AtomicWaker;
use lakespace_sql::error::{ErrorCode, LakeSpaceError};

pub const CLIENT: &str = "client";
pub const SESSION_CLOSED: &str = "session_closed";
pub const SHUTDOWN: &str = "shutdown";
/// `CANCEL QUERY` by `accountadmin` of another user's statement.
pub const ACCOUNTADMIN: &str = "accountadmin";
pub const TIMEOUT: &str = "timeout";
pub const EVICTED: &str = "evicted";
pub const DISCONNECTED: &str = "disconnected";

/// One statement's cancellation: set once, with its reason.
#[derive(Default)]
pub struct Cancel {
    reason: OnceLock<&'static str>,
    waker: AtomicWaker,
}

impl std::fmt::Debug for Cancel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Cancel")
            .field("reason", &self.reason.get())
            .finish()
    }
}

impl Cancel {
    /// Cancels for `reason` and wakes the reader; false if it was already
    /// cancelled, whose first reason stands.
    pub fn cancel(&self, reason: &'static str) -> bool {
        let first = self.reason.set(reason).is_ok();
        self.waker.wake();
        first
    }

    /// The reason, once cancelled.
    pub fn reason(&self) -> Option<&'static str> {
        self.reason.get().copied()
    }

    /// The reason, once cancelled; otherwise wakes `cx` when it is.
    pub(crate) fn poll(&self, cx: &Context<'_>) -> Option<&'static str> {
        self.waker.register(cx.waker());
        self.reason()
    }

    /// Waits until it is cancelled; returns the reason.
    pub(crate) async fn stopped(&self) -> &'static str {
        std::future::poll_fn(|cx| match self.poll(cx) {
            Some(reason) => Poll::Ready(reason),
            None => Poll::Pending,
        })
        .await
    }
}

/// The error a cancelled statement's rows end with.
pub fn cancelled() -> LakeSpaceError {
    LakeSpaceError::new(ErrorCode::QueryCancelled, "the statement was cancelled")
}
