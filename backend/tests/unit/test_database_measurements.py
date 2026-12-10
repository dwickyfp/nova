"""Metadata read budgets disclose that no metadata owner counts its reads."""

from app.modules.agents.quality_scoring import Assertion, score_assertion
from app.modules.assistant.measurements import AttemptMeasurements, metadata_read_coverage


def budget(measured, limit):
    counts, measurement = measured.observation()
    return score_assertion(
        Assertion(scorer="efficiency", expected={"metadata_reads": limit}),
        {"counts": counts, "measurement": measurement},
    ).status


def test_metadata_reads_are_unavailable_rather_than_zero():
    measured = AttemptMeasurements()
    counts, measurement = measured.observation()

    assert metadata_read_coverage() is False
    assert "metadata_reads" not in counts
    assert "metadata_owner_uninstrumented" in measurement["unavailable"]["metadata_reads"]


def test_a_metadata_read_budget_cannot_pass_without_coverage():
    assert budget(AttemptMeasurements(), 0) == "unavailable"
    assert budget(AttemptMeasurements(), 100) == "unavailable"
