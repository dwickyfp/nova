use lakespace_migrate::ddl::{KeyModel, SourceObject, SourceTable, SourceType, parse};

fn table(text: &str) -> SourceTable {
    match parse(text).unwrap() {
        SourceObject::Table(t) => t,
        other => panic!("not a table: {other:?}"),
    }
}

#[test]
fn reads_a_duplicate_key_table_and_skips_physical_clauses() {
    let t = table(
        r#"CREATE TABLE `orders` (
  `id` bigint(20) NOT NULL COMMENT "the \"order\" id",
  `region` varchar(65533) NULL COMMENT '',
  `amount` decimal(18, 2) NULL,
  `placed` datetime NULL,
  `day` date NOT NULL,
  INDEX idx_region (`region`) USING BITMAP COMMENT 'by region'
) ENGINE=OLAP
DUPLICATE KEY(`id`)
COMMENT "OLAP"
PARTITION BY RANGE(`day`)
(PARTITION p202401 VALUES [("2024-01-01"), ("2024-02-01")))
DISTRIBUTED BY HASH(`id`) BUCKETS 8
PROPERTIES (
"replication_num" = "1",
"compression" = "LZ4"
);"#,
    );
    assert_eq!(t.name, "orders");
    assert_eq!(t.engine, "OLAP");
    assert_eq!(t.model, KeyModel::Duplicate);
    let cols: Vec<_> = t
        .columns
        .iter()
        .map(|c| (c.name.as_str(), c.data_type.clone(), c.nullable))
        .collect();
    assert_eq!(
        cols,
        vec![
            ("id", SourceType::BigInt, false),
            ("region", SourceType::Varchar(Some(65533)), true),
            (
                "amount",
                SourceType::Decimal {
                    precision: 18,
                    scale: 2
                },
                true
            ),
            ("placed", SourceType::Datetime, true),
            ("day", SourceType::Date, false),
        ]
    );
}

#[test]
fn reads_nested_types_closed_by_shift_tokens() {
    let t = table(
        "CREATE TABLE db.`t` (`a` array<array<int(11)>> NULL, \
         `m` map<varchar(10),struct<x int(11), `Y` array<varchar(5)>>> NULL) \
         ENGINE=OLAP DUPLICATE KEY(`a`)",
    );
    assert_eq!(t.name, "t");
    assert_eq!(
        t.columns[0].data_type,
        SourceType::Array(Box::new(SourceType::Array(Box::new(SourceType::Int))))
    );
    assert_eq!(
        t.columns[1].data_type,
        SourceType::Map(
            Box::new(SourceType::Varchar(Some(10))),
            Box::new(SourceType::Struct(vec![
                ("x".into(), SourceType::Int),
                (
                    "Y".into(),
                    SourceType::Array(Box::new(SourceType::Varchar(Some(5))))
                ),
            ]))
        )
    );
}

#[test]
fn reads_key_models_engines_and_column_attributes() {
    let agg = table(
        "CREATE TABLE `s` (`k` int(11) NOT NULL, `total` bigint(20) SUM NULL, \
         `last` varchar(10) REPLACE NULL, `u` hll HLL_UNION NOT NULL) \
         ENGINE=OLAP AGGREGATE KEY(`k`) DISTRIBUTED BY HASH(`k`)",
    );
    assert_eq!(agg.model, KeyModel::Aggregate);
    assert_eq!(agg.columns[1].aggregate.as_deref(), Some("SUM"));
    assert_eq!(agg.columns[2].aggregate.as_deref(), Some("REPLACE"));
    assert_eq!(agg.columns[3].data_type, SourceType::Hll);

    assert_eq!(
        table("CREATE TABLE `p` (`k` int(11) NOT NULL) ENGINE=OLAP PRIMARY KEY(`k`)").model,
        KeyModel::Primary
    );
    assert_eq!(
        table("CREATE TABLE `u` (`k` int(11) NOT NULL) ENGINE=OLAP UNIQUE KEY(`k`)").model,
        KeyModel::Unique
    );
    assert_eq!(
        table("CREATE EXTERNAL TABLE `x` (`k` int(11)) ENGINE=mysql PROPERTIES (\"host\" = \"h\")")
            .engine,
        "MYSQL"
    );

    let t = table(
        "CREATE TABLE `a` (`id` bigint(20) NOT NULL AUTO_INCREMENT, \
         `n` int(11) NULL DEFAULT \"7\", `neg` int(11) NULL DEFAULT -1, \
         `at` datetime NULL DEFAULT CURRENT_TIMESTAMP, \
         `sum` int(11) NULL AS (`n` + `neg`) COMMENT 'derived', `plain` json NULL) \
         ENGINE=OLAP PRIMARY KEY(`id`)",
    );
    let flags: Vec<_> = t
        .columns
        .iter()
        .map(|c| (c.auto_increment, c.has_default, c.generated))
        .collect();
    assert_eq!(
        flags,
        vec![
            (true, false, false),
            (false, true, false),
            (false, true, false),
            (false, true, false),
            (false, false, true),
            (false, false, false),
        ]
    );
    assert_eq!(t.columns[5].data_type, SourceType::Json);
}

#[test]
fn reads_views_as_views() {
    for text in [
        "CREATE VIEW `v` (`a`) AS SELECT 1",
        "CREATE MATERIALIZED VIEW `mv` REFRESH ASYNC AS SELECT 1",
    ] {
        assert!(
            matches!(parse(text).unwrap(), SourceObject::View { .. }),
            "{text}"
        );
    }
}

#[test]
fn refuses_what_it_cannot_read_without_quoting_values() {
    for text in [
        "",
        "DROP TABLE `t`",
        "CREATE TABLE `t` (`a` int(11) NULL",
        "CREATE TABLE `t` (`a` array<int(11) NULL)",
        "CREATE TABLE `t` (`a` int(11) NULL DEFAULT \"s3cr3t-default\" SOMETHING)",
        "CREATE TABLE `t` (`a` decimal(x, 2))",
    ] {
        let e = parse(text).unwrap_err();
        assert!(!e.contains("s3cr3t"), "{e}");
    }
}
