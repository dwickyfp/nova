"""The app-kept stream journal refuses every source (fail closed).

Only Ranger's policies could prove a StarRocks source had no row filter or
mask; on the LakeSpace engine a stream's changes are its source table's own
commits, so the journal's governance check refuses.
"""

from __future__ import annotations

import pytest

from app.modules.streams import gateway
from app.modules.streams.schemas import StreamError
from app.modules.streams.sources import require_governance_supported


async def test_every_source_is_refused_as_not_served():
    with pytest.raises(StreamError) as raised:
        await require_governance_supported("sales", "orders")
    assert raised.value.code == "STREAM_NOT_SERVED"
    assert str(raised.value) == gateway.NO_APP_JOURNAL
