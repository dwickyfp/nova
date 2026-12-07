"""Alert rules evaluated against the LakeSpace gateway's live state.

The rules read the gateway's readiness and its metrics (error ratio and p95
latency), so they need no time-series store.

Design constraints
------------------

- **Read-only.** Every rule is a pure observation.
- **No fabrication.** A metric the gateway does not expose is ``None``
  (unknown), never a manufactured zero. A rule whose inputs are unknown is
  reported as ``unknown``, not ``ok``, so "no data" never reads as "healthy".
- **Severity, not just status.** ``critical`` means no query can run;
  ``warning`` is a threshold crossing worth an operator's attention.
"""

from __future__ import annotations

import logging
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

logger = logging.getLogger(__name__)


#: Highest-first ordering used to summarise a result set.
SEVERITY_ORDER = {"critical": 0, "warning": 1, "info": 2}


@dataclass
class AlertResult:
    """Outcome of one rule against the currently observed metrics."""

    id: str
    title: str
    category: str
    severity: str
    status: str  # "firing" | "ok" | "unknown"
    value: float | int | str | None
    threshold: str
    description: str
    detail: str = ""

    def as_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "title": self.title,
            "category": self.category,
            "severity": self.severity,
            "status": self.status,
            "value": self.value,
            "threshold": self.threshold,
            "description": self.description,
            "detail": self.detail,
        }


@dataclass
class AlertMetrics:
    """Flat snapshot of every metric the rules read.

    Each attribute is ``None`` when the gateway does not expose it or the
    reader may not see it. Rules must treat ``None`` as unknown.
    """

    #: The gateway's statement error ratio and p95 time until a result is ready.
    query_err_rate: float | None = None
    query_latency_p95_ms: float | None = None

    #: Whether the gateway answers its readiness check.
    gateway_serving: bool | None = None

    #: Whether the engine itself was reachable while building the snapshot.
    engine_reachable: bool = True


# ── Rule definitions ─────────────────────────────────────────────────


@dataclass(frozen=True)
class AlertRule:
    """A single alert condition.

    ``evaluate`` receives the metric snapshot and returns ``(firing, detail)``.
    ``threshold`` is human-readable and shown in the UI. ``min_severity_metric``
    is the attribute whose absence makes the rule ``unknown``.
    """

    id: str
    title: str
    category: str
    severity: str
    description: str
    threshold: str
    metric: str
    evaluate: Callable[[Any], bool]
    detail: Callable[[Any], str]
    #: False for a rule that observes reachability itself, so it still fires
    #: when the engine cannot be reached instead of turning unknown.
    needs_engine: bool = True


def _detail_value(metric: str) -> Callable[[AlertMetrics], str]:
    def _fmt(m: AlertMetrics) -> str:
        return f"{metric}={getattr(m, metric)!r}"

    return _fmt


#: The rule set. Order is stable and used by the API for deterministic output.
ALERT_RULES: tuple[AlertRule, ...] = (
    AlertRule(
        id="lakespace_gateway_unreachable",
        title="LakeSpace gateway is not serving",
        category="membership",
        severity="critical",
        description="The gateway does not answer its readiness check; no query can run.",
        threshold="gateway ready",
        metric="gateway_serving",
        evaluate=lambda m: m.gateway_serving is False,
        detail=_detail_value("gateway_serving"),
        needs_engine=False,
    ),
    AlertRule(
        id="lakespace_query_error_rate_high",
        title="Query error rate high",
        category="query",
        severity="warning",
        description="More than 10% of statements have failed since the gateway started.",
        threshold="error rate <= 0.10",
        metric="query_err_rate",
        evaluate=lambda m: m.query_err_rate is not None and m.query_err_rate > 0.10,
        detail=lambda m: f"error_rate={m.query_err_rate:.4f}"
        if m.query_err_rate is not None
        else "error_rate=?",
    ),
    AlertRule(
        id="lakespace_query_latency_high",
        title="P95 query latency high",
        category="query",
        severity="warning",
        description="The 95th-percentile time until a result is ready exceeds 5 seconds.",
        threshold="p95 <= 5000 ms",
        metric="query_latency_p95_ms",
        evaluate=lambda m: m.query_latency_p95_ms is not None and m.query_latency_p95_ms > 5000,
        detail=_detail_value("query_latency_p95_ms"),
    ),
)


def evaluate_rules(
    metrics: AlertMetrics, rules: tuple[AlertRule, ...] = ALERT_RULES
) -> list[AlertResult]:
    """Evaluate every rule against the snapshot, preserving rule order."""
    results: list[AlertResult] = []
    for rule in rules:
        raw = getattr(metrics, rule.metric, None)
        if raw is None or (rule.needs_engine and not metrics.engine_reachable):
            results.append(
                AlertResult(
                    id=rule.id,
                    title=rule.title,
                    category=rule.category,
                    severity=rule.severity,
                    status="unknown",
                    value=None,
                    threshold=rule.threshold,
                    description=rule.description,
                    detail=f"{rule.metric} unavailable",
                )
            )
            continue
        try:
            firing = bool(rule.evaluate(metrics))
            detail = rule.detail(metrics)
        except Exception as exc:  # pragma: no cover - defensive
            logger.warning("Alert rule %s evaluation failed: %s", rule.id, exc)
            results.append(
                AlertResult(
                    id=rule.id,
                    title=rule.title,
                    category=rule.category,
                    severity=rule.severity,
                    status="unknown",
                    value=None,
                    threshold=rule.threshold,
                    description=rule.description,
                    detail=f"evaluation error: {exc}",
                )
            )
            continue
        results.append(
            AlertResult(
                id=rule.id,
                title=rule.title,
                category=rule.category,
                severity=rule.severity,
                status="firing" if firing else "ok",
                value=raw,
                threshold=rule.threshold,
                description=rule.description,
                detail=detail,
            )
        )
    return results


def summarize(results: list[AlertResult], engine_reachable: bool = True) -> dict[str, Any]:
    """Count firing alerts by severity for the UI summary card."""
    firing = [r for r in results if r.status == "firing"]
    unknown = [r for r in results if r.status == "unknown"]
    counts = {"critical": 0, "warning": 0, "info": 0}
    for r in firing:
        counts[r.severity] = counts.get(r.severity, 0) + 1
    if not engine_reachable:
        overall = "unavailable"
    elif counts["critical"]:
        overall = "critical"
    elif counts["warning"]:
        overall = "warning"
    elif unknown:
        overall = "degraded"
    else:
        overall = "healthy"
    return {
        "overall": overall,
        "firing": len(firing),
        "unknown": len(unknown),
        "counts": counts,
    }
