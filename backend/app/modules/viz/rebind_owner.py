"""Collect field proposals or approve their exact matches as a signed-in dataset owner."""

from __future__ import annotations

import argparse
import getpass
import json
from pathlib import Path
from urllib.parse import urlsplit
from uuid import UUID

import httpx


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("propose", "approve-exact", "approve-field"))
    parser.add_argument("--input", type=Path, required=True)
    parser.add_argument("--owner", required=True)
    parser.add_argument("--app", required=True, help="HTTPS base URL for the application")
    parser.add_argument("--dataset", type=UUID)
    parser.add_argument("--revision", type=int)
    parser.add_argument("--field-index", type=int)
    args = parser.parse_args()
    url = urlsplit(args.app)
    if (
        url.scheme != "https"
        or not url.hostname
        or url.username
        or url.password
        or url.query
        or url.fragment
    ):
        parser.error("An HTTPS application address is required")
    individual = args.action == "approve-field"
    if any(
        (value is not None) != individual
        for value in (args.dataset, args.revision, args.field_index)
    ):
        parser.error("Only individual approval takes a dataset, revision and field index")
    data = json.loads(args.input.read_bytes())
    window = UUID(data["window_id"])
    if args.action == "propose":
        entries = {
            (UUID(r["dataset_id"]), int(r["revision"])): None
            for r in data["inventory"]
            if r["dataset_owner"] == args.owner
        }
    else:
        entries = {
            (UUID(r["dataset_id"]), int(r["revision"])): r["digest"]
            for r in data["proposals"]
            if r["owner"] == args.owner
        }
    if individual:
        key = (args.dataset, args.revision)
        if key not in entries:
            parser.error("The dataset revision is absent from the reviewed proposals")
        entries = {key: entries[key]}
    token = getpass.getpass("Application session token: ")
    if not token:
        parser.error("A signed-in application session is required")
    proposals = []
    failed = []
    with httpx.Client(
        base_url=args.app.rstrip("/") + "/api/v1/viz/",
        follow_redirects=False,
        headers={"Authorization": "Bearer " + token},
        timeout=45,
    ) as client:
        for (dataset, revision), digest in sorted(entries.items()):
            path = f"datasets/{dataset}/rebind/{window}/{revision}"
            try:
                if args.action == "propose":
                    response = client.get(path)
                else:
                    response = client.post(
                        path, json={"proposal_digest": digest, "field_index": args.field_index}
                    )
                response.raise_for_status()
                proposals.append(response.json())
            except httpx.HTTPError:
                failed.append({"dataset_id": str(dataset), "revision": revision})
    print(json.dumps({"window_id": str(window), "proposals": proposals, "unavailable": failed}))
    return int(bool(failed))


if __name__ == "__main__":
    raise SystemExit(main())
