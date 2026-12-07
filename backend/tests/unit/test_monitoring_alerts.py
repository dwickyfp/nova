"""Unit tests for the production alert rule engine (monitoring/alerts.py).

No engine: the rule engine is a pure function over an ``AlertMetrics``
snapshot, so these tests pin the semantics that matter operationally:

* a threshold crossing fires the right rule at the right severity;
* ``None`` (unproven metric) yields ``unknown``, never a silent ``ok``;
* an unreachable gateway fires its own rule and marks the others unknown
  instead of pretending health;
* the summary verdict escalates critical > warning > degraded > healthy.
"""

from __future__ import annotations

from app.modules.monitoring.alerts import (
    ALERT_RULES,
    AlertMetrics,
    evaluate_rules,
    summarize,
)


def _by_id(results):
    return {r.id: r for r in results}


class TestRuleCoverage:
    def test_rule_ids_are_unique(self):
        ids = [r.id for r in ALERT_RULES]
        assert len(ids) == len(set(ids))

    def test_every_rule_has_a_known_severity(self):
        assert {r.severity for r in ALERT_RULES} <= {"critical", "warning", "info"}

    def test_rule_order_is_deterministic(self):
        first = [r.id for r in evaluate_rules(AlertMetrics())]
        second = [r.id for r in evaluate_rules(AlertMetrics())]
        assert first == second


class TestUnknownIsNotHealthy:
    def test_all_none_metrics_are_unknown(self):
        results = evaluate_rules(AlertMetrics())
        assert all(r.status == "unknown" for r in results)

    def test_an_unreachable_gateway_fires_and_the_rest_are_unknown(self):
        metrics = AlertMetrics(
            gateway_serving=False, engine_reachable=False,
            query_err_rate=0.5, query_latency_p95_ms=9000,
        )
        results = _by_id(evaluate_rules(metrics))
        assert results["lakespace_gateway_unreachable"].status == "firing"
        assert results["lakespace_gateway_unreachable"].severity == "critical"
        assert results["lakespace_query_error_rate_high"].status == "unknown"
        assert results["lakespace_query_latency_high"].status == "unknown"

    def test_absent_metric_does_not_fire(self):
        results = _by_id(evaluate_rules(AlertMetrics(gateway_serving=True)))
        assert results["lakespace_query_latency_high"].status == "unknown"


class TestQueryRules:
    def test_error_rate_above_ten_percent_fires(self):
        results = _by_id(evaluate_rules(AlertMetrics(query_err_rate=0.11)))
        assert results["lakespace_query_error_rate_high"].status == "firing"

    def test_error_rate_at_ten_percent_is_ok(self):
        results = _by_id(evaluate_rules(AlertMetrics(query_err_rate=0.10)))
        assert results["lakespace_query_error_rate_high"].status == "ok"

    def test_p95_latency_above_five_seconds_fires(self):
        results = _by_id(evaluate_rules(AlertMetrics(query_latency_p95_ms=5001)))
        assert results["lakespace_query_latency_high"].status == "firing"


class TestSummary:
    def test_healthy_when_all_ok(self):
        metrics = AlertMetrics(
            gateway_serving=True, query_err_rate=0.0, query_latency_p95_ms=100,
        )
        summary = summarize(evaluate_rules(metrics))
        assert summary["overall"] == "healthy"
        assert summary["firing"] == 0

    def test_critical_beats_warning(self):
        metrics = AlertMetrics(gateway_serving=False, query_err_rate=0.5)
        summary = summarize(evaluate_rules(metrics))
        assert summary["overall"] == "critical"
        assert summary["counts"]["critical"] == 1
        assert summary["counts"]["warning"] == 1

    def test_warning_when_no_critical(self):
        metrics = AlertMetrics(gateway_serving=True, query_latency_p95_ms=6000)
        summary = summarize(evaluate_rules(metrics))
        assert summary["overall"] == "warning"

    def test_degraded_when_only_unknown(self):
        summary = summarize(evaluate_rules(AlertMetrics()))
        assert summary["overall"] == "degraded"

    def test_unreachable_reports_unavailable(self):
        results = evaluate_rules(AlertMetrics(engine_reachable=False))
        summary = summarize(results, engine_reachable=False)
        assert summary["overall"] == "unavailable"
