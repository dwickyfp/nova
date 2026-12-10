//! Spark Connect on the gateway process (M7-S0), with the generated client
//! of the pinned protocol: sign-in by identity assertion, the active role's
//! row filter and masks, Spark error details, refusals and audit
//! (SP-001, SP-002, SP-019, SP-024).

use super::asserted::{claims, sign};
use super::*;
use arrow::ipc::reader::StreamReader;
use aws_lc_rs::signature::{Ed25519KeyPair, KeyPair};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use lakespace_spark_connect::proto::execute_plan_response::ResponseType;
use lakespace_spark_connect::proto::expression::literal::LiteralType as L;
use lakespace_spark_connect::proto::expression::{
    ExprType, Literal, UnresolvedAttribute, UnresolvedFunction,
};
use lakespace_spark_connect::proto::relation::RelType;
use lakespace_spark_connect::proto::spark_connect_service_client::SparkConnectServiceClient;
use lakespace_spark_connect::proto::{self as sc, analyze_plan_request as ar, read};
use tonic_types::StatusExt;

const CLIENT: &str = "_SPARK_CONNECT_PYTHON spark/4.3.0 os/test";

fn table(name: &str, id: i64) -> sc::Relation {
    sc::Relation {
        common: Some(sc::RelationCommon {
            plan_id: Some(id),
            ..Default::default()
        }),
        rel_type: Some(RelType::Read(sc::Read {
            read_type: Some(read::ReadType::NamedTable(read::NamedTable {
                unparsed_identifier: name.into(),
                options: Default::default(),
            })),
            is_streaming: false,
        })),
    }
}

fn e(t: ExprType) -> sc::Expression {
    sc::Expression {
        common: None,
        expr_type: Some(t),
    }
}

fn col(name: &str) -> sc::Expression {
    e(ExprType::UnresolvedAttribute(UnresolvedAttribute {
        unparsed_identifier: name.into(),
        plan_id: None,
        is_metadata_column: None,
    }))
}

fn call(name: &str, arguments: Vec<sc::Expression>) -> sc::Expression {
    e(ExprType::UnresolvedFunction(UnresolvedFunction {
        function_name: name.into(),
        arguments,
        ..Default::default()
    }))
}

fn filter(input: sc::Relation, condition: sc::Expression) -> sc::Relation {
    sc::Relation {
        common: None,
        rel_type: Some(RelType::Filter(Box::new(sc::Filter {
            input: Some(Box::new(input)),
            condition: Some(condition),
        }))),
    }
}

fn plan(root: sc::Relation) -> sc::Plan {
    sc::Plan {
        op_type: Some(sc::plan::OpType::Root(root)),
    }
}

/// `spark.table("emp").filter(col("name") != "bo").select("name", "salary")`.
fn emp_plan() -> sc::Plan {
    let name_is_not_bo = call(
        "!=",
        vec![
            col("name"),
            e(ExprType::Literal(Literal {
                literal_type: Some(L::String("bo".into())),
                data_type: None,
            })),
        ],
    );
    plan(sc::Relation {
        common: None,
        rel_type: Some(RelType::Project(Box::new(sc::Project {
            input: Some(Box::new(filter(table("emp", 1), name_is_not_bo))),
            expressions: vec![col("name"), col("salary")],
        }))),
    })
}

/// A request message with the assertion as Spark's bearer token.
fn authorized<T>(message: T, token: Option<&str>) -> tonic::Request<T> {
    let mut r = tonic::Request::new(message);
    if let Some(t) = token {
        r.metadata_mut()
            .insert("authorization", format!("Bearer {t}").parse().unwrap());
    }
    r
}

fn execute(session: &str, plan: sc::Plan, operation: Option<&str>) -> sc::ExecutePlanRequest {
    sc::ExecutePlanRequest {
        session_id: session.into(),
        user_context: Some(sc::UserContext {
            user_id: "alice".into(),
            ..Default::default()
        }),
        operation_id: operation.map(str::to_owned),
        plan: Some(plan),
        client_type: Some(CLIENT.into()),
        ..Default::default()
    }
}

