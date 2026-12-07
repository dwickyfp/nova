"""Drain the 0039 projection under the catalog refresher's metadata authority."""

from __future__ import annotations

import argparse
import asyncio
from datetime import datetime

from app.core.metadata_process import close_process_metadata, open_process_metadata


async def drain(freeze: datetime) -> int:
    raise ValueError("Drain the frozen source before switching to the gateway")


async def main(freeze: datetime) -> None:
    database = await open_process_metadata("maintenance")
    try:
        print(await drain(freeze))
    finally:
        await close_process_metadata(database, "maintenance")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--freeze-time", type=datetime.fromisoformat, required=True)
    asyncio.run(main(parser.parse_args().freeze_time))
