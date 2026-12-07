"""Read access to the recorded AI function definitions (history before 0124)."""

from __future__ import annotations

from typing import Any
from uuid import UUID

import psycopg
from psycopg.pq import TransactionStatus

from app.modules.llm_functions.repository import ModelAliasRepository

_JOB_NAMESPACE = UUID("320f4f05-8134-4559-a0ab-f4fb4b80d854")


class FunctionRegistrationRepository:
    def __init__(self, connection: psycopg.AsyncConnection[dict[str, Any]]) -> None:
        self._connection = connection
        self._require_transaction()

    def _require_transaction(self) -> None:
        if self._connection.info.transaction_status != TransactionStatus.INTRANS:
            raise ValueError("Function registration requires an active metadata transaction")

    async def definition(self, identity: UUID) -> dict[str, Any] | None:
        self._require_transaction()
        if not isinstance(identity, UUID):
            raise ValueError("Invalid function definition identity")
        cursor = await self._connection.execute(
            "SELECT * FROM lakespace_meta.ai_function_definitions WHERE id=%s",
            (identity,),
        )
        return await cursor.fetchone()

    async def head(self, function_type: str) -> dict[str, Any] | None:
        self._require_transaction()
        ModelAliasRepository._validate_type(function_type)
        cursor = await self._connection.execute(
            "SELECT * FROM lakespace_meta.ai_function_heads WHERE function_type=%s",
            (function_type,),
        )
        return await cursor.fetchone()

    async def reconcile_changed(self) -> list[dict[str, Any]]:
        """Persist intent only; a participant worker must verify the native UDF.

        On an engine that serves the ``AI_*`` functions itself (LakeSpace) there
        is no engine function to install: nothing is recorded or queued, and
        the gateway reads the selected alias for every batch.
        """

        self._require_transaction()
        return []
