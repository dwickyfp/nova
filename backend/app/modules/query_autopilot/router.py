from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, Field

from app.common import roles
from app.core.deps import get_current_user
from app.core.role_gates import require_active_role
from app.modules.monitoring.router import READ_ROLES
from app.modules.query_autopilot.models import Candidate, Enrollment, Policy, State
from app.modules.query_autopilot.repository import acting, repository, request_actor
from app.modules.query_autopilot.service import (
    AutopilotService,
    Conflict,
    NotFound,
    public_record,
)
from app.modules.query_autopilot.telemetry import collector

router = APIRouter()
service = AutopilotService()
Reader = Annotated[dict, Depends(require_active_role(*READ_ROLES))]


async def account_admin(user: Annotated[dict, Depends(get_current_user)]) -> dict:
    if not roles.is_account_admin(user.get("active_role")):
        await service.audit(
            user,
            "AUTHORIZE",
            "administration",
            status="DENIED",
            reason="active_ACCOUNTADMIN_required",
        )
        raise HTTPException(403, "Activate ACCOUNTADMIN to manage Query Autopilot")
    return user


Administrator = Annotated[dict, Depends(account_admin)]
Collection = Literal[
    "families",
    "incidents",
    "opportunities",
    "experiments",
    "actions",
    "outcomes",
    "evidence",
    "baselines",
    "rollups",
    "enrollments",
    "jobs",
]


class Mutation(BaseModel):
    candidate_version: int = Field(ge=1)
    idempotency_key: str = Field(min_length=8, max_length=128, pattern=r"^[a-zA-Z0-9_-]+$")


@router.get("/overview")
async def overview(user: Reader):
    with acting(request_actor(user)):
        policy = await service.policy()
        counts = {
            kind: await repository.count(kind)
            for kind in ("families", "incidents", "opportunities", "experiments", "actions")
        }
        # Suggestions per state, so the tab can count Open, Applied and
        # Dismissed without reading every page.
        opportunity_states = await repository.count_by_state("opportunities")
    return {
        "policy": policy,
        "counts": counts,
        "opportunity_states": opportunity_states,
        "collection": collector.health(),
        "collection_scope": "this_backend_process",
        "latency_basis": "lakespace_total_ms",
        "engine_time_availability": "requires_profile_evidence",
    }


@router.get("/policies")
async def policy(user: Reader):
    with acting(request_actor(user)):
        return await service.policy()


@router.put("/policies")
async def update_policy(body: Policy, user: Administrator):
    try:
        return await service.save_policy(body, user)
    except Conflict as exc:
        raise HTTPException(409, str(exc)) from None


@router.put("/enrollments/{identifier}")
async def update_enrollment(identifier: str, body: Enrollment, user: Administrator):
    if identifier != body.id:
        raise HTTPException(400, "Enrollment identity does not match the path")
    try:
        return await service.save_enrollment(body, user)
    except Conflict as exc:
        raise HTTPException(409, str(exc)) from None
    except ValueError as exc:
        await service.audit(
            user, "ENROLL", identifier, status="DENIED", reason="enrollment_validation_failed"
        )
        raise HTTPException(400, str(exc)) from None


@router.post("/opportunities", status_code=201)
async def propose(body: Candidate, user: Administrator):
    try:
        return await service.save_candidate(body, user)
    except Conflict as exc:
        raise HTTPException(409, str(exc)) from None
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from None


@router.post("/opportunities/{identifier}/send")
async def send_to_owner(identifier: str, body: Mutation, user: Administrator, response: Response):
    """Send an open suggestion to the person it runs as; their bell shows it.

    Declared before the generic operation route so ``send`` is not read as one.
    """
    try:
        record, created = await service.send_to_owner(
            identifier,
            version=body.candidate_version,
            idempotency_key=body.idempotency_key,
            user=user,
        )
    except NotFound as exc:
        raise HTTPException(404, str(exc)) from None
    except Conflict as exc:
        raise HTTPException(409, str(exc)) from None
    response.status_code = 201 if created else 200
    return record


@router.post("/opportunities/{identifier}/{operation}", status_code=202)
async def mutate(
    identifier: str,
    operation: Literal["experiment", "approve", "reject", "apply"],
    body: Mutation,
    user: Administrator,
):
    try:
        return await service.mutate(
            identifier,
            operation,
            version=body.candidate_version,
            idempotency_key=body.idempotency_key,
            user=user,
        )
    except Conflict as exc:
        raise HTTPException(409, str(exc)) from None
    except ValueError as exc:
        await service.audit(
            user,
            operation.upper(),
            identifier,
            status="DENIED",
            reason="operation_validation_failed",
        )
        raise HTTPException(400, str(exc)) from None


@router.get("/{collection}")
async def listing(
    collection: Collection,
    user: Reader,
    after: str = "",
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    family_id: str | None = None,
    cohort_id: str | None = None,
    state: Annotated[list[State] | None, Query()] = None,
):
    with acting(request_actor(user)):
        rows = await repository.page(
            collection,
            after=after,
            limit=limit + 1,
            family_id=family_id,
            cohort_id=cohort_id,
            state=[item.value for item in state] if state else None,
        )
        items = rows[:limit]
        if collection == "opportunities":
            items = await service.suggestions(items)
    return {
        "items": [public_record(row) for row in items],
        "next_cursor": rows[limit - 1]["id"] if len(rows) > limit else None,
    }


@router.get("/{collection}/{identifier}")
async def detail(collection: Collection, identifier: str, user: Reader):
    with acting(request_actor(user)):
        record = await repository.get(collection, identifier)
        if record is not None and collection == "opportunities":
            [record] = await service.suggestions([record])
    if record is None:
        raise HTTPException(404, "Record not found")
    return public_record(record)
