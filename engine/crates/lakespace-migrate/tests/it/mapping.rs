use std::collections::BTreeSet;

use lakespace_migrate::ddl::{SourceObject, parse};
use lakespace_migrate::mapping::{Mapping, map_table};
use lakespace_sql::types::LakeSpaceType;

fn map(text: &str) -> Mapping {
    match parse(text).unwrap() {
        SourceObject::Table(t) => map_table(&t),
        other => panic!("not a table: {other:?}"),
    }
}

fn codes(m: &Mapping) -> Vec<(Option<&str>, &str)> {
    m.decisions
        .iter()
        .map(|d| (d.column.as_deref(), d.code))
        .collect()
}

#[test]
fn maps_every_exact_type() {
    let m = map(
        "CREATE TABLE `t` (`b` boolean NULL, `i` int(11) NOT NULL, `l` bigint(20) NULL, \
         `f` float NULL, `d` double NULL, `dec` decimal(38, 10) NULL, `v` varchar(20) NULL, \
         `s` string NULL, `bin` varbinary NULL, `dt` date NULL, `ts` datetime NULL, \
         `arr` array<bigint(20)> NULL, `m` map<varchar(5),double> NULL, \
         `st` struct<A int(11), b date> NULL) ENGINE=OLAP DUPLICATE KEY(`b`)",
    );
    assert!(m.is_exact(&BTreeSet::new()), "{:?}", m.decisions);
    let types: Vec<String> = m
        .columns
        .iter()
        .map(|c| c.column.data_type.to_string())
        .collect();
    assert_eq!(
        types,
        [
            "BOOLEAN",
            "INT",
            "BIGINT",
            "REAL",
            "DOUBLE",
            "DECIMAL(38,10)",
            "VARCHAR(20)",
            "VARCHAR",
            "BINARY",
            "DATE",
            "TIMESTAMP",
            "ARRAY(BIGINT)",
            "MAP(VARCHAR(5), DOUBLE)",
            "STRUCT(a INT, b DATE)",
        ]
    );
    assert!(!m.columns[1].column.nullable);
    assert!(
        m.columns_sql()
            .starts_with("b BOOLEAN, i INT NOT NULL, l BIGINT")
    );
    // VARCHAR(n) counts bytes in StarRocks; the struct field folds.
    let info: BTreeSet<_> = m.info.iter().map(|f| f.code).collect();
    assert_eq!(
        info,
        BTreeSet::from(["varchar_length", "name_folded"]),
        "{:?}",
        m.info
    );
}

#[test]
fn reports_types_without_an_exact_mapping() {
    let m = map(
        "CREATE TABLE `t` (`ti` tinyint(4) NULL, `li` largeint(40) NULL, `c` char(5) NULL, \
         `wide` decimal(76, 10) NULL, `j` json NULL, `h` hll HLL_UNION NULL, \
         `bm` bitmap BITMAP_UNION NULL, `p` percentile PERCENTILE_UNION NULL, \
         `x` ipv4 NULL, `nested` array<largeint(40)> NULL, `small` smallint(6) NULL) \
         ENGINE=OLAP DUPLICATE KEY(`ti`)",
    );
    assert_eq!(
        codes(&m),
        vec![
            (Some("ti"), "no_exact_type"),
            (Some("li"), "no_exact_type"),
            (Some("c"), "no_exact_type"),
            (Some("wide"), "no_exact_type"),
            (Some("h"), "aggregate_state_type"),
            (Some("bm"), "aggregate_state_type"),
            (Some("p"), "aggregate_state_type"),
            (Some("x"), "unknown_type"),
            (Some("nested"), "no_exact_type"),
        ]
    );
    assert!(m.decisions[8].detail.ends_with("(in [])"));
    // JSON maps to VARIANT and SMALLINT exactly (the table declares it).
    let mapped: Vec<_> = m.columns.iter().map(|c| &c.column.data_type).collect();
    assert_eq!(mapped, [&LakeSpaceType::Variant, &LakeSpaceType::SmallInt]);
    assert!(!m.is_exact(&BTreeSet::new()));
}

