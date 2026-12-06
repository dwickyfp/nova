//! The `Config` RPC: the session settings a Spark Connect client reads.
//!
//! LakeSpace answers a fixed set of Spark keys with the values its own
//! behaviour has; the official client reads them before it converts
//! results or shows errors. No key can be set or unset: changing Spark
//! settings is `LAKESPACE_FEATURE_UNSUPPORTED`, so a client never believes a
//! setting took effect that LakeSpace does not apply. `get` of a key LakeSpace does
//! not answer fails like Spark's unknown key; `get_with_default` and
//! `get_option` of such a key return the client's default and no value,
//! which is what Spark returns for a key nobody set.

use lakespace_sql::error::{ErrorCode, LakeSpaceError};

use crate::proto::KeyValue;
use crate::proto::config_request::{self, operation::OpType};

/// The key LakeSpace answers with the session's time zone.
pub const TIME_ZONE: &str = "spark.sql.session.timeZone";

/// Keys with a fixed answer: what LakeSpace does, in Spark's words.
const FIXED: &[(&str, &str)] = &[
    // Plans arrive uncompressed: LakeSpace does not take compressed plans.
    ("spark.connect.session.planCompression.threshold", "-1"),
    (
        "spark.connect.session.planCompression.defaultAlgorithm",
        "NONE",
    ),
    // Errors carry no JVM or server stack trace.
    ("spark.sql.connect.serverStacktrace.enabled", "false"),
    ("spark.sql.pyspark.jvmStacktrace.enabled", "false"),
    // Result conversion in the client.
    ("spark.sql.execution.pyspark.binaryAsBytes", "true"),
    ("spark.sql.execution.pandas.structHandlingMode", "legacy"),
    (
        "spark.sql.execution.arrow.pyspark.selfDestruct.enabled",
        "false",
    ),
    ("spark.sql.timestampType", "TIMESTAMP_LTZ"),
    // A DataFrame's repr does not run it.
    ("spark.sql.repl.eagerEval.enabled", "false"),
    ("spark.sql.repl.eagerEval.maxNumRows", "20"),
    ("spark.sql.repl.eagerEval.truncate", "20"),
];

/// The most keys one request may name.
pub const MAX_KEYS: usize = 256;

/// The value LakeSpace has for `key` in a session shown in `time_zone`.
pub fn value(key: &str, time_zone: &str) -> Option<String> {
    if key == TIME_ZONE {
        return Some(time_zone.to_owned());
    }
    FIXED
        .iter()
        .find(|(k, _)| *k == key)
        .map(|(_, v)| (*v).to_owned())
}

fn pair(key: &str, value: Option<String>) -> KeyValue {
    KeyValue {
        key: key.to_owned(),
        value,
    }
}

fn not_set(keys: &[String]) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        "Spark settings cannot be changed in a LakeSpace session",
    )
    .with_hint(format!(
        "{} keep(s) LakeSpace's value; LakeSpace session settings change with ALTER SESSION",
        keys.iter()
            .take(3)
            .map(|k| crate::identifier::shown(k))
            .collect::<Vec<_>>()
            .join(", ")
    ))
}

