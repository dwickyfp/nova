"""Redaction and classification for the engine workload corpus (C1 S2)."""

from __future__ import annotations

import json

import pytest

from tests.benchmark.engine import extract_corpus
from tests.benchmark.engine.corpus import (
    WORKLOAD_CLASSES,
    Corpus,
    RedactionRefused,
    classify,
    percentile,
    redact,
    shape_id,
    tables,
)


def test_literals_are_replaced_and_structure_kept() -> None:
    shape = redact(
        "select region, sum(amount) from sales.orders "
        "where customer = 'Alice Smith' and total > 12.50 and code = \"X1\" "
        "group by region order by 2 desc limit 10"
    )
    assert "Alice" not in shape and "12.50" not in shape and "X1" not in shape
    assert shape == (
        "SELECT region , SUM ( amount ) FROM sales . orders WHERE customer = ?s "
        "AND total > ?n AND code = ?s GROUP BY region ORDER BY ?n DESC LIMIT 10"
    )


@pytest.mark.parametrize(
    ("sql", "secret"),
    [
        ("SELECT 1 -- owner is bob@example.com\n", "bob@example.com"),
        ("SELECT /* call 555-0100 */ 1", "555-0100"),
        ("SELECT /*+ SET_VAR(query_timeout=77) */ a FROM t", "77"),
        ("SELECT X'DEADBEEF'", "DEADBEEF"),
        ("SELECT a FROM t WHERE ts > DATE '2026-03-04'", "2026-03-04"),
        ("SELECT a FROM t WHERE n = 1e9", "1e9"),
        ("SELECT a FROM t WHERE s = 'it''s'", "it"),
        ("SELECT a FROM t WHERE s = 'Ünïcødé'", "Ünïcødé"),
    ],
)
def test_comments_hints_and_every_literal_kind_are_removed(sql: str, secret: str) -> None:
    assert secret not in redact(sql)


def test_in_lists_of_any_length_share_one_shape() -> None:
    short = redact("SELECT a FROM t WHERE b IN (1, 2)")
    long = redact("SELECT a FROM t WHERE b IN (3, 4, 5, 6, 7)")
    assert short == long == "SELECT a FROM t WHERE b IN ( ?list )"
    assert shape_id(short) == shape_id(long)


def test_limit_and_offset_counts_are_kept_but_other_integers_are_not() -> None:
    shape = redact("SELECT a FROM t WHERE id = 42 LIMIT 100 OFFSET 20")
    assert "42" not in shape and shape.endswith("LIMIT 100 OFFSET 20")


@pytest.mark.parametrize(
    ("sql", "reason"),
    [
        ("", "empty"),
        ("   ", "empty"),
        ("SELECT 'unterminated", "unlexable"),
        ("CREATE USER u IDENTIFIED BY 'p4ss'", "credential"),
    ],
)
def test_statements_that_could_leak_are_refused(sql: str, reason: str) -> None:
    with pytest.raises(RedactionRefused) as refused:
        redact(sql)
    assert refused.value.reason == reason


@pytest.mark.parametrize(
    ("sql", "expected"),
    [
        ("SELECT count(*) FROM t WHERE d > '2026-01-01'", "kpi"),
        ("SELECT c, sum(x) FROM t GROUP BY c ORDER BY 2 DESC LIMIT 5", "top_k"),
        ("SELECT date_trunc('month', d), sum(x) FROM t GROUP BY 1", "time_intelligence"),
        ("SELECT c, sum(x) FROM t WHERE a = 'x' AND b IN (1,2) GROUP BY c", "crossfilter"),
        ("SELECT c, count(*) FROM t GROUP BY c", "grouped_aggregate"),
        ("SELECT * FROM t WHERE id = 7 LIMIT 50", "drill"),
        ("SELECT * FROM t LIMIT 100", "scan_preview"),
        ("SELECT * FROM information_schema.tables WHERE table_schema = 'x'",
         "catalog_metadata"),
        ("SELECT current_role()", "session_probe"),
        ("INSERT INTO a SELECT * FROM b", "etl"),
        ("CREATE TABLE a AS SELECT * FROM b", "etl"),
        ("CREATE MATERIALIZED VIEW mv REFRESH ASYNC AS SELECT 1", "etl"),
        ("INSERT INTO a VALUES (1, 'x')", "dml"),
        ("UPDATE a SET b = 1 WHERE c = 2", "dml"),
        ("CREATE TABLE a (b INT)", "ddl"),
        ("SHOW TABLES", "metadata_session"),
        ("BEGIN", "transaction"),
    ],
)
def test_classification(sql: str, expected: str) -> None:
    assert classify(redact(sql)) == expected
    assert expected in WORKLOAD_CLASSES


def test_tables_are_read_from_relations() -> None:
    shape = redact("SELECT * FROM db.s.a JOIN b ON a.x = b.x WHERE y IN (SELECT y FROM c)")
    assert tables(shape) == ("db.s.a", "b", "c")


