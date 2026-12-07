"""The fresh install's first epoch decision and its command line."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from uuid import uuid4

from app.core import metadata_cutover as cutover
from app.core.metadata_cutover import DeploymentState, decide_initialize


def state(**changes):
    base = {"schema_version": 119, "metadata_epoch": None, "maintenance": True,
            "active_freeze_id": None, "active_freeze_at": None}
    return DeploymentState(**{**base, **changes})


def test_a_fresh_store_gets_the_configured_epoch_with_writes_open():
    epoch = uuid4()
    decision = decide_initialize(state(), epoch)
    assert (decision.refusal, decision.epoch_after, decision.maintenance_after) == (
        None, epoch, False)
    assert decision.freeze_operation_id is None and decision.manifest_sha256 is None


def test_a_published_or_frozen_store_is_refused_unchanged():
    published = uuid4()
    refused = decide_initialize(state(metadata_epoch=published, maintenance=False), uuid4())
    assert (refused.refusal, refused.epoch_after, refused.maintenance_after) == (
        "epoch_already_published", published, False)
    frozen = decide_initialize(
        state(active_freeze_id=uuid4(), active_freeze_at=datetime.now(UTC)), uuid4())
    assert (frozen.refusal, frozen.epoch_after, frozen.maintenance_after) == (
        "store_not_fresh", None, True)


def test_the_command_needs_an_epoch_and_only_for_initialize(capsys, monkeypatch):
    monkeypatch.setenv("LAKESPACE_METADATA_MIGRATOR_DSN", "postgresql://m@localhost/x")
    base = ["--app-version", "a" * 40, "--operator", "ops", "--reason", "first start"]
    for argv in (["initialize-epoch", *base],
                 ["initialize-epoch", *base, "--epoch", "not-a-uuid"],
                 ["freeze", *base, "--epoch", str(uuid4())]):
        assert cutover.main(argv) == 2
        assert json.loads(capsys.readouterr().out)["error"] == "invalid_cutover_configuration"
