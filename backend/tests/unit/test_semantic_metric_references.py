"""Reading a SQL file's semantic metric references (0096, frame 15f "Used by")."""

from app.modules.intelligence.metric_references import (
    MAX_REFERENCES,
    extract_metric_references,
    is_sql_file,
    reference_rows,
)


def triples(sql):
    return [(r.view, r.database, r.metric) for r in extract_metric_references(sql)]


def test_semantic_view_call_reads_only_the_metrics_clause():
    assert triples(
        "SELECT * FROM SEMANTIC_VIEW(sales_db.sv DIMENSIONS r.region "
        "METRICS t.m1, m2 WHERE x > 1)") == [("sv", "sales_db", "m1"), ("sv", "sales_db", "m2")]


def test_comments_and_strings_are_not_references():
    assert triples("-- SELECT a FROM SEMANTIC sv\n/* SEMANTIC_VIEW(sv METRICS b) */"
                   "SELECT 'METRICS c' AS x") == []


def test_select_from_semantic_reads_the_nearest_select_list():
    assert triples("WITH x AS (SELECT 1) SELECT m4 AS four, t.m5 FROM SEMANTIC \"sv\"") == [
        ("sv", None, "m4"), ("sv", None, "m5")]


def test_repeats_are_kept_once_and_the_list_is_bounded():
    sql = " UNION ALL ".join(f"SELECT m{i} FROM SEMANTIC sv" for i in range(MAX_REFERENCES + 5))
    found = triples(sql + " UNION ALL SELECT m0 FROM SEMANTIC sv")
    assert len(found) == MAX_REFERENCES and found[0] == ("sv", None, "m0")


def test_sql_files_and_rows():
    assert is_sql_file("Margin.SQL") and not is_sql_file("notes.md")
    assert reference_rows([("sv", None, "m")]).obj == [{"view_name": "sv", "db": "", "metric": "m"}]


def test_a_version_changes_the_metrics_it_drops_or_redefines():
    from app.modules.intelligence.semantic_views import _changed_metrics

    def metric(name, expression):
        return {"name": name, "expression": expression}

    before = {"metrics": [metric("a", "SUM(x)"), metric("b", "COUNT(*)"), metric("c", "MAX(y)")]}
    after = {"metrics": [metric("a", "SUM(x) - SUM(r)"), metric("c", "MAX(y)"),
                         metric("d", "MIN(y)")]}
    assert _changed_metrics(before, after) == ["a", "b"]
    assert _changed_metrics(None, after) == []
    assert _changed_metrics(before, before) == []