fn analyze(session: &str, analyze: ar::Analyze) -> sc::AnalyzePlanRequest {
    sc::AnalyzePlanRequest {
        session_id: session.into(),
        client_type: Some(CLIENT.into()),
        analyze: Some(analyze),
        ..Default::default()
    }
}

/// Every response of an operation, or the status that ended it.
async fn responses(
    c: &mut SparkConnectServiceClient<Channel>,
    request: tonic::Request<sc::ExecutePlanRequest>,
) -> Result<Vec<sc::ExecutePlanResponse>, tonic::Status> {
    c.execute_plan(request)
        .await?
        .into_inner()
        .try_collect()
        .await
}

/// The rows of an operation's Arrow batches.
fn arrow_rows(responses: &[sc::ExecutePlanResponse]) -> Vec<String> {
    let mut batches = vec![];
    for r in responses {
        if let Some(ResponseType::ArrowBatch(b)) = &r.response_type {
            let read: Vec<RecordBatch> = StreamReader::try_new(std::io::Cursor::new(&b.data), None)
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            assert_eq!(
                read.iter().map(|b| b.num_rows() as i64).sum::<i64>(),
                b.row_count
            );
            batches.extend(read);
        }
    }
    rows(&batches)
}

/// The LakeSpace code the client reads from a refusal's Spark error detail.
fn spark_code(s: &tonic::Status) -> (String, String) {
    let info = s
        .get_details_error_info()
        .unwrap_or_else(|| panic!("no Spark error detail: {s:?}"));
    (info.metadata["errorClass"].clone(), info.reason.clone())
}

