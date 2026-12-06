"""Unit tests for access verification and observability helpers.

Pure logic only: dependency resolution shape and the usage accumulator. No
engine, no network.
"""

from __future__ import annotations

from app.modules.assistant.service import _accumulate_usage


def test_accumulate_usage_sums_across_calls() -> None:
    class Ctx:
        usage = None

    ctx = Ctx()
    _accumulate_usage(
        ctx, {"usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}}
    )
    _accumulate_usage(
        ctx, {"usage": {"prompt_tokens": 20, "completion_tokens": 8, "total_tokens": 28}}
    )
    assert ctx.usage == {"prompt_tokens": 30, "completion_tokens": 13, "total_tokens": 43}


def test_accumulate_usage_ignores_missing_usage() -> None:
    class Ctx:
        usage = None

    ctx = Ctx()
    _accumulate_usage(ctx, {"content": "hi"})
    assert ctx.usage is None


def test_trace_step_recording_shapes() -> None:
    """The loop records reasoning, tool, and answer steps with redacted args."""
    from app.modules.assistant.service import (
        _finish_tool_step,
        _record_step,
    )

    class Ctx:
        steps = None

    ctx = Ctx()
    _record_step(ctx, {"kind": "reasoning", "phase": "plan", "text": "Understanding"})
    _record_step(
        ctx,
        {
            "kind": "tool",
            "name": "query_execute",
            "preview": "SELECT 1",
            "arguments": {"sql": "SELECT 1"},
            "status": "running",
        },
    )
    _finish_tool_step(ctx, "done", None)
    _record_step(ctx, {"kind": "answer"})

    assert [s["kind"] for s in ctx.steps] == ["reasoning", "tool", "answer"]
    assert ctx.steps[1]["status"] == "done"


def test_redacted_arguments_masks_credentials() -> None:
    from app.modules.assistant.service import _redacted_arguments

    out = _redacted_arguments({"question": "revenue", "password": "hunter2", "api_key": "sk-abc"})
    assert out["question"] == "revenue"
    assert out["password"] == "***"
    assert out["api_key"] == "***"


def test_provider_call_record_keeps_the_decision_never_the_text() -> None:
    """Frame O2: a model call records its model, picked tools and usage, not its text."""
    from types import SimpleNamespace

    from app.modules.assistant.provider_capabilities import AssistantDecision
    from app.modules.assistant.service import _provider_call_record

    decision = AssistantDecision(
        content="Revenue was about 1.2M, let me check.",
        usage={"prompt_tokens": 2140, "completion_tokens": 186, "total_tokens": 2326},
    )
    calls = [
        {
            "function": {
                "name": "query_semantic_view",
                "arguments": '{"view": "sales_analytics", "password": "x"}',
            }
        },
        {"function": {"name": "read_attachment", "arguments": "not json"}},
        {"function": {}},
    ]
    record = _provider_call_record(SimpleNamespace(model_name="claude-sonnet-5-5"), decision, calls)
    assert record == {
        "model": "claude-sonnet-5-5",
        "tool_calls": [
            {
                "name": "query_semantic_view",
                "arguments": {"view": "sales_analytics", "password": "***"},
            },
            {"name": "read_attachment", "arguments": {}},
        ],
        "usage": {"prompt_tokens": 2140, "completion_tokens": 186, "total_tokens": 2326},
    }
    assert "1.2M" not in str(record)
    assert _provider_call_record(SimpleNamespace(), AssistantDecision(), []) == {}


def test_attachments_step_records_names_once_and_never_content() -> None:
    """Frame O2's Attachments step: name, type and size of the files, once per turn."""
    from types import SimpleNamespace

    from app.modules.assistant.service import _record_attachments_step

    context = SimpleNamespace(
        steps=[],
        attachments=[
            {
                "name": "stores_q3.csv",
                "media_type": "text/csv",
                "size_bytes": 219136,
                "content": "secret",
            },
            {"name": "", "content": "ignored"},
        ],
    )
    _record_attachments_step(context, 0.0)
    _record_attachments_step(context, 0.0)
    [step] = context.steps
    assert step["kind"] == "attachments" and step["status"] == "done"
    assert step["files"] == [
        {"name": "stores_q3.csv", "media_type": "text/csv", "size_bytes": 219136}
    ]
    assert "secret" not in str(step)
    empty = SimpleNamespace(steps=[], attachments=[])
    _record_attachments_step(empty, 0.0)
    assert empty.steps == []


def test_turn_view_preserves_attachment_row_count_without_content() -> None:
    from app.modules.agents.studio_schemas import TurnView

    turn = TurnView.model_validate({
        "message_id": "m1", "seq": 1, "role": "user", "created_at": "2026-01-01T00:00:00Z",
        "attachments": [{"name": "stores.csv", "size_bytes": 240, "media_type": "text/csv",
                         "table_rows": 38, "content": "private"}],
    })
    assert turn.model_dump(exclude_none=True)["attachments"] == [
        {"name": "stores.csv", "size_bytes": 240, "media_type": "text/csv", "table_rows": 38}
    ]
