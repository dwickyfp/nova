"""Load only generated observation fixtures into an isolated benchmark installation.

The statements run through the LakeSpace gateway as the signed-in administrator
(``tests.benchmark.lakespace_session``).
"""

import argparse
import asyncio
import json
from pathlib import Path

from tests.benchmark.business_intelligence.dataset import load
from tests.benchmark.lakespace_session import gateway_executor


async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--data", type=Path, required=True)
    parser.add_argument("--replace", action="store_true")
    args = parser.parse_args()
    async with gateway_executor() as execute:
        manifest = await load(execute, args.data, replace=args.replace)
        print(
            json.dumps(
                {
                    "dataset_hash": manifest["dataset_hash"],
                    "tables": {name: table["rows"] for name, table in manifest["tables"].items()},
                }
            )
        )


if __name__ == "__main__":
    asyncio.run(main())
