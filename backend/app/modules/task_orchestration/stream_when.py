"""A task's ``WHEN`` over Streams, compiled to a small typed tree.

``WHEN SYSTEM$STREAM_HAS_DATA('db.s')`` is not engine SQL: the engine has no
streams. The LakeSpace engine compiles a ``WHEN`` that calls the function at ``CREATE
TASK`` into a tree of ``and`` / ``or`` / ``not`` over ``has_data(stream)``
leaves (``gateway_ddl``), and LakeSpace evaluates it (``evaluate``). Only that
boolean subset is accepted with stream calls.

A task with no ``SCHEDULE`` and a ``WHEN`` that can become true because a
stream has data (a stream call that is not only under ``NOT``) is a
*stream-triggered* task: it runs when its streams have data.
"""

from __future__ import annotations

import json
from collections.abc import Awaitable, Callable
from typing import Any

from app.modules.streams.namespace import StreamName


class WhenError(ValueError):
    """A stream ``WHEN`` that LakeSpace cannot evaluate; the message is user-facing."""



def streams_in(tree: dict[str, Any]) -> list[str]:
    if tree["op"] == "has_data":
        return [tree["stream"]]
    return [name for arg in tree["args"] for name in streams_in(arg)]



def triggers_on_data(tree: dict[str, Any], negated: bool = False) -> bool:
    """Whether new stream data can make the tree true (a call not only under NOT)."""
    if tree["op"] == "has_data":
        return not negated
    if tree["op"] == "not":
        return triggers_on_data(tree["args"][0], not negated)
    return any(triggers_on_data(arg, negated) for arg in tree["args"])



def stream_name(text: str) -> StreamName:
    database, name = text.split(".", 1)
    return StreamName(database, name)



async def evaluate(tree: dict[str, Any], has_data: Callable[[str], Awaitable[bool]]) -> bool:
    """Evaluate with short-circuit; ``has_data`` raises on doubt, never returns FALSE."""
    op = tree["op"]
    if op == "has_data":
        return await has_data(tree["stream"])
    if op == "not":
        return not await evaluate(tree["args"][0], has_data)
    if op == "and":
        for arg in tree["args"]:
            if not await evaluate(arg, has_data):
                return False
        return True
    for arg in tree["args"]:
        if await evaluate(arg, has_data):
            return True
    return False



def load(raw: Any) -> dict[str, Any] | None:
    if not raw:
        return None
    tree = json.loads(raw) if isinstance(raw, str) else raw
    if not isinstance(tree, dict) or tree.get("version") != 1:
        raise WhenError("The task's stream condition has an unknown format")
    return tree["tree"]



def dump(tree: dict[str, Any], dependencies: dict[str, str]) -> str:
    """Persisted form: the tree plus the stream id each name resolved to."""
    return json.dumps(
        {"version": 1, "tree": tree, "streams": dependencies}, separators=(",", ":"),
        sort_keys=True,
    )



def dependencies(raw: Any) -> dict[str, str]:
    tree = json.loads(raw) if isinstance(raw, str) else (raw or {})
    return dict(tree.get("streams") or {})