#[test]
fn reports_table_models_and_column_attributes() {
    let pk = map(
        "CREATE TABLE `t` (`id` bigint(20) NOT NULL AUTO_INCREMENT, \
         `n` int(11) NULL DEFAULT \"0\", `g` int(11) NULL AS (`n` + 1)) \
         ENGINE=OLAP PRIMARY KEY(`id`)",
    );
    assert_eq!(
        codes(&pk),
        vec![
            (Some("id"), "auto_increment"),
            (Some("g"), "generated_column"),
        ]
    );
    // The key and the default are dropped by rule and noted, not decided.
    let info: Vec<_> = pk
        .info
        .iter()
        .map(|d| (d.column.as_deref(), d.code))
        .collect();
    assert_eq!(
        info,
        vec![
            (None, "primary_key_dropped"),
            (Some("n"), "column_default_dropped")
        ]
    );
    // Accepted decisions leave the mapping exact; the columns still map.
    let all = BTreeSet::from(["auto_increment", "generated_column"].map(String::from));
    assert!(pk.is_exact(&all));
    assert_eq!(pk.columns.len(), 3);
    assert!(pk.all_columns_mapped());

    for (model, code) in [
        ("AGGREGATE", "aggregate_key"),
        ("UNIQUE", "unique_key"),
        ("DUPLICATE", ""),
    ] {
        let m = map(&format!(
            "CREATE TABLE `t` (`k` int(11) NOT NULL) ENGINE=OLAP {model} KEY(`k`)"
        ));
        let got: Vec<_> = m.decisions.iter().map(|d| d.code).collect();
        let want: Vec<&str> = [code].into_iter().filter(|c| !c.is_empty()).collect();
        assert_eq!(got, want, "{model}");
    }
    let ext = map("CREATE EXTERNAL TABLE `x` (`k` int(11)) ENGINE=HIVE");
    assert_eq!(codes(&ext), vec![(None, "external_table")]);
}

#[test]
fn folds_names_and_refuses_collisions() {
    let m = map(
        "CREATE TABLE `t` (`ID` bigint(20) NULL, `id` int(11) NULL, `Name` varchar(5) NULL, \
         `s` struct<a int(11), A int(11)> NULL) ENGINE=OLAP DUPLICATE KEY(`ID`)",
    );
    assert_eq!(
        codes(&m),
        vec![
            (Some("id"), "name_collision"),
            (Some("s"), "name_collision")
        ]
    );
    let names: Vec<_> = m.columns.iter().map(|c| c.column.name.as_str()).collect();
    assert_eq!(names, ["id", "name"]);
    assert_eq!(m.columns[0].source, "ID");
    assert_eq!(m.columns[0].column.data_type, LakeSpaceType::BigInt);
}

#[test]
fn json_maps_to_variant_and_the_table_maps_exactly() {
    let m = map(
        "CREATE TABLE `t` (`id` bigint(20) NOT NULL, `doc` json NULL, \
         `docs` array<json> NULL, `ok` varchar(5) NULL) ENGINE=OLAP DUPLICATE KEY(`id`)",
    );
    // Both JSON columns, nested or not, map to VARIANT: no decision, a
    // note each.
    assert!(codes(&m).is_empty(), "{:?}", m.decisions);
    let mapped: Vec<_> = m
        .columns
        .iter()
        .map(|c| (c.column.name.as_str(), c.column.data_type.to_string()))
        .collect();
    assert_eq!(
        mapped,
        [
            ("id", "BIGINT".to_owned()),
            ("doc", "VARIANT".to_owned()),
            ("docs", "ARRAY(VARIANT)".to_owned()),
            ("ok", "VARCHAR(5)".to_owned()),
        ]
    );
    let noted: Vec<_> = m
        .info
        .iter()
        .filter(|f| f.code == lakespace_migrate::mapping::JSON_AS_VARIANT)
        .map(|f| f.column.as_deref())
        .collect();
    assert_eq!(noted, [Some("doc"), Some("docs")]);
    assert!(m.is_exact(&BTreeSet::new()));
}
