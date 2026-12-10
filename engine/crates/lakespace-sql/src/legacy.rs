//! Reads connections and dynamic tables written before rebrand R8c.
//!
//! A credential entered through LakeSpace is referenced as
//! `lakespace://<connection>`; connections created before R8c may hold the
//! earlier scheme. A dynamic or materialized table records the digest of its
//! sources' effective policy; digests recorded before R8c were computed under
//! the earlier domain tag. Both are accepted on read and never written. This
//! is the only module that names them.

/// The earlier scheme of a LakeSpace-managed credential; read only.
const EARLIER_MANAGED_SCHEME: &str = "nova://"; // rebrand-r8c: keep, rebrand-r8: keep (read connections created before R8c)

/// The domain tag of policy digests recorded before R8c; read only.
pub const EARLIER_POLICY_DIGEST_DOMAIN: &[u8] = b"nova.dynamic.policy.v2"; // rebrand-r8c: keep, rebrand-r8: keep (read dynamic tables refreshed before R8c)

/// The connection name of a reference in the earlier managed scheme.
pub fn earlier_managed_name(reference: &str) -> Option<&str> {
    reference.strip_prefix(EARLIER_MANAGED_SCHEME)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_connections_created_before_r8c() {
        assert_eq!(
            earlier_managed_name("nova://sales"), // rebrand-r8c: keep, rebrand-r8: keep (read connections created before R8c)
            Some("sales")
        );
        assert_eq!(earlier_managed_name("lakespace://sales"), None);
        assert_eq!(earlier_managed_name("aws://x/sales"), None);
    }
}