def test_percentile_is_nearest_rank() -> None:
    assert percentile([], 0.5) is None
    assert percentile([5.0, 1.0, 3.0, 2.0, 4.0], 0.5) == 3.0
    assert percentile([float(i) for i in range(1, 101)], 0.95) == 95.0


def test_corpus_folds_rows_and_never_keeps_identity_columns() -> None:
    corpus = Corpus()
    corpus.extend([
        {"sql_text": "SELECT count(*) FROM t WHERE a = 'one'", "status": "SUCCESS",
         "duration_ms": 10, "file_id": "f1", "event_time": "2026-10-02T00:00:00Z",
         "user_name": "alice", "session_id": "s-1"},
        {"sql_text": "SELECT count(*) FROM t WHERE a = 'two'", "status": "ERROR",
         "duration_ms": 30, "file_id": None, "event_time": "2026-11-05T00:00:00Z"},
        {"sql_text": "CREATE USER u IDENTIFIED BY 'x'", "status": "SUCCESS"},
    ])
    records = corpus.records()
    assert len(records) == 1
    record = records[0]
    assert record["executions"] == 2 and record["errors"] == 1
    assert record["from_worksheet"] == 1
    assert record["first_month"] == "2026-10" and record["last_month"] == "2026-11"
    dumped = json.dumps(records)
    assert "alice" not in dumped and "s-1" not in dumped and "one" not in dumped
    summary = corpus.summary()
    assert summary["rows_read"] == 3 and summary["rows_kept"] == 2
    assert summary["rows_dropped"] == {"credential": 1}
    assert summary["classes"]["kpi"]["share"] == 1.0


def test_extractor_reads_only_the_allowed_columns() -> None:
    assert set(extract_corpus.COLUMNS) == {
        "sql_text", "status", "duration_ms", "file_id", "event_time",
    }


def test_extractor_writes_corpus_and_summary(tmp_path) -> None:
    corpus = Corpus()
    corpus.add({"sql_text": "SELECT 1", "status": "SUCCESS", "duration_ms": 1})
    extract_corpus.write(corpus, tmp_path)
    lines = (tmp_path / "corpus.jsonl").read_text().splitlines()
    assert json.loads(lines[0])["workload_class"] == "session_probe"
    assert json.loads((tmp_path / "summary.json").read_text())["distinct_shapes"] == 1


def _write_clean(tmp_path) -> Corpus:
    corpus = Corpus()
    corpus.extend([
        {"sql_text": "SELECT a FROM t WHERE ip = '10.1.2.3' LIMIT 5", "status": "SUCCESS",
         "duration_ms": 3, "event_time": "2026-11-01T00:00:00Z"},
        {"sql_text": "SELECT * FROM t WHERE mail = 'bob@example.com'", "status": "SUCCESS"},
    ])
    extract_corpus.write(corpus, tmp_path)
    return corpus


def test_verify_accepts_a_redacted_extraction(tmp_path) -> None:
    from tests.benchmark.engine import verify_corpus

    _write_clean(tmp_path)
    assert verify_corpus.verify(tmp_path, []) == []
    assert verify_corpus.main([str(tmp_path)]) == 0


def test_verify_flags_identity_fields_literals_and_patterns(tmp_path, capsys) -> None:
    from tests.benchmark.engine import verify_corpus

    _write_clean(tmp_path)
    path = tmp_path / "corpus.jsonl"
    record = json.loads(path.read_text().splitlines()[0])
    leaked = [
        {**record, "user_name": "alice"},
        {**record, "sql": "SELECT a FROM t WHERE b = 'secret'"},
        {**record, "tables": ["t_10.0.0.1"]},
        {**record, "tables": ["owner_alice"]},
    ]
    path.write_text("\n".join(json.dumps(item) for item in leaked) + "\n")
    forbid = tmp_path / "names.txt"
    forbid.write_text("Alice\n")
    findings = verify_corpus.verify(tmp_path, ["Alice"])
    joined = "\n".join(findings)
    assert "corpus.jsonl:1" in joined and "unexpected fields" in joined
    assert "corpus.jsonl:2" in joined and "literal value in sql" in joined
    assert "corpus.jsonl:3" in joined and "ipv4" in joined
    assert "corpus.jsonl:4" in joined and "forbidden_word" in joined
    assert verify_corpus.main([str(tmp_path), "--forbid", str(forbid)]) == 1
    out = capsys.readouterr().out
    assert "alice" not in out.lower() and "secret" not in out and "10.0.0.1" not in out


def test_verify_reports_missing_files(tmp_path) -> None:
    from tests.benchmark.engine import verify_corpus

    assert verify_corpus.verify(tmp_path, []) == [
        "corpus.jsonl: missing", "summary.json: missing",
    ]


def test_only_where_values_count_towards_crossfilter() -> None:
    shape = redact(
        "SELECT a, SUM(x * (1 - d)), COUNT(*) FROM t WHERE s < DATE '2026-01-01' GROUP BY a"
    )
    assert classify(shape) == "grouped_aggregate"
