//! Sign-in.

use async_trait::async_trait;

/// A signed-in user and the one role the session starts with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Principal {
    pub user: String,
    /// The active role: the user's default role.
    pub role: String,
}

/// Checks a user name and password.
///
/// The gateway never stores or logs the password it passes here. An
/// implementation returns `None` for every failure (unknown user, wrong
/// password, locked or disabled user) so a caller cannot tell them apart,
/// and fails closed when the user has no default role.
#[async_trait]
pub trait Authenticator: Send + Sync {
    async fn authenticate(&self, user: &str, password: &str) -> Option<Principal>;
}
