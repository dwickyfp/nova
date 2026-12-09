"""The app's answer to ``CALL SYSTEM$...`` (grammar/ddl.md section 12).

What: :func:`run_procedure` answers the two system procedures of Apache Ossie
interchange, ``SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML('<db>.<schema>',
'<yaml>' [, validate_only])`` (one row, ``status``) and
``SYSTEM$READ_OSSIE_YAML_FROM_SEMANTIC_VIEW('<db>.<schema>.<view>')`` (one
row, ``ossie_yaml``).

Why: the gateway parses the call and checks its signature, but the app keeps
semantic views, so the app answers it, as it trains ``CREATE MODEL``.

How: the statement path hands over the analysis's ``procedure`` detail with
the caller's security context. The caller acts as themself throughout: the
create asks the gateway's ``AuthorizeCreateSemanticView`` on the caller's
session and checks each source as the caller (``SemanticViewService``). A
problem is :class:`ProcedureRefused` with every YAML path it names; nothing is
stored then.
"""

from __future__ import annotations

from typing import Any

from fastapi import HTTPException

from app.modules.access_control.security_context import SecurityContext
from app.sql_frontend.engine.analysis import ProcedureCall

CREATE = "SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML"
READ = "SYSTEM$READ_OSSIE_YAML_FROM_SEMANTIC_VIEW"
#: Problems quoted in one refusal; the rest are counted.
MAX_LISTED_PROBLEMS = 20


class ProcedureRefused(ValueError):
    """The procedure could not do what was asked; the message says why."""


def caller(security: SecurityContext, session_id: str | None) -> dict[str, Any]:
    """The caller as the semantic view service takes it. The gateway holds no
    password; the caller's identity opens each session (identity assertion)."""
    role = security.active_role
    return {
        "username": security.principal,
        "active_role": role,
        "roles": [role],
        "assigned_roles": [role],
        "session_id": session_id,
        "security_context_version": security.security_context_version,
        "encrypted_password": "",
    }


def _listed(problems: list[dict[str, Any]]) -> str:
    """``path: message`` for up to :data:`MAX_LISTED_PROBLEMS` problems."""
    listed = [
        f"{p['path']}: {p['message']}" if p.get("path") else str(p.get("message"))
        for p in problems[:MAX_LISTED_PROBLEMS]
    ]
    more = len(problems) - len(listed)
    if more > 0:
        listed.append(f"and {more} more")
    return "; ".join(listed)


def _refusal(result: dict[str, Any]) -> ProcedureRefused:
    return ProcedureRefused(_listed(result.get("errors") or []) or str(result.get("status")))


def _status(result: dict[str, Any]) -> str:
    """The status row; warnings (kept but unused fields) are named after it,
    since a SQL caller sees nothing else."""
    warnings = result.get("warnings") or []
    if not warnings:
        return str(result["status"])
    return f"{result['status']} Warnings: {_listed(warnings)}"


async def run_procedure(
    call: ProcedureCall, *, security: SecurityContext, session_id: str | None,
) -> tuple[list[str], list[list[Any]]]:
    """Answer one call as the caller: its columns and its one row."""
    from app.modules.intelligence.semantic_views import semantic_view_service

    user = caller(security, session_id)
    if call.name == CREATE:
        schema, text = str(call.arguments[0]), str(call.arguments[1])
        validate_only = len(call.arguments) > 2 and call.arguments[2] is True
        result = await semantic_view_service.import_ossie(
            schema, text, user, validate_only=validate_only,
        )
        if not result["valid"] and not result["created"]:
            raise _refusal(result)
        return ["status"], [[_status(result)]]
    if call.name == READ:
        try:
            exported = await semantic_view_service.export_ossie_by_name(
                str(call.arguments[0]), user,
            )
        except HTTPException as exc:
            raise ProcedureRefused(str(exc.detail)) from None
        return ["ossie_yaml"], [[exported["yaml"]]]
    raise ProcedureRefused(f"{call.name} is not a LakeSpace system procedure")
