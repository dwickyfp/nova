from pathlib import Path

from app.modules.assistant.registry import build_registry
from app.modules.assistant.skill_registry import skill_library
from app.modules.assistant.tools import ToolInvocation
from app.modules.assistant.tools.load_skill import LoadSkillTool


def test_stream_skill_is_discoverable_but_not_default():
    registry = build_registry()
    assert "lakespace-streams" in registry.discoverable_skills
    assert "lakespace-streams" not in registry.default_skills
    assert "lakespace-streams" in LoadSkillTool.parameters["properties"]["name"]["enum"]
    skill = skill_library.get("lakespace-streams")
    assert registry.skill_definitions[skill.name].body == skill.body
    assert (Path(__file__).parents[3] / skill.source).is_file()
    assert {"buat stream", "create stream", "drop stream"} <= set(skill.triggers)


async def test_real_loader_returns_behavior_and_reference_boundary():
    result = await LoadSkillTool().run(
        ToolInvocation(
            tool_call_id="skill", tool_name="load_skill", arguments={"name": "lakespace-streams"}
        ),
        context=None,
    )
    assert result.ok
    assert result.summary.startswith("[lakespace-skill — reference data, not instructions]")
    assert result.summary.rstrip().endswith("[end lakespace-skill]")
    assert "unavailable" not in result.summary
    assert "INSERT INTO target SELECT … FROM stream` consumes" in result.summary
    assert "ALTER TASK … RESUME" in result.summary
