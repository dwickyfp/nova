"""Unit tests for the curated assistant skill library and its loader tool.

The library is packaged read-only data; these tests lock in that every skill
parses, that names match filenames, that a credential-shaped body is refused,
and that the ``load_skill`` tool surfaces a clear error for an unknown name.
"""

from __future__ import annotations

import pytest

from app.modules.assistant.skill_registry import (
    SkillLibraryError,
    skill_library,
)
from app.modules.assistant.skills import contains_credential_shape
from app.modules.assistant.tools import ToolInvocation
from app.modules.assistant.tools.load_skill import LoadSkillTool

EXPECTED_SKILLS = {
    "accountadmin-guardrail",
    "ai-functions",
    "copy-into",
    "create-ml-model",
    "create-table",
    "create-task",
    "create-user",
    "debug-sql",
    "native-ml",
    "notebook",
    "lakespace-streams",
    "scope-boundary",
    "sql-reference",
    "stage-query",
    "writing-style",
}


def test_library_loads_every_expected_skill():
    assert set(skill_library.names()) == EXPECTED_SKILLS


def test_every_skill_has_catalog_metadata():
    for skill in skill_library.skills:
        assert skill.title
        assert skill.summary
        assert skill.triggers, f"{skill.name} has no triggers"
        assert skill.body.strip()


def test_catalog_prompt_lists_every_skill_by_name():
    catalog = skill_library.catalog_prompt()
    for name in EXPECTED_SKILLS:
        assert f"`{name}`" in catalog


def test_load_returns_a_delimited_data_excerpt():
    body = skill_library.load("create-table")
    assert body.startswith("[lakespace-skill")
    assert body.rstrip().endswith("[end lakespace-skill]")
    assert "CREATE TABLE" in body


def test_load_unknown_skill_raises_key_error():
    with pytest.raises(KeyError):
        skill_library.load("does-not-exist")


def test_no_skill_body_carries_a_credential_shape():
    # The library must stay credential-free; the same screen the prompt assembler
    # uses is applied on load, so this is a belt-and-braces assertion on disk.
    for skill in skill_library.skills:
        assert not contains_credential_shape(skill.body), skill.name


def test_skill_name_must_match_filename(tmp_path, monkeypatch):
    from app.modules.assistant import skill_registry as module

    (tmp_path / "alpha.md").write_text(
        "---\nname: beta\ntitle: T\nsummary: S\n---\n\nbody\n", encoding="utf-8"
    )
    monkeypatch.setattr(module, "_SKILL_DIR", tmp_path)
    with pytest.raises(SkillLibraryError):
        module.SkillLibrary()


def test_skill_with_credential_shape_is_refused(tmp_path, monkeypatch):
    from app.modules.assistant import skill_registry as module

    (tmp_path / "leaky.md").write_text(
        "---\nname: leaky\ntitle: T\nsummary: S\n---\n\naws.s3.secret_key = 'realsecretvalue'\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(module, "_SKILL_DIR", tmp_path)
    with pytest.raises(SkillLibraryError):
        module.SkillLibrary()


async def test_load_skill_tool_returns_the_body():
    tool = LoadSkillTool()
    invocation = ToolInvocation(
        tool_call_id="c1", tool_name="load_skill", arguments={"name": "debug-sql"}
    )
    outcome = await tool.run(invocation, context=None)
    assert outcome.ok
    assert "Skill: debug-sql" in outcome.summary


async def test_load_skill_tool_reports_unknown_name_with_the_catalog():
    tool = LoadSkillTool()
    invocation = ToolInvocation(
        tool_call_id="c1", tool_name="load_skill", arguments={"name": "nope"}
    )
    outcome = await tool.run(invocation, context=None)
    assert not outcome.ok
    assert "create-table" in (outcome.error or "")
    # Live B8 (2026-11-24): a guessed skill name ended the person's turn. The
    # model reads the catalog and continues instead.
    assert outcome.recoverable


async def test_personal_loader_lets_the_turn_continue_after_an_unknown_name():
    from app.modules.agents.tools.load_personal_skill import PersonalSkillLoader

    tool = PersonalSkillLoader("alice", {})
    invocation = ToolInvocation(
        tool_call_id="c1", tool_name="load_skill", arguments={"name": "scope-boundary"}
    )
    outcome = await tool.run(invocation, context=None)
    assert not outcome.ok and outcome.recoverable
    assert "scope-boundary" in (outcome.error or "")
    # The model is only offered names this agent can load.
    assert tool.parameters["properties"]["name"].get("enum") is None
    assert "scope-boundary" not in tool.description


def test_personal_loader_schema_lists_only_the_agents_skills():
    from app.modules.agents.tools.load_personal_skill import PersonalSkillLoader
    from app.modules.assistant.intelligence import SkillDefinition

    definition = SkillDefinition.__new__(SkillDefinition)
    tool = PersonalSkillLoader("alice", {"monthly-revenue-review": definition})
    assert tool.parameters["properties"]["name"]["enum"] == ["monthly-revenue-review"]
    assert "monthly-revenue-review" in tool.description
    assert "scope-boundary" not in str(tool.parameters) + tool.description
    assert LoadSkillTool.parameters["properties"]["name"]["enum"] != ["monthly-revenue-review"]


async def test_load_skill_tool_rejects_a_missing_name():
    tool = LoadSkillTool()
    invocation = ToolInvocation(tool_call_id="c1", tool_name="load_skill", arguments={})
    outcome = await tool.run(invocation, context=None)
    assert not outcome.ok


def test_load_skill_tool_is_read_only():
    assert LoadSkillTool().classification == "read_only"


def test_load_skill_never_requires_consent_but_query_execute_does():
    from app.modules.assistant.tools import requires_consent
    from app.modules.assistant.tools.query_execute import query_execute_tool

    assert requires_consent(LoadSkillTool()) is False
    assert requires_consent(query_execute_tool) is True


def test_only_agent_audience_skills_are_offered_to_studio_agents():
    from app.modules.agents.skill_catalog import builtin_skill_rows

    for_agents = {row["name"] for row in builtin_skill_rows() if row["for_agents"]}
    assert for_agents == {"native-ml"}
    assert skill_library.get("create-table").audience == frozenset({"assistant"})
    assert skill_library.get("native-ml").audience == frozenset({"assistant", "agents"})


def test_skill_with_an_unknown_audience_is_refused(tmp_path, monkeypatch):
    from app.modules.assistant import skill_registry as module

    (tmp_path / "odd.md").write_text(
        "---\nname: odd\ntitle: T\nsummary: S\naudience: everyone\n---\n\nbody\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(module, "_SKILL_DIR", tmp_path)
    with pytest.raises(SkillLibraryError):
        module.SkillLibrary()
