"""The ``AI_*`` functions on the LakeSpace engine (W5 R1, R9).

The gateway answers the functions from the app's internal function API, so no
engine function is installed or observed there: an alias change queues no
registration, a registration job queued before the switch installs nothing,
and the status reports what the gateway would answer now (the selected
alias, model and provider turned on), without asking any engine.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from psycopg.pq import TransactionStatus

from app.modules.llm_functions import engine_api, registration_worker, service
from app.modules.llm_functions.engine_api import ALIAS_OFF, PROVIDER_OFF
from app.modules.llm_functions.registrations import FunctionRegistrationRepository
from app.sql_frontend.engine.lakespace import LakeSpaceEngine
from app.sql_frontend.engine.starrocks import StarRocksEngine


@pytest.fixture
def lakespace(monkeypatch):
    engine = SimpleNamespace(serves_ai_functions=True)
    monkeypatch.setattr("app.sql_frontend.engine.current_engine", lambda: engine)
    return engine


def test_only_the_lakespace_engine_serves_the_functions():
    assert LakeSpaceEngine.serves_ai_functions is True
    assert StarRocksEngine.serves_ai_functions is False


async def test_an_alias_change_queues_no_registration(lakespace):
    connection = SimpleNamespace(
        info=SimpleNamespace(transaction_status=TransactionStatus.INTRANS),
        execute=AsyncMock(side_effect=AssertionError("no definition is recorded")),
    )

    assert await FunctionRegistrationRepository(connection).reconcile_changed() == []


async def test_a_job_queued_before_the_switch_installs_nothing(lakespace, monkeypatch):
    payload = '{"mode": "configured"}'
    definition = {
        "function_type": "classify", "version": 2, "payload": payload,
        "digest": registration_worker._digest(payload),
    }
    registrations = SimpleNamespace(
        definition=AsyncMock(return_value=definition),
        head=AsyncMock(return_value={"version": 2}),
    )
    jobs = SimpleNamespace(
        cancel_unprepared=AsyncMock(return_value={"state": "CANCELLED"}),
        prepare=AsyncMock(side_effect=AssertionError("no intent is armed")),
    )
    monkeypatch.setattr(registration_worker, "FunctionRegistrationRepository",
                        lambda connection: registrations)
    monkeypatch.setattr(registration_worker, "JobRepository", lambda connection: jobs)
    monkeypatch.setattr(registration_worker, "render_function", lambda value: object())
    engine = SimpleNamespace(apply=AsyncMock(), stored_body=AsyncMock())

    @asynccontextmanager
    async def transaction():
        yield object()

    participant = registration_worker.AIFunctionRegistrationParticipant(
        engine=engine, transaction=transaction)
    job = {
        "id": str(uuid4()), "kind": registration_worker.JOB_KIND, "queue": "maintenance",
        "state": "LEASED", "definition_ref": uuid4(), "definition_version": 2,
        "definition_digest": definition["digest"], "lease_token": str(uuid4()),
        "lease_generation": 1, "version": 1,
    }
    monkeypatch.setattr(registration_worker.JobLease, "from_record",
                        classmethod(lambda cls, record: SimpleNamespace()))

    assert await participant.handle(job) == "CANCELLED"
    jobs.cancel_unprepared.assert_awaited_once()
    engine.apply.assert_not_awaited()
    engine.stored_body.assert_not_awaited()


async def test_the_status_is_what_the_gateway_would_answer(lakespace, monkeypatch):
    aliases = [
        {"function_type": "classify", "alias_name": "classify-default", "is_default": True,
         "provider_name": "provider", "model_name": "model"},
        {"function_type": "sentiment", "alias_name": "sentiment-default", "is_default": True,
         "provider_name": "provider", "model_name": "model"},
    ]
    answers = {
        "classify": ({"id": "a"}, None),
        "sentiment": (None, PROVIDER_OFF),
    }

    async def selected(function_type):
        return answers.get(function_type, (None, ALIAS_OFF))

    monkeypatch.setattr(service.LLMFunctionService, "list_aliases",
                        AsyncMock(return_value=aliases))
    monkeypatch.setattr(engine_api, "selected_function_alias", selected)
    monkeypatch.setattr(service.LLMFunctionService, "_connect",
                        AsyncMock(side_effect=AssertionError("no engine is asked")))

    status = {item["function_type"]: item
              for item in await service.LLMFunctionService().get_udf_status()}

    assert set(status) == set(service.UDF_TEMPLATES)
    assert status["classify"]["registered"] is True
    assert status["classify"]["error"] is None
    assert status["classify"]["alias_name"] == "classify-default"
    assert status["sentiment"]["registered"] is False
    assert status["sentiment"]["error"] == PROVIDER_OFF[1]
    assert status["filter"] == {**status["filter"], "registered": False, "alias_name": None,
                                "error": ALIAS_OFF[1]}
