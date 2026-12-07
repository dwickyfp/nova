"""Validate the exact governed snapshot proof before accepting an MV trial."""

from datetime import datetime

from app.modules.query_autopilot.models import Availability, Evidence, Scope, digest


def ranger_acceptance_reason(
    record: dict | None,
    scope: Scope,
    snapshot_id: str,
    replay: str,
    now: datetime,
    *,
    family_id: str,
    execution_scope: Scope,
    snapshot_state: str | None,
) -> str | None:
    if record is None:
        return "ranger_acceptance_unavailable"
    proof = Evidence.model_validate(record)
    availability = proof.effective_availability(now)
    if availability != Availability.AVAILABLE:
        return "ranger_acceptance_" + availability.value
    if proof.kind != "ranger_acceptance" or proof.source != "patched_fe_acceptance":
        return "ranger_acceptance_provenance_unverified"
    required = {
        "scope": scope.model_dump(mode="json"),
        "snapshot_id": snapshot_id,
        "candidate_shape": digest(replay),
        "execution_scope": execution_scope.model_dump(mode="json"),
        "snapshot_state": snapshot_state,
    }
    if (
        not snapshot_state
        or proof.family_id != family_id
        or proof.cohort_id != scope.cohort_id
        or any(proof.summary.get(key) != value for key, value in required.items())
    ):
        return "ranger_acceptance_binding_changed"
    if any(proof.summary.get(key) != "PASS" for key in ("row_filter", "masking")):
        return "ranger_filter_or_mask_acceptance_unproven"
    return None


async def collect_ranger_acceptance(
    sql,
    repo,
    candidate,
    enrollment,
    replay: str,
    sandbox: Scope,
    connection,
    owned,
) -> Evidence:
    """Compare governed results on the registered snapshot under the workload identity."""

    from app.modules.query_autopilot.actions import require_native_action

    require_native_action(candidate.kind)
    raise ValueError("patched_fe_acceptance_requires_starrocks")