#[test]
fn spark_connect_reads_under_the_asserted_role() {
    let dir = dir();
    let key = Ed25519KeyPair::generate().unwrap();
    let path = config(&dir, "127.0.0.1:0", "dept = 'eng'");
    let mut text: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    text["assertion_keys"] = serde_json::json!({"k1": STANDARD.encode(key.public_key().as_ref())});
    std::fs::write(&path, text.to_string()).unwrap();

    let (mut child, address) = start(&path);
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    rt.block_on(async {
        let channel = Channel::from_shared(format!("http://{address}"))
            .unwrap()
            .connect()
            .await
            .unwrap();
        let mut c = SparkConnectServiceClient::new(channel);
        let token = sign(&key, "k1", &claims("alice", "user", "analyst", "sc-1"));
        let session = uuid::Uuid::new_v4().to_string();
        let t = Some(token.as_str());

        // SP-001: schema first, rows under the analyst's filter (eng only)
        // and mask (salary NULL), then ResultComplete.
        let operation = uuid::Uuid::new_v4().to_string();
        let out = responses(
            &mut c,
            authorized(execute(&session, emp_plan(), Some(&operation)), t),
        )
        .await
        .unwrap();
        let server_session = out[0].server_side_session_id.clone();
        assert!(!server_session.is_empty());
        let Some(sc::data_type::Kind::Struct(s)) =
            out[0].schema.as_ref().and_then(|s| s.kind.clone())
        else {
            panic!("the first response carries the schema: {:?}", out[0]);
        };
        let names: Vec<_> = s.fields.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, ["name", "salary"]);
        assert_eq!(arrow_rows(&out), ["ana|NULL"]);
        assert!(matches!(
            out.last().unwrap().response_type,
            Some(ResponseType::ResultComplete(_))
        ));
        assert!(out.iter().all(|r| r.operation_id == operation
            && r.session_id == session
            && r.server_side_session_id == server_session
            && !r.response_id.is_empty()));

        // No rows is still a batch with the schema.
        let none = plan(filter(table("emp", 2), call("isnull", vec![col("name")])));
        let out = responses(&mut c, authorized(execute(&session, none, None), t))
            .await
            .unwrap();
        assert_eq!(arrow_rows(&out), Vec::<String>::new());
        assert!(out.iter().any(
            |r| matches!(&r.response_type, Some(ResponseType::ArrowBatch(b)) if b.row_count == 0)
        ));

        // The same operation ID is never run twice.
        let again = responses(
            &mut c,
            authorized(execute(&session, emp_plan(), Some(&operation)), t),
        )
        .await
        .unwrap_err();
        assert_eq!(spark_code(&again).0, "LAKESPACE_OBJECT_EXISTS");

        // An operation that failed before its rows releases its ID, so the
        // client's retry with the same ID runs.
        let retried = uuid::Uuid::new_v4().to_string();
        let denied = responses(
            &mut c,
            authorized(
                execute(&session, plan(table("lakespace.hr.pay", 5)), Some(&retried)),
                t,
            ),
        )
        .await
        .unwrap_err();
        assert_eq!(spark_code(&denied).0, "LAKESPACE_PERMISSION_DENIED");
        let out = responses(
            &mut c,
            authorized(execute(&session, emp_plan(), Some(&retried)), t),
        )
        .await
        .unwrap();
        assert_eq!(arrow_rows(&out), ["ana|NULL"]);

        // AnalyzePlan: schema, tree string, explain and version.
        let schema = c
            .analyze_plan(authorized(
                analyze(
                    &session,
                    ar::Analyze::Schema(ar::Schema {
                        plan: Some(emp_plan()),
                    }),
                ),
                t,
            ))
            .await
            .unwrap()
            .into_inner();
        assert_eq!(schema.server_side_session_id, server_session);
        let tree = c
            .analyze_plan(authorized(
                analyze(
                    &session,
                    ar::Analyze::TreeString(ar::TreeString {
                        plan: Some(emp_plan()),
                        level: None,
                    }),
                ),
                t,
            ))
            .await
            .unwrap()
            .into_inner();
        let Some(sc::analyze_plan_response::Result::TreeString(tree)) = tree.result else {
            panic!("no tree string")
        };
        assert_eq!(
            tree.tree_string,
            "root\n |-- name: string (nullable = false)\n |-- salary: integer (nullable = true)\n"
        );
        let explained = c
            .analyze_plan(authorized(
                analyze(
                    &session,
                    ar::Analyze::Explain(ar::Explain {
                        plan: Some(emp_plan()),
                        explain_mode: ar::explain::ExplainMode::Simple as i32,
                    }),
                ),
                t,
            ))
            .await
            .unwrap()
            .into_inner();
        let Some(sc::analyze_plan_response::Result::Explain(x)) = explained.result else {
            panic!("no explain")
        };
        assert!(x.explain_string.contains("=="), "{}", x.explain_string);
        // The plan shown leaves out the policy's expressions.
        assert!(!x.explain_string.contains("'eng'"), "{}", x.explain_string);
        let version = c
            .analyze_plan(authorized(
                analyze(&session, ar::Analyze::SparkVersion(ar::SparkVersion {})),
                t,
            ))
            .await
            .unwrap()
            .into_inner();
        assert!(matches!(
            version.result,
            Some(sc::analyze_plan_response::Result::SparkVersion(v)) if v.version == "4.3.0"
        ));

        // Config: what the client reads; changes are refused.
        let get = |op: sc::config_request::operation::OpType| sc::ConfigRequest {
            session_id: session.clone(),
            client_type: Some(CLIENT.into()),
            operation: Some(sc::config_request::Operation { op_type: Some(op) }),
            ..Default::default()
        };
        use sc::config_request as cr;
        let pairs = c
            .config(authorized(
                get(cr::operation::OpType::GetWithDefault(cr::GetWithDefault {
                    pairs: vec![sc::KeyValue {
                        key: "spark.sql.execution.pyspark.binaryAsBytes".into(),
                        value: Some("false".into()),
                    }],
                })),
                t,
            ))
            .await
            .unwrap()
            .into_inner()
            .pairs;
        assert_eq!(pairs[0].value.as_deref(), Some("true"));
        let set = c
            .config(authorized(
                get(cr::operation::OpType::Set(cr::Set {
                    pairs: vec![sc::KeyValue {
                        key: "spark.sql.ansi.enabled".into(),
                        value: Some("false".into()),
                    }],
                    silent: None,
                })),
                t,
            ))
            .await
            .unwrap_err();
        assert_eq!(spark_code(&set).0, "LAKESPACE_FEATURE_UNSUPPORTED");

        // SP-002 / SP-024: malformed, oversized and unserved plans are
        // refused with the LakeSpace code and the exception the client raises.
        let nested = |n: usize| {
            let mut deep = table("emp", 3);
            for _ in 0..n {
                deep = filter(deep, call("isnotnull", vec![col("name")]));
            }
            plan(deep)
        };
        // Deeper than the protobuf decoder's recursion limit: refused
        // before LakeSpace reads it, and the gateway keeps serving.
        let e = responses(&mut c, authorized(execute(&session, nested(64), None), t))
            .await
            .unwrap_err();
        assert!(e.message().contains("recursion limit"), "{e:?}");
        let sql = sc::Plan {
            op_type: Some(sc::plan::OpType::Command(sc::Command {
                // `spark.sql(...)`, as the 4.x client sends it.
                command_type: Some(sc::command::CommandType::SqlCommand(sc::SqlCommand {
                    input: Some(sc::Relation {
                        common: None,
                        rel_type: Some(RelType::Sql(sc::Sql {
                            query: "select 1".into(),
                            ..Default::default()
                        })),
                    }),
                    ..Default::default()
                })),
            })),
        };
        let range = plan(sc::Relation {
            common: None,
            rel_type: Some(RelType::Range(sc::Range {
                start: Some(0),
                end: 3,
                step: 1,
                num_partitions: None,
            })),
        });
        for (bad, class, exception) in [
            (
                sc::Plan { op_type: None },
                "LAKESPACE_SYNTAX_ERROR",
                "org.apache.spark.sql.connect.common.InvalidPlanInput",
            ),
            (
                nested(40),
                "LAKESPACE_SYNTAX_ERROR",
                "org.apache.spark.sql.connect.common.InvalidPlanInput",
            ),
            (
                sql,
                "LAKESPACE_FEATURE_UNSUPPORTED",
                "java.lang.UnsupportedOperationException",
            ),
            (
                range,
                "LAKESPACE_FEATURE_UNSUPPORTED",
                "java.lang.UnsupportedOperationException",
            ),
            (
                plan(table("lakespace.hr.pay", 4)),
                "LAKESPACE_PERMISSION_DENIED",
                "org.apache.spark.sql.AnalysisException",
            ),
        ] {
            let e = responses(&mut c, authorized(execute(&session, bad, None), t))
                .await
                .unwrap_err();
            assert_eq!(spark_code(&e), (class.into(), exception.into()), "{e:?}");
            assert!(e.metadata().get("lakespace-code").is_some());
        }

        // SP-019: no token, another assertion on this session, another
        // user, another Spark line, and a new session on a spent assertion.
        let e = responses(
            &mut c,
            authorized(execute(&session, emp_plan(), None), None),
        )
        .await
        .unwrap_err();
        assert_eq!(e.code(), Code::Unauthenticated);
        let bob = sign(&key, "k1", &claims("alice", "user", "analyst", "sc-2"));
        let e = responses(
            &mut c,
            authorized(execute(&session, emp_plan(), None), Some(&bob)),
        )
        .await
        .unwrap_err();
        assert_eq!(e.code(), Code::Unauthenticated);
        let mut other_user = execute(&session, emp_plan(), None);
        other_user.user_context = Some(sc::UserContext {
            user_id: "bob".into(),
            ..Default::default()
        });
        let e = responses(&mut c, authorized(other_user, t))
            .await
            .unwrap_err();
        assert_eq!(e.code(), Code::PermissionDenied);
        let mut old = execute(&session, emp_plan(), None);
        old.client_type = Some("_SPARK_CONNECT_PYTHON spark/3.5.3".into());
        let e = responses(&mut c, authorized(old, t)).await.unwrap_err();
        assert_eq!(spark_code(&e).0, "LAKESPACE_FEATURE_UNSUPPORTED");
        let elsewhere = uuid::Uuid::new_v4().to_string();
        let e = responses(&mut c, authorized(execute(&elsewhere, emp_plan(), None), t))
            .await
            .unwrap_err();
        assert_eq!(e.code(), Code::Unauthenticated);
        let mut stale = execute(&session, emp_plan(), None);
        stale.client_observed_server_side_session_id = Some("another".into());
        let e = responses(&mut c, authorized(stale, t)).await.unwrap_err();
        assert_eq!(e.code(), Code::FailedPrecondition);

        // Interrupt and release: the session's operations, then the session.
        let interrupted = c
            .interrupt(authorized(
                sc::InterruptRequest {
                    session_id: session.clone(),
                    client_type: Some(CLIENT.into()),
                    interrupt_type: sc::interrupt_request::InterruptType::All as i32,
                    ..Default::default()
                },
                t,
            ))
            .await
            .unwrap()
            .into_inner();
        assert_eq!(interrupted.server_side_session_id, server_session);
        c.release_session(authorized(
            sc::ReleaseSessionRequest {
                session_id: session.clone(),
                client_type: Some(CLIENT.into()),
                ..Default::default()
            },
            t,
        ))
        .await
        .unwrap();
        // Released: its spent assertion cannot open it again.
        let e = responses(&mut c, authorized(execute(&session, emp_plan(), None), t))
            .await
            .unwrap_err();
        assert_eq!(e.code(), Code::Unauthenticated);
    });

    drop(rt);
    let pid = child.id().to_string();
    assert!(
        Command::new("kill")
            .args(["-TERM", &pid])
            .status()
            .unwrap()
            .success()
    );
    assert!(exited(&mut child).success());
    let audit = child.take_stderr();
    let records: Vec<serde_json::Value> = audit
        .lines()
        .filter_map(|l| l.strip_prefix("lakespace-gateway audit: "))
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    let spark: Vec<_> = records
        .iter()
        .filter(|r| r["protocol"] == "spark_connect")
        .collect();
    // Each operation that ran, each refused plan, and the release.
    assert!(
        spark.iter().any(|r| r["event"] == "spark_operation"
            && r["principal"] == "alice"
            && r["role"] == "analyst"
            && r["plan_digest"].as_str().is_some_and(|d| d.len() == 64)
            && r["query_id"].is_string()),
        "{audit}"
    );
    assert!(
        spark
            .iter()
            .any(|r| r["event"] == "statement" && r["outcome"] == "refused"),
        "{audit}"
    );
    assert!(
        spark.iter().any(|r| r["event"] == "session_closed"),
        "{audit}"
    );
    // Another token on a bound Spark session is audited, not verified.
    assert!(
        records.iter().any(|r| r["event"] == "sign_in"
            && r["outcome"] == "refused"
            && r["reason"] == "spark_session_bound"
            && r["protocol"] == "spark_connect"),
        "{audit}"
    );
    assert!(
        records.iter().any(|r| r["event"] == "sign_in"
            && r["outcome"] == "refused"
            && r["reason"] == "replayed"),
        "{audit}"
    );
    // The audit never carries a JWS (base64url JSON starts `eyJ`).
    assert!(!audit.contains("eyJ"), "{audit}");
    std::fs::remove_dir_all(&dir).ok();
}

