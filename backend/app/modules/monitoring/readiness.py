"""Production readiness audit: read-only findings against the running gateway.

The audit answers the operator's question *"is this deployment production
grade right now?"* without changing anything. It uses this status vocabulary:

- ``PASS``          — proven good from inside LakeSpace.
- ``NEEDS_CHANGE``  — a real gap the operator can fix.
- ``BLOCKED``       — a condition that makes production operation unsafe.
- ``REVIEW``        — cannot be proven from inside LakeSpace (external gates:
  failure domains, firewall, alert delivery); surfaced, never silently passed.

The last category matters: an audit that reports "all green" by omitting what it
cannot see is worse than no audit. These gates are always emitted so a reader
knows what remains unproven.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

#: Valid finding statuses, highest-severity first for summarisation.
STATUSES = ("BLOCKED", "NEEDS_CHANGE", "REVIEW", "PASS")


@dataclass
class Finding:
    """One audit observation, tied to a category and (optionally) a node."""

    category: str
    name: str
    status: str
    detail: str
    node: str | None = None

    def __post_init__(self) -> None:
        if self.status not in STATUSES:
            raise ValueError(f"Unknown finding status: {self.status!r}")

    def as_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "category": self.category,
            "name": self.name,
            "status": self.status,
            "detail": self.detail,
        }
        if self.node:
            out["node"] = self.node
        return out


def external_gate_findings(
    metrics_ready: bool = True,
) -> list[Finding]:
    """Gates LakeSpace cannot prove from inside the engine.

    Always emitted as ``REVIEW``. The lab's acceptance run makes the same
    distinction; omitting them would let an audit read as fully green while
    real production prerequisites are unverified.
    """
    prefix = (
        "LakeSpace metrics are readable, but "
        if metrics_ready
        else "Metrics were not fully verified; "
    )
    return [
        Finding(
            "monitoring",
            "External alert delivery",
            "REVIEW",
            prefix
            + "collection, retention and alert routing to an on-call channel "
            "must be proven separately.",
        ),
        Finding(
            "infrastructure",
            "Failure domains / anti-affinity",
            "REVIEW",
            "Physical host, rack, datastore and power separation cannot be "
            "proven from inside the engine.",
        ),
        Finding(
            "network-security",
            "Firewall / VLAN / fabric policy",
            "REVIEW",
            "Upstream ACLs, VLANs, MTU and approved exposure cannot be "
            "certified by a SQL read.",
        ),
        Finding(
            "capacity",
            "Capacity / load test",
            "REVIEW",
            "Sizing must be proven with representative ingest and query "
            "concurrency, retention, compaction and growth tests.",
        ),
        Finding(
            "operations",
            "HA client endpoint",
            "REVIEW",
            "Client/load-balancer failover, reconnect/retry and removal of "
            "frontend single points of failure need an application-path test.",
        ),
        Finding(
            "operations",
            "Runbooks / change approval",
            "REVIEW",
            "Backup recovery, node replacement, incident handling, patching "
            "and rollback runbooks require operator/change-control approval.",
        ),
    ]


def summarize(findings: list[Finding]) -> dict[str, Any]:
    """Roll findings up into a single verdict.

    Precedence: any BLOCKED fails the audit; then NEEDS_CHANGE; then REVIEW
    keeps it pending; only an all-PASS set is a pass.
    """
    counts = {s: sum(1 for f in findings if f.status == s) for s in STATUSES}
    if counts["BLOCKED"]:
        result = "PRODUCTION_ACCEPTANCE_BLOCKED"
    elif counts["NEEDS_CHANGE"]:
        result = "PRODUCTION_ACCEPTANCE_NEEDS_CHANGE"
    elif counts["REVIEW"]:
        result = "PRODUCTION_ACCEPTANCE_PENDING"
    else:
        result = "PRODUCTION_ACCEPTANCE_PASSED"
    return {"counts": counts, "result": result}


@dataclass
class GatewayAuditInput:
    """What the readiness audit observes of the LakeSpace gateway, as the caller.

    ``serving`` is the gateway's ``Ready`` action. ``metrics_readable`` is
    whether the caller's own session read the gateway's metrics, which only
    ``ACCOUNTADMIN`` may; ``None`` when the gateway was not serving.
    """

    serving: bool
    metrics_readable: bool | None = None


def build_gateway_report(data: GatewayAuditInput) -> dict[str, Any]:
    """The readiness report on the LakeSpace engine.

    What it can prove is that the gateway serves and that its metrics are
    readable; the single gateway on one host, off-host recovery and the
    external gates stay ``REVIEW``.
    """
    findings = [
        Finding(
            "membership",
            "Gateway serving",
            "PASS" if data.serving else "BLOCKED",
            "The LakeSpace gateway answers its readiness check."
            if data.serving
            else "The LakeSpace gateway does not answer its readiness check.",
        ),
        Finding(
            "membership",
            "Gateway replicas",
            "REVIEW",
            "This release runs one gateway on one host; cross-host high "
            "availability is not established.",
        ),
    ]
    if data.metrics_readable is not None:
        findings.append(Finding(
            "monitoring",
            "Gateway metrics",
            "PASS" if data.metrics_readable else "REVIEW",
            "The gateway's metrics are readable."
            if data.metrics_readable
            else "The gateway's metrics could not be read; only ACCOUNTADMIN may read them.",
        ))
    findings.append(Finding(
        "backup",
        "Off-host recovery",
        "REVIEW",
        "Recovery of the catalog and the table storage from an off-host copy "
        "must be proven with a restore drill.",
    ))
    findings += external_gate_findings(metrics_ready=bool(data.metrics_readable))
    return {
        "metadata": {
            "cluster_id": None,
            "version": None,
            "generated_at": datetime.now(UTC).isoformat(),
            "engine_reachable": data.serving,
        },
        "findings": [f.as_dict() for f in findings],
        **summarize(findings),
    }
