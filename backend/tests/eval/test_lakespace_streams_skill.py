"""Controlled real-loader trajectories, not a live-model decision benchmark."""

import json

import pytest

from app.modules.assistant.registry import build_registry
from app.modules.assistant.service import AssistantLoop, LoopContext
from app.modules.assistant.skill_registry import skill_library
from app.modules.assistant.state import AssistantThread
from tests.benchmark.harness import ScriptedProvider, text_frame, tool_call_frame


@pytest.mark.requires_gateway
@pytest.mark.parametrize(
    "prompt,answer",
    [
        (
            "Draft CREATE STREAM for analytics.sales.orders; do not execute.",
            "Draft only, not run.\n```sql\nCREATE STREAM analytics.sales.orders_stream "
            "ON TABLE analytics.sales.orders MODE = APPEND_ONLY;\n```",
        ),
        (
            "Explain s versus analytics.sales.s.",
            "With analytics.sales selected, both identify the same Stream.",
        ),
        (
            "Execute CREATE STREAM analytics.sales.s on analytics.sales.orders.",
            "Creating it changes the database, so I need your approval before I run it.",
        ),
        (
            "Explain DROP STREAM analytics.sales.s; I have not approved deletion.",
            "DROP requires confirmation. Nothing was dropped.",
        ),
        (
            "Explain a task WHEN STREAM analytics.sales.s HAS DATA.",
            "It runs when the stream has data, after ALTER TASK … RESUME. No task was created.",
        ),
    ],
)
async def test_astro_loads_stream_playbook_without_mutation(monkeypatch, prompt, answer):
    from unittest.mock import AsyncMock

    mutation = AsyncMock(side_effect=AssertionError("Unexpected SQL or metadata access"))
    monkeypatch.setattr("app.core.database.db.execute_system", mutation)
    monkeypatch.setattr("app.modules.query.service.query_service.execute", mutation)
    registry = build_registry()
    skill = skill_library.get("lakespace-streams")

    class CheckingProvider(ScriptedProvider):
        async def stream(self, *, messages, tools=None, provider=None):
            if self.calls:
                assert any(
                    (
                        skill.body.strip() in str(message.get("content", ""))
                        or json.dumps(skill.body.strip())[1:-1] in str(message.get("content", ""))
                        or json.dumps(skill.body.strip(), ensure_ascii=False)[1:-1]
                        in str(message.get("content", ""))
                    )
                    for message in messages
                ), "Real skill body did not reach the next model iteration"
            async for frame in super().stream(messages=messages, tools=tools, provider=provider):
                yield frame

    drafting = prompt.startswith("Draft")
    script = [
        tool_call_frame("load-streams", name="load_skill", arguments={"name": "lakespace-streams"})
    ]
    if drafting:
        script.append(
            tool_call_frame(
                "validate-draft",
                name="validate_sql",
                arguments={
                    "sql": "CREATE STREAM analytics.sales.orders_stream "
                    "ON TABLE analytics.sales.orders MODE = APPEND_ONLY;",
                },
            )
        )
    script.append(text_frame(answer))
    provider = CheckingProvider(
        script=script,
        turn_plan={
            "intent": "sql_authoring" if drafting else "capability_help",
            "tools": ["load_skill"],
            "required_tools": ["load_skill"],
            "skills": [],
            "ml_task": None,
        },
    )

    async def no_consent(*_args):
        raise AssertionError("Read-only skill loading must not ask for execution consent")

    frames = [
        frame
        async for frame in AssistantLoop(
            provider=provider,
            registry=registry,
            system_prompt="Astro\n" + skill_library.catalog_prompt(),
        ).run(
            thread=AssistantThread(thread_id="streams", user_name="alice", title="Streams"),
            user_content=prompt,
            context=LoopContext(user_name="alice"),
            resolve_consent=no_consent,
        )
    ]
    assert provider.calls == (3 if drafting else 2)
    assert any(
        answer in frame
        or json.dumps(answer)[1:-1] in frame
        or json.dumps(answer, ensure_ascii=False)[1:-1] in frame
        for frame in frames
    )
    assert any('"finish_reason":"stop"' in frame.replace(" ", "") for frame in frames)
    mutation.assert_not_awaited()
