"""Unit tests for the production readiness audit (monitoring/readiness.py).

The gateway report is pure over a ``GatewayAuditInput`` snapshot, so these
tests pin the findings an operator relies on:

* a gateway that does not answer its readiness check blocks the audit;
* **the external gates are always emitted as REVIEW**: an audit must never
  read "all green" while backup-restore, failure domains and alert delivery
  are unproven;
* the summary verdict precedence is BLOCKED > NEEDS_CHANGE > REVIEW > PASS.
"""

from __future__ import annotations

from app.modules.monitoring.readiness import (
    GatewayAuditInput,
    build_gateway_report,
    external_gate_findings,
    summarize,
)


class TestExternalGates:
    def test_external_gates_are_always_review(self):
        findings = external_gate_findings()
        assert findings, "external gates must always be emitted"
        assert all(f.status == "REVIEW" for f in findings)

    def test_external_gates_cover_the_expected_categories(self):
        categories = {f.category for f in external_gate_findings()}
        assert {
            "monitoring",
            "infrastructure",
            "network-security",
            "capacity",
            "operations",
        } <= categories


class TestSummary:
    def _finding(self, status):
        from app.modules.monitoring.readiness import Finding

        return Finding("x", "n", status, "d")

    def test_blocked_beats_all(self):
        result = summarize(
            [self._finding("PASS"), self._finding("BLOCKED"), self._finding("REVIEW")]
        )
        assert result["result"] == "PRODUCTION_ACCEPTANCE_BLOCKED"

    def test_needs_change_after_blocked(self):
        result = summarize([self._finding("PASS"), self._finding("NEEDS_CHANGE")])
        assert result["result"] == "PRODUCTION_ACCEPTANCE_NEEDS_CHANGE"

    def test_review_makes_pending(self):
        result = summarize([self._finding("PASS"), self._finding("REVIEW")])
        assert result["result"] == "PRODUCTION_ACCEPTANCE_PENDING"

    def test_all_pass_is_passed(self):
        result = summarize([self._finding("PASS"), self._finding("PASS")])
        assert result["result"] == "PRODUCTION_ACCEPTANCE_PASSED"


class TestBuildGatewayReport:
    def test_a_serving_gateway_is_pending_due_to_external_gates(self):
        # A serving gateway cannot be "PASSED" because the external gates are
        # always REVIEW; this is the point of the audit, not a bug.
        report = build_gateway_report(GatewayAuditInput(serving=True, metrics_readable=True))
        assert report["result"] == "PRODUCTION_ACCEPTANCE_PENDING"
        assert report["metadata"]["engine_reachable"] is True

    def test_a_gateway_that_does_not_serve_blocks(self):
        report = build_gateway_report(GatewayAuditInput(serving=False))
        assert report["result"] == "PRODUCTION_ACCEPTANCE_BLOCKED"
        assert all(f["name"] != "Gateway metrics" for f in report["findings"])

    def test_unreadable_metrics_are_review(self):
        report = build_gateway_report(GatewayAuditInput(serving=True, metrics_readable=False))
        metrics = next(f for f in report["findings"] if f["name"] == "Gateway metrics")
        assert metrics["status"] == "REVIEW"

    def test_report_is_deterministic_in_finding_order(self):
        data = GatewayAuditInput(serving=True, metrics_readable=True)
        first = [f["name"] for f in build_gateway_report(data)["findings"]]
        second = [f["name"] for f in build_gateway_report(data)["findings"]]
        assert first == second
