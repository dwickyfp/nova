"""The gateway's analysis of semantic expressions (R11, ``lakespace-expressions/1``)
as the Python client reads it: the golden file the gateway's own tests check,
byte spans, batching to the gateway's limit, and refused payloads."""

from __future__ import annotations

import copy
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.sql_frontend.engine.analysis import AnalysisFormatError
from app.sql_frontend.engine.expressions import (
    ACTION,
    FORMAT,
    MAX_EXPRESSIONS,
    REQUEST_FORMAT,
    ExpressionAnalysis,
    ExpressionColumn,
    expressions_request,
    parse_expressions,
)
from app.sql_frontend.engine.gateway import GatewaySession

GOLDEN = (
    Path(__file__).resolve().parents[3]
    / "engine/crates/lakespace-gateway/tests/fixtures/lakespace-expressions-1.json"
)


def golden() -> tuple[list[str], dict]:
    data = json.loads(GOLDEN.read_text())
    return data["expressions"], data["result"]


def test_the_golden_analysis_reads_as_typed_expressions() -> None:
    expressions, payload = golden()
    answered = parse_expressions(payload, len(expressions))
    assert answered.dialect == "lakespace-sql/1"
    ratio, whole, refused = answered.analyses

    assert [ExpressionAnalysis.column_text(expressions[0], c) for c in ratio.columns] == [
        "`o`.`amount`", "fee",
    ]
    assert ratio.columns[0].parts == ("o", "amount") and ratio.columns[0].quoted == (True, True)
    total, count = ratio.aggregates
    assert (total.function, total.distinct, total.columns) == ("SUM", False, (0, 1))
    assert total.terms == ("`o`.`amount`", "fee")
    assert (count.text, count.columns, ratio.whole) == ("COUNT(*)", (), False)

    assert whole.whole and whole.aggregates[0].distinct
    assert whole.aggregates[0].text == "sum(DISTINCT qty)"
    assert refused == ExpressionAnalysis(refused="subquery")


def test_spans_are_utf8_byte_offsets_and_replace_right_to_left() -> None:
    expression = "SUM(\"é x\") + y"
    first = ExpressionColumn(parts=("é x",), quoted=(True,), start=4, end=10)
    second = ExpressionColumn(parts=("y",), quoted=(False,), start=14, end=15)
    assert ExpressionAnalysis.column_text(expression, first) == "\"é x\""
    assert ExpressionAnalysis.column_text(expression, second) == "y"
    replaced = ExpressionAnalysis.replace_columns(
        expression, [first, second], lambda c: "`d`.`" + c.parts[-1] + "`"
    )
    assert replaced == "SUM(`d`.`é x`) + `d`.`y`"


def test_a_syntax_error_is_read_per_expression() -> None:
    payload = {"format": FORMAT, "dialect": "lakespace-sql/1", "expressions": [{"error": {
        "code": "LAKESPACE_SYNTAX_ERROR", "sqlstate": "42601", "message": "expected an expression",
        "position": {"line": 1, "column": 4},
    }}]}
    (analysis,) = parse_expressions(payload, 1).analyses
    assert analysis.error is not None and analysis.error.code == "LAKESPACE_SYNTAX_ERROR"
    assert (analysis.error.line, analysis.error.column) == (1, 4)


@pytest.mark.parametrize(
    "change",
    [
        lambda p: p.update(format="lakespace-analysis/1"),
        lambda p: p["expressions"].pop(),
        lambda p: p["expressions"][2].update(refused="dml"),
        lambda p: p["expressions"][0]["aggregates"][0].update(columns=[7]),
        lambda p: p["expressions"][0]["columns"][0].update(quoted=[True]),
        lambda p: p["expressions"][0]["columns"][0].update(start=-1),
        lambda p: p["expressions"][1].update(whole="yes"),
        lambda p: p.pop("dialect"),
    ],
)
def test_a_payload_outside_the_format_is_refused(change) -> None:
    expressions, payload = golden()
    changed = copy.deepcopy(payload)
    change(changed)
    with pytest.raises(AnalysisFormatError):
        parse_expressions(changed, len(expressions))


def test_the_request_names_its_format_and_refuses_too_many() -> None:
    assert expressions_request(["a"]) == {"format": REQUEST_FORMAT, "expressions": ["a"]}
    with pytest.raises(ValueError):
        expressions_request(["a"] * (MAX_EXPRESSIONS + 1))


def test_the_session_asks_in_batches_of_the_gateways_limit() -> None:
    asked: list[dict] = []

    def do_action(action, options):
        assert action.type == ACTION
        request = json.loads(action.body.to_pybytes())
        asked.append(request)
        answer = {"format": FORMAT, "dialect": "d1", "expressions": [
            {"columns": [], "aggregates": [], "whole": False} for _ in request["expressions"]
        ]}
        return [SimpleNamespace(body=SimpleNamespace(to_pybytes=lambda: json.dumps(answer)))]

    session = object.__new__(GatewaySession)
    session._client = SimpleNamespace(
        _flight=SimpleNamespace(do_action=do_action), _call=lambda ask, first: ask(),
    )
    session._options = lambda: None
    analyses = session.analyze_expressions([f"c{i}" for i in range(MAX_EXPRESSIONS + 3)])
    assert analyses.dialect == "d1"
    assert len(analyses.analyses) == MAX_EXPRESSIONS + 3
    assert [len(r["expressions"]) for r in asked] == [MAX_EXPRESSIONS, 3]
    assert asked[1]["expressions"] == [f"c{i}" for i in range(MAX_EXPRESSIONS, MAX_EXPRESSIONS + 3)]
