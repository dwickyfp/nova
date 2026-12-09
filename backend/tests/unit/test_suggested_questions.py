"""LakeStudio welcome suggestions (frames L1 and M1) come only from readable Semantic Views."""

from __future__ import annotations

import copy
from contextlib import asynccontextmanager
from pathlib import Path

import pytest

from app.modules.agents.semantic.ir import SemanticModelIR
from app.modules.agents.semantic.ossie import parse_ossie
from app.modules.intelligence import semantic_views
from app.modules.intelligence.semantic_views import semantic_view_service
from app.modules.search import suggestions

SESSION = {"encrypted_password": "enc", "session_id": "s1", "security_context_version": 1}
ANALYST = {**SESSION, "username": "alice", "active_role": "ANALYST", "assigned_roles": ["ANALYST"]}
FINANCE = {**SESSION, "username": "bob", "active_role": "FINANCE", "assigned_roles": ["FINANCE"]}


def _definition(questions: list[tuple[str, str]]) -> dict:
    text = Path("app/modules/agents/examples/lakespace_sales.ossie.yaml").read_text()
    document = copy.deepcopy(parse_ossie(text).as_dict())
    document["verified_queries"] = [
        {"verified_query_id": f"q{i}", "question": q, "semantic_plan": {"metrics": [m]}}
        for i, (q, m) in enumerate(questions)
    ]
    return document


VIEWS = {
    "v-sales": ("sales_semantic", _definition([
        ("Why did refunds rise in Surabaya last month?", "refunds"),
        ("Which cities sold the most last week?", "revenue"),
    ])),
    "v-finance": ("finance_semantic", _definition([
        ("Which product lines lost margin this quarter?", "margin"),
    ])),
    "v-payroll": ("payroll_semantic", _definition([
        ("Who earned the largest bonus this year?", "bonus"),
    ])),
}
#: Which role can read each view's sources; the source check runs as the caller.
READERS = {"v-sales": {"ANALYST", "FINANCE"}, "v-finance": {"ANALYST", "FINANCE"},
           "v-payroll": {"FINANCE"}}


@pytest.fixture
def catalog(monkeypatch):
    class Repo:
        async def list_views(self, active_only: bool = False):
            return [{"id": view_id} for view_id in VIEWS]

    @asynccontextmanager
    async def metadata(*_args, **_kwargs):
        yield Repo()

    async def get(view_id, user=None):
        return {"id": view_id, "name": VIEWS[view_id][0], "status": "ACTIVE", "active_version": 1,
                "owner_name": "steward", "visibility": "PUBLIC", "database_name": "sales"}

    async def version(view_id, version, user=None):
        definition = VIEWS[view_id][1]
        return {"status": "ACTIVE", "definition": definition,
                "fingerprint": SemanticModelIR.from_ossie(definition).fingerprint}

    async def source_access(definition, user):
        view_id = next(key for key, (_, item) in VIEWS.items() if item is definition)
        return user["active_role"] in READERS[view_id]

    async def entity_access(ir, user):
        return True

    monkeypatch.setattr(semantic_views, "intelligence_metadata", metadata)
    monkeypatch.setattr(semantic_view_service, "_get", get)
    monkeypatch.setattr(semantic_view_service, "_version", version)
    monkeypatch.setattr(semantic_view_service, "_source_access", source_access)
    monkeypatch.setattr(semantic_view_service, "_entity_access", entity_access)


async def test_suggestions_carry_their_view_and_metric_and_alternate_views(catalog):
    result = await suggestions.suggested_questions(ANALYST)
    assert [(q.question, q.view, q.metric) for q in result.questions] == [
        ("Why did refunds rise in Surabaya last month?", "sales_semantic", "refunds"),
        ("Which product lines lost margin this quarter?", "finance_semantic", "margin"),
        ("Which cities sold the most last week?", "sales_semantic", "revenue"),
    ]


async def test_no_suggestion_comes_from_a_view_the_caller_cannot_read(catalog):
    analyst = await suggestions.suggested_questions(ANALYST)
    assert "payroll_semantic" not in {q.view for q in analyst.questions}
    assert all("bonus" not in q.question for q in analyst.questions)
    finance = await suggestions.suggested_questions(FINANCE)
    assert "payroll_semantic" in {q.view for q in finance.questions}


async def test_a_failing_catalog_gives_no_suggestions(monkeypatch):
    async def broken(*_args, **_kwargs):
        raise RuntimeError("metadata down")

    monkeypatch.setattr(semantic_view_service, "list_active_for_agent", broken)
    assert (await suggestions.suggested_questions(ANALYST)).questions == []
