"""Window helpers for Query Autopilot contention evidence: retained history and regressions."""

from __future__ import annotations

import math
from datetime import datetime, timedelta


def retained_history(value: dict, database: str, now: datetime) -> dict:
    before = value.get("phases", {}).get("uncontended", {})
    anchor = datetime.fromisoformat(value["history_anchor"])
    ids = value.get("durable_execution_ids", [])[:120]
    observations = before.get("observations", [])
    latencies = before.get("measured_latencies_ms", [])
    valid = (
        value.get("database") == database
        and value.get("statement") == "SELECT SUM(total) FROM orders"
        and value.get("wall_clock_history") is True
        and value.get("state") in {
            "COLLECTION_FAILED_CONFIGURATION_RESTORED", "CONFIGURATION_RESTORED",
            "DETECTION_COMPLETED_CONFIGURATION_RESTORED",
        }
        and before.get("results_equivalent") is True
        and value.get("snapshot_state")
        and len(ids) == len(set(ids)) == len(observations) == len(latencies) == 120
        and now - timedelta(days=7) < anchor < now - timedelta(minutes=90)
    )
    if not valid:
        raise ValueError("retained_history_unavailable")
    for index, observation in enumerate(observations):
        start = anchor + timedelta(minutes=30 * (index // 40))
        observed = datetime.fromisoformat(observation["observed_at"])
        latency = latencies[index]
        if (not start <= observed < start + timedelta(minutes=30)
                or observation.get("lakespace_execution_id") != ids[index]
                or not isinstance(latency, (int, float)) or isinstance(latency, bool)
                or not math.isfinite(latency) or latency < 0):
            raise ValueError("retained_history_binding_invalid")
    return before


def recent_window_anchor(now: datetime) -> datetime:
    anchor = now.replace(minute=30 * (now.minute // 30), second=0, microsecond=0)
    return anchor if now < anchor + timedelta(minutes=20) else anchor + timedelta(minutes=30)


def rolling_comparison_ready_at(observations: list[dict]) -> datetime:
    if len(observations) != 60:
        raise ValueError("two_complete_recent_batches_required")
    times = [datetime.fromisoformat(value["observed_at"]) for value in observations]
    if any(a > b for a, b in zip(times, times[1:], strict=False)):
        raise ValueError("recent_completion_order_unavailable")
    deadline = max(
        max(times[:30]) + timedelta(minutes=30, seconds=1),
        max(times[30:]) + timedelta(seconds=1),
    )
    if not all(deadline - timedelta(minutes=60) <= value < deadline - timedelta(minutes=30)
               for value in times[:30]) or not all(
        deadline - timedelta(minutes=30) <= value < deadline for value in times[30:]
    ):
        raise ValueError("recent_batches_cannot_form_adjacent_rolling_windows")
    return deadline


def current_regression_incidents(family: dict | None, incidents: list[dict]) -> list[dict]:
    from app.modules.query_autopilot.aggregation import window_start

    if not family or not family.get("baseline", {}).get("eligible") or not any(
        finding.get("detector") == "latency_regression"
        for finding in family.get("findings", [])
    ):
        return []
    try:
        current = window_start(datetime.fromisoformat(family["window"]))
    except (KeyError, TypeError, ValueError):
        return []
    matched = []
    for incident in incidents:
        if (incident.get("detector") != "latency_regression"
                or incident.get("family_id") != family.get("family_id")
                or incident.get("cohort_id") != family.get("cohort_id")):
            continue
        try:
            start = window_start(datetime.fromisoformat(incident["window"]))
        except (KeyError, TypeError, ValueError):
            continue
        if start == current:
            matched.append(incident)
    return matched