/// The answer to one `Config` operation.
pub fn answer(
    op: &config_request::Operation,
    time_zone: &str,
) -> Result<Vec<KeyValue>, LakeSpaceError> {
    let too_many = |n: usize| {
        if n > MAX_KEYS {
            Err(LakeSpaceError::new(
                ErrorCode::SyntaxError,
                format!("a Config request names at most {MAX_KEYS} keys"),
            ))
        } else {
            Ok(())
        }
    };
    match &op.op_type {
        Some(OpType::Get(g)) => {
            too_many(g.keys.len())?;
            g.keys
                .iter()
                .map(|k| match value(k, time_zone) {
                    Some(v) => Ok(pair(k, Some(v))),
                    None => Err(LakeSpaceError::new(
                        ErrorCode::FeatureUnsupported,
                        format!(
                            "{} is not a setting of a LakeSpace session",
                            crate::identifier::shown(k)
                        ),
                    )),
                })
                .collect()
        }
        Some(OpType::GetWithDefault(g)) => {
            too_many(g.pairs.len())?;
            Ok(g.pairs
                .iter()
                .map(|p| pair(&p.key, value(&p.key, time_zone).or_else(|| p.value.clone())))
                .collect())
        }
        Some(OpType::GetOption(g)) => {
            too_many(g.keys.len())?;
            Ok(g.keys
                .iter()
                .map(|k| pair(k, value(k, time_zone)))
                .collect())
        }
        Some(OpType::GetAll(g)) => {
            let prefix = g.prefix.as_deref().unwrap_or("");
            let mut all: Vec<KeyValue> = std::iter::once(TIME_ZONE)
                .chain(FIXED.iter().map(|(k, _)| *k))
                .filter(|k| k.starts_with(prefix))
                .map(|k| pair(k, value(k, time_zone)))
                .collect();
            all.sort_by(|a, b| a.key.cmp(&b.key));
            Ok(all)
        }
        Some(OpType::IsModifiable(m)) => {
            too_many(m.keys.len())?;
            Ok(m.keys
                .iter()
                .map(|k| pair(k, Some("false".to_owned())))
                .collect())
        }
        Some(OpType::Set(s)) => Err(not_set(
            &s.pairs.iter().map(|p| p.key.clone()).collect::<Vec<_>>(),
        )),
        Some(OpType::Unset(u)) => Err(not_set(&u.keys)),
        None => Err(LakeSpaceError::new(
            ErrorCode::SyntaxError,
            "the Config request has no operation",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proto::config_request::{Get, GetAll, GetOption, GetWithDefault, Set, Unset};

    fn op(op: OpType) -> config_request::Operation {
        config_request::Operation { op_type: Some(op) }
    }

    fn values(pairs: Vec<KeyValue>) -> Vec<(String, Option<String>)> {
        pairs.into_iter().map(|p| (p.key, p.value)).collect()
    }

    #[test]
    fn the_session_zone_and_fixed_keys_are_answered() {
        let got = answer(
            &op(OpType::Get(Get {
                keys: vec![TIME_ZONE.into(), "spark.sql.repl.eagerEval.enabled".into()],
            })),
            "Asia/Jakarta",
        )
        .unwrap();
        assert_eq!(
            values(got),
            [
                (TIME_ZONE.into(), Some("Asia/Jakarta".into())),
                (
                    "spark.sql.repl.eagerEval.enabled".into(),
                    Some("false".into())
                )
            ]
        );
    }

    /// A key LakeSpace does not answer: `get` fails, the default and option
    /// forms behave as for a key nobody set.
    #[test]
    fn unknown_keys_are_never_invented() {
        let e = answer(
            &op(OpType::Get(Get {
                keys: vec!["spark.sql.ansi.enabled".into()],
            })),
            "UTC",
        )
        .unwrap_err();
        assert_eq!(e.code, ErrorCode::FeatureUnsupported);
        let got = answer(
            &op(OpType::GetWithDefault(GetWithDefault {
                pairs: vec![KeyValue {
                    key: "x.y".into(),
                    value: Some("d".into()),
                }],
            })),
            "UTC",
        )
        .unwrap();
        assert_eq!(values(got), [("x.y".into(), Some("d".into()))]);
        let got = answer(
            &op(OpType::GetOption(GetOption {
                keys: vec!["x.y".into()],
            })),
            "UTC",
        )
        .unwrap();
        assert_eq!(values(got), [("x.y".into(), None)]);
    }

    /// SP-019 (config): nothing can be set or unset, not even a key LakeSpace
    /// answers.
    #[test]
    fn settings_cannot_change() {
        for o in [
            OpType::Set(Set {
                pairs: vec![KeyValue {
                    key: TIME_ZONE.into(),
                    value: Some("UTC".into()),
                }],
                silent: None,
            }),
            OpType::Unset(Unset {
                keys: vec![TIME_ZONE.into()],
            }),
        ] {
            let e = answer(&op(o), "UTC").unwrap_err();
            assert_eq!(e.code, ErrorCode::FeatureUnsupported);
        }
    }

    #[test]
    fn get_all_filters_by_prefix_and_requests_are_bounded() {
        let got = answer(
            &op(OpType::GetAll(GetAll {
                prefix: Some("spark.sql.repl.".into()),
            })),
            "UTC",
        )
        .unwrap();
        assert_eq!(got.len(), 3);
        let e = answer(
            &op(OpType::Get(Get {
                keys: vec![TIME_ZONE.into(); MAX_KEYS + 1],
            })),
            "UTC",
        )
        .unwrap_err();
        assert_eq!(e.code, ErrorCode::SyntaxError);
    }
}
