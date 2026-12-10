//! Reads tables written before rebrand R8c.
//!
//! LakeSpace writes its table properties and snapshot summary keys as
//! `lakespace.*` (`lakespace.txn-id`, `lakespace.declared-types` and the rest).
//! Tables and snapshots written before R8c carry the same keys under their
//! earlier prefix. Every read of a `lakespace.*` key goes through [`get`] or
//! [`contains`], which fall back to the earlier key; nothing writes it. This
//! is the only module that names the earlier prefix.

use std::collections::{BTreeMap, HashMap};
use std::hash::BuildHasher;

/// The prefix LakeSpace writes.
pub const PREFIX: &str = "lakespace.";
/// The prefix of keys written before R8c; read only.
const EARLIER_PREFIX: &str = "nova."; // rebrand-r8c: keep, rebrand-r8: keep (read tables written before R8c)

/// A string-keyed property map: table properties or a snapshot summary.
pub trait Properties {
    fn property(&self, key: &str) -> Option<&String>;
}

impl<S: BuildHasher> Properties for HashMap<String, String, S> {
    fn property(&self, key: &str) -> Option<&String> {
        HashMap::get(self, key)
    }
}

impl Properties for BTreeMap<String, String> {
    fn property(&self, key: &str) -> Option<&String> {
        BTreeMap::get(self, key)
    }
}

/// The earlier name of `key`, when it is a `lakespace.*` key.
pub fn earlier_key(key: &str) -> Option<String> {
    key.strip_prefix(PREFIX)
        .map(|rest| format!("{EARLIER_PREFIX}{rest}"))
}

/// The value of `key`, or of its earlier name when only that is set.
pub fn get<'a, P: Properties + ?Sized>(props: &'a P, key: &str) -> Option<&'a String> {
    props
        .property(key)
        .or_else(|| props.property(&earlier_key(key)?))
}

/// Whether `key` or its earlier name is set.
pub fn contains<P: Properties + ?Sized>(props: &P, key: &str) -> bool {
    get(props, key).is_some()
}

/// `key` and its earlier name, for a change that removes the property.
pub fn removals(key: &str) -> Vec<String> {
    std::iter::once(key.to_owned())
        .chain(earlier_key(key))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "lakespace.txn-id";

    #[test]
    fn reads_the_current_key_first() {
        let props = HashMap::from([
            (KEY.to_owned(), "new".to_owned()),
            (earlier_key(KEY).unwrap(), "old".to_owned()),
        ]);
        assert_eq!(get(&props, KEY).map(String::as_str), Some("new"));
    }

    #[test]
    fn reads_tables_written_before_r8c() {
        let props = BTreeMap::from([(
            "nova.txn-id".to_owned(), // rebrand-r8c: keep, rebrand-r8: keep (read tables written before R8c)
            "t-1".to_owned(),
        )]);
        assert_eq!(get(&props, KEY).map(String::as_str), Some("t-1"));
        assert!(contains(&props, KEY));
        assert_eq!(removals(KEY).len(), 2);
    }

    #[test]
    fn other_keys_have_no_earlier_name() {
        let props = HashMap::from([("txn-id".to_owned(), "x".to_owned())]);
        assert_eq!(earlier_key("write.format.default"), None);
        assert!(!contains(&props, "lakespace.other"));
        assert_eq!(removals("write.format.default"), ["write.format.default"]);
    }
}
