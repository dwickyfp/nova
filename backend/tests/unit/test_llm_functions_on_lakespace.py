"""The ``AI_*`` functions on the LakeSpace engine (W5 R1, R9).

The gateway answers the functions from the app's internal function API, so no
engine function is installed or observed there: an alias change queues no
registration, a registration job queued before the switch installs nothing,
and the status reports what the gateway would answer now (the selected
alias, model and provider turned on), without asking any engine.
"""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from psycopg.pq import TransactionStatus

from app.modules.llm_functions import engine_api, service
from app.modules.llm_functions.engine_api import ALIAS_OFF, PROVIDER_OFF
from app.modules.llm_functions.registrations import FunctionRegistrationRepository


@pytest.fixture
def lakespace(monkeypatch):
    engine = SimpleNamespace(serves_ai_functions=True)
    monkeypatch.setattr("app.sql_frontend.engine.current_engine", lambda: engine)
    return engine


async def test_an_alias_change_queues_no_registration(lakespace):
    connection = SimpleNamespace(
        info=SimpleNamespace(transaction_status=TransactionStatus.INTRANS),
        execute=AsyncMock(side_effect=AssertionError("no definition is recorded")),
    )

    assert await FunctionRegistrationRepository(connection).reconcile_changed() == []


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
                        AsyncMock(side_effect=AssertionError("no engine is asked")), raising=False)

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
