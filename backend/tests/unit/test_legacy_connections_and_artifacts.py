"""Connections and models stored before the rename stay readable (rebrand R8f2).

LakeSpace writes only the current names; the earlier ones are read, never written.
"""

from __future__ import annotations

import io

import joblib
import pytest

from app.modules.catalog import connections, legacy_connections
from app.modules.ml_engine.artifacts import legacy_artifacts
from app.modules.ml_engine.artifacts.serializer import deserialize_bundle, serialize_bundle
from app.modules.ml_engine.artifacts.store import ObjectArtifactStore


def test_a_managed_reference_is_written_with_the_current_scheme():
    assert connections.validate_secret_ref("lakespace://pg_sales") == "lakespace://pg_sales"
    assert connections._managed_ref("pg_sales") == "lakespace://pg_sales"


@pytest.mark.parametrize(
    "reference", ["lakespace://pg_sales", f"{legacy_connections.LEGACY_SCHEME}pg_sales"]
)
def test_a_managed_reference_reads_in_either_scheme(reference):
    assert legacy_connections.managed_name(reference) == "pg_sales"


@pytest.mark.parametrize("reference", ["aws://pg_sales", "pg_sales", ""])
def test_an_unmanaged_reference_names_no_connection(reference):
    assert legacy_connections.managed_name(reference) is None


def test_a_model_is_written_under_the_current_envelope():
    payload, _ = serialize_bundle({"model": "m"})

    decoded = joblib.load(io.BytesIO(payload))

    assert legacy_artifacts.ENVELOPE in decoded
    assert legacy_artifacts.LEGACY_ENVELOPE not in decoded


def test_a_model_saved_before_the_rename_reads_under_the_earlier_envelope():
    buffer = io.BytesIO()
    joblib.dump(
        {
            legacy_artifacts.LEGACY_ENVELOPE: {"format": "joblib", "version": 1},
            "bundle": {"model": "m"},
        },
        buffer,
    )

    assert deserialize_bundle(buffer.getvalue()) == {"model": "m"}


@pytest.mark.parametrize("scheme", [legacy_artifacts.SCHEME, legacy_artifacts.LEGACY_SCHEME])
def test_an_artifact_uri_parses_in_either_scheme(scheme):
    assert ObjectArtifactStore._parse(f"{scheme}://models/a/b.joblib") == ("models", "a/b.joblib")


def test_an_artifact_uri_in_another_scheme_is_refused():
    with pytest.raises(ValueError, match="Unsupported"):
        ObjectArtifactStore._parse("s3://models/a/b.joblib")