/// SP-001 over Iceberg v3 through the catalog stack: the planner principal
/// reads with vended credentials, and the analyst's row filter and mask
/// apply to what Spark Connect returns.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn spark_connect_reads_iceberg_v3_under_the_policy() {
    use ::iceberg::Catalog;
    use ::iceberg::spec::FormatVersion;
    use lakespace_iceberg::{StorageProfiles, catalog};
    use lakespace_iceberg_write::intent::IntentStore;
    use lakespace_iceberg_write::rest::RestCommitPort;
    use lakespace_iceberg_write::txn::Coordinator;
    use lakespace_testkit::catalog_stack::{CatalogStack, PLANNER, WRITER};
    use lakespace_testkit::write_support::{WRITE_NS, fresh_table};

    let stack = CatalogStack::load();
    let writer = catalog::connect(&stack.catalog_config(WRITER))
        .await
        .unwrap();
    let c = Coordinator {
        port: Arc::new(
            RestCommitPort::connect(&stack.catalog_config(WRITER))
                .await
                .unwrap(),
        ),
        store: IntentStore::postgres(&stack.engine_db_config())
            .await
            .unwrap(),
        profiles: StorageProfiles::new()
            .with_profile("lake_write", stack.vended_profile(WRITER, None)),
        profile: "lake_write".into(),
    };
    let ns = ::iceberg::NamespaceIdent::new(WRITE_NS.into());
    if !writer.namespace_exists(&ns).await.unwrap() {
        writer
            .create_namespace(&ns, Default::default())
            .await
            .unwrap();
    }
    let name = format!("spark_{}", uuid::Uuid::now_v7().simple());
    fresh_table(&writer, &name, FormatVersion::V3).await;
    super::iceberg_stack::append(&c, &format!("{WRITE_NS}.{name}"), 0..8).await;

    let dir = dir();
    let key = Ed25519KeyPair::generate().unwrap();
    let read = stack.catalog_config(PLANNER);
    let t = format!("lake.{WRITE_NS}.{name}");
    // For a manual run of the PySpark client over the same table.
    println!("spark connect iceberg table: {t}");
    let text = serde_json::json!({
        "listen": "127.0.0.1:0",
        "databases": [{"name": "lake", "iceberg": {
            "uri": read.uri, "warehouse": read.warehouse,
            "credential": read.credential, "scope": read.scope,
            "lake_root": stack.lake_root(),
            "storage": {"s3.region": "us-east-1", "s3.path-style-access": "true"}}}],
        "users": [{"name": "alice", "salt": "0a0b",
                   "password_sha256": password_hash("0a0b", "alice-pw"),
                   "default_role": "analyst", "roles": ["analyst"]}],
        "roles": [{"name": "analyst", "grants": [{"table": t,
                   "row_filter": "region = 'north'", "masks": {"qty": "NULL"}}]}],
        "assertion_keys": {"k1": STANDARD.encode(key.public_key().as_ref())},
    });
    let path = dir.join("gateway.json");
    std::fs::write(&path, text.to_string()).unwrap();
    let (_child, address) = start(&path);

    let channel = Channel::from_shared(format!("http://{address}"))
        .unwrap()
        .connect()
        .await
        .unwrap();
    let mut client = SparkConnectServiceClient::new(channel);
    let token = sign(&key, "k1", &claims("alice", "user", "analyst", "sc-ice"));
    let session = uuid::Uuid::new_v4().to_string();
    // spark.table(t).filter(col("id") >= 2).select("id", "region", "qty")
    let ge_two = call(
        ">=",
        vec![
            col("id"),
            e(ExprType::Literal(Literal {
                literal_type: Some(L::Long(2)),
                data_type: None,
            })),
        ],
    );
    let selected = plan(sc::Relation {
        common: None,
        rel_type: Some(RelType::Project(Box::new(sc::Project {
            input: Some(Box::new(filter(table(&t, 1), ge_two))),
            expressions: vec![col("id"), col("region"), col("qty")],
        }))),
    });
    let out = responses(
        &mut client,
        authorized(execute(&session, selected, None), Some(&token)),
    )
    .await
    .unwrap();
    // Rows 0..8, region north for id % 4 == 0: ids 4 (0 is filtered by
    // the plan), qty masked.
    let mut got = arrow_rows(&out);
    got.sort();
    assert_eq!(got, ["4|north|NULL"]);
    std::fs::remove_dir_all(&dir).ok();
}
