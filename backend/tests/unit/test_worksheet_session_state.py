"""Worksheet session state left from StarRocks runs.

A StarRocks worksheet run could remember its settings and user variables for
the next run of the same worksheet. A LakeSpace script holds its own gateway
session for one run and never applies remembered state, so what a StarRocks
run left is cleared with a notice, and a role switch or sign-out deletes it.
"""

from __future__ import annotations

from app.modules.query import worksheet_session


class FakeStore:
    def __init__(self):
        self.values: dict[tuple[str, str], str] = {}

    async def get_worksheet_state(self, session_id, file_id):
        return self.values.get((session_id, file_id))

    async def clear_worksheet_state(self, session_id, file_id):
        self.values.pop((session_id, file_id), None)


async def test_session_store_role_switch_deletes_worksheet_state():
    from app.core.redis import WORKSHEET_SESSION_PREFIX, SessionStore

    class FakeRedis:
        def __init__(self):
            self.deleted = []

        async def eval(self, *args):
            return 7

        async def delete(self, *keys):
            self.deleted += keys

    sessions = SessionStore()
    sessions._redis = FakeRedis()
    assert await sessions.set_active_role("s-1", "auditor") == 7
    await sessions.delete("s-2")
    assert sessions._redis.deleted == [
        f"{WORKSHEET_SESSION_PREFIX}s-1",
        "lakespace:session:s-2",
        f"{WORKSHEET_SESSION_PREFIX}s-2",
        # Astro files uploaded in that session and not yet sent (A7).
        "lakespace:assistant_upload:s-2",
    ]


async def test_state_left_for_a_lakespace_script_is_cleared_with_a_notice(monkeypatch):
    store = FakeStore()
    monkeypatch.setattr(worksheet_session, "_store", lambda: store)
    state = worksheet_session.WorksheetState("alice", "analyst", 3)
    state.settings["query_timeout"] = "query_timeout = 60"
    state.variables["v1"] = "1"
    store.values[("sid", "file")] = worksheet_session._encode(state)
    notices = await worksheet_session.discard_state(session_id="sid", file_id="file")
    assert store.values == {}
    assert len(notices) == 2
    assert "query_timeout" in notices[0] and "@v1" in notices[1]
    # Nothing remembered, or no worksheet: nothing to say.
    assert await worksheet_session.discard_state(session_id="sid", file_id="file") == []
    assert await worksheet_session.discard_state(session_id=None, file_id="file") == []
