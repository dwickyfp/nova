"""Generate the public route manifest for lakespace-server (BR0); --check detects drift.

Every HTTP method and path the FastAPI application registers is listed once
with its defining module, whether ``lakespace-server`` exposes it on the public
origin, and which application role serves it. ``lakespace-server`` applies the
same rules in Rust (``engine/crates/lakespace-server/src/routes.rs``); its tests
read this file and fail when the two classifications disagree, so a rule
changes in both places or not at all.

The rules mirror the production edge (``deploy/production/compose.yaml``):

- only ``/api/`` paths reach the application; anything else is the frontend
  image's, so ``/health``, ``/ready``, ``/metrics`` and the documentation pages
  are private to the application network;
- ``/api/v1/internal/`` stays on the internal network;
- query and ML routes, and the dataset inspect, preview and query reads, go to
  the query role;
- assistant, agent and intelligence action runs go to one web process per
  session (consent and cancel state live in that process);
- every other API route goes to the web role.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MANIFEST = ROOT / "engine" / "crates" / "lakespace-server" / "routes.json"

#: A path parameter is filled with this value before classification, so a
#: route whose parameter must look like a UUID classifies the same way a real
#: request does.
SAMPLE_PARAMETER = "00000000-0000-4000-8000-000000000000"

_PARAMETER = re.compile(r"\{[^}]+\}")
_QUERY = re.compile(r"^/api/v1/(query|ml)(/|$)")
_DATASET_READ = re.compile(
    r"^/api/v1/viz/datasets/(inspect|[0-9a-fA-F-]{36}/(preview|query))/?$"
)
_EXECUTION = re.compile(r"^/api/v1/(assistant|agents|intelligence/actions)(/|$)")


def sample_path(template: str) -> str:
    """A concrete request path for a route template."""
    return _PARAMETER.sub(SAMPLE_PARAMETER, template)


def classify(path: str) -> tuple[str, str]:
    """(visibility, upstream) for a concrete request path."""
    if not path.startswith("/api/"):
        return "private", "none"
    if path.startswith("/api/v1/internal/"):
        return "private", "none"
    if _QUERY.match(path) or _DATASET_READ.match(path):
        return "public", "query"
    if _EXECUTION.match(path):
        return "public", "execution"
    return "public", "web"


def build() -> dict:
    from fastapi.routing import APIRoute, iter_route_contexts
    from starlette.routing import Route

    from app.main import create_app

    application = create_app()
    routes: dict[tuple[str, str], dict] = {}
    for context in iter_route_contexts(application.routes):
        original = context.original_route
        if isinstance(original, APIRoute):
            module = original.endpoint.__module__
        elif isinstance(original, Route):
            module = "fastapi.docs"
        else:  # pragma: no cover - a new route kind must be classified first
            raise SystemExit(f"unclassified route type {type(original).__name__}")
        path = context.path_format
        visibility, upstream = classify(sample_path(path))
        for method in sorted(context.methods or []):
            routes[(path, method)] = {
                "method": method,
                "path": path,
                "module": module,
                "visibility": visibility,
                "upstream": upstream,
            }
    ordered = [routes[key] for key in sorted(routes)]
    return {
        "generated_by": "backend/scripts/generate_route_manifest.py",
        "sample_parameter": SAMPLE_PARAMETER,
        "counts": {
            "routes": len(ordered),
            "public": sum(1 for r in ordered if r["visibility"] == "public"),
            "private": sum(1 for r in ordered if r["visibility"] == "private"),
        },
        "routes": ordered,
    }


def render(manifest: dict) -> str:
    """JSON with one route per line, so a route change is a one-line diff."""
    head = {key: value for key, value in manifest.items() if key != "routes"}
    lines = [json.dumps(head, indent=1)[:-2] + ","]
    lines.append(' "routes": [')
    rows = [" " + json.dumps(route, separators=(", ", ": ")) for route in manifest["routes"]]
    lines.append(",\n".join(rows))
    lines.append(" ]")
    lines.append("}")
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--check", action="store_true", help="fail when the file is stale")
    args = parser.parse_args(argv)
    text = render(build())
    if args.check:
        current = MANIFEST.read_text() if MANIFEST.exists() else ""
        if current != text:
            print(
                f"{MANIFEST.relative_to(ROOT)} is stale: run "
                "`uv run python scripts/generate_route_manifest.py` in backend/",
                file=sys.stderr,
            )
            return 1
        return 0
    MANIFEST.parent.mkdir(parents=True, exist_ok=True)
    MANIFEST.write_text(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
