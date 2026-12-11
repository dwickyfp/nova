"""lakespace-server's route manifest (BR0) matches the application and the edge."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "generate_route_manifest.py"
spec = importlib.util.spec_from_file_location("generate_route_manifest", SCRIPT)
generator = importlib.util.module_from_spec(spec)
assert spec.loader is not None
spec.loader.exec_module(generator)


def test_the_checked_in_manifest_is_current():
    assert generator.MANIFEST.read_text() == generator.render(generator.build()), (
        "run `uv run python scripts/generate_route_manifest.py` in backend/"
    )


def test_every_registered_operation_is_classified_once():
    manifest = json.loads(generator.MANIFEST.read_text())
    keys = [(r["method"], r["path"]) for r in manifest["routes"]]
    assert len(keys) == len(set(keys))
    assert manifest["counts"]["routes"] == len(keys)
    assert {r["visibility"] for r in manifest["routes"]} == {"public", "private"}
    for route in manifest["routes"]:
        if route["visibility"] == "private":
            assert route["upstream"] == "none"
        else:
            assert route["upstream"] in {"web", "query", "execution"}


@pytest.mark.parametrize(
    "path,expected",
    [
        ("/", ("private", "none")),
        ("/health", ("private", "none")),
        ("/metrics", ("private", "none")),
        ("/openapi.json", ("private", "none")),
        ("/api/v1/internal/ml/functions/predict", ("private", "none")),
        ("/api/v1/query/execute", ("public", "query")),
        ("/api/v1/query", ("public", "query")),
        ("/api/v1/queryx", ("public", "web")),
        ("/api/v1/ml/models", ("public", "query")),
        ("/api/v1/viz/datasets/inspect", ("public", "query")),
        (f"/api/v1/viz/datasets/{generator.SAMPLE_PARAMETER}/preview", ("public", "query")),
        (f"/api/v1/viz/datasets/{generator.SAMPLE_PARAMETER}", ("public", "web")),
        ("/api/v1/assistant/threads", ("public", "execution")),
        ("/api/v1/agents/runs", ("public", "execution")),
        ("/api/v1/intelligence/actions/1", ("public", "execution")),
        ("/api/v1/intelligence/entities", ("public", "web")),
        ("/api/v1/auth/me", ("public", "web")),
    ],
)
def test_classification_matches_the_production_edge(path, expected):
    assert generator.classify(path) == expected


def test_internal_routes_and_management_paths_are_private():
    manifest = json.loads(generator.MANIFEST.read_text())
    private = {r["path"] for r in manifest["routes"] if r["visibility"] == "private"}
    assert {"/health", "/ready", "/metrics", "/openapi.json"} <= private
    assert all(
        r["visibility"] == "private"
        for r in manifest["routes"]
        if r["path"].startswith("/api/v1/internal/")
    )
    assert any(r["path"].startswith("/api/v1/internal/") for r in manifest["routes"])
