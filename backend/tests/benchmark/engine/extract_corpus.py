"""Build the redacted workload corpus from LakeSpace query history (C1 S2).

Run from ``backend/`` with the deployment's normal metadata settings in the
environment (the same ``LAKESPACE_METADATA_*`` values the web process uses)::

    uv run python -m tests.benchmark.engine.extract_corpus \\
        --principal <administrator user> --out <directory>

What it does, and does not do:

- Connects with the web workload login (never owner, migrator or readonly),
  in one ``READ ONLY`` transaction per page, under an administrator actor
  context so row-level security admits every user's query events.
- Selects only ``sql_text``, ``status``, ``duration_ms``, ``file_id`` and
  ``event_time``. User names, roles, sessions, client addresses, error
  messages and rewritten SQL are never read.
- Redacts every literal with the LakeSpace lexer before anything is kept in memory
  as corpus data; statements that may carry credentials, or that the lexer
  cannot read, are counted and dropped. ``file_id`` is reduced to "came from a
  worksheet" and ``event_time`` to its month.
- Writes ``corpus.jsonl`` (one shape per line) and ``summary.json`` to
  ``--out``. Nothing is written to the database.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from pathlib import Path
from typing import Any

from tests.benchmark.engine.corpus import Corpus

COLUMNS = ("sql_text", "status", "duration_ms", "file_id", "event_time")
PAGE_ROWS = 5000


def _arguments(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--principal", required=True,
                        help="An existing LakeSpace administrator user; used only as the actor")
    parser.add_argument("--role", default="ACCOUNTADMIN",
                        help="Administrator role for the actor context")
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--since", default=None, help="Inclusive lower bound, ISO date")
    parser.add_argument("--max-rows", type=int, default=500_000)
    return parser.parse_args(argv)


async def collect(principal: str, role: str, *, since: str | None, max_rows: int) -> Corpus:
    from app.common.metadata_audit import AuditReader, audit_filter
    from app.core.metadata_process import close_process_metadata, open_process_metadata
    from app.core.metadata_scope import acting_as, scoped_transaction
    from app.modules.access_control.security_context import SecurityContext

    actor = SecurityContext(principal=principal, active_role=role)
    selection = audit_filter(event_type="query", since=since, sql_present=True)
    corpus = Corpus()
    database = await open_process_metadata("web")
    try:
        async with acting_as(actor):
            offset = 0
            while offset < max_rows:
                async with scoped_transaction(read_only=True) as scope:
                    rows: list[dict[str, Any]] = await AuditReader(scope.connection).events(
                        selection, COLUMNS, limit=min(PAGE_ROWS, max_rows - offset),
                        offset=offset, newest_first=False,
                    )
                corpus.extend(rows)
                if len(rows) < PAGE_ROWS:
                    break
                offset += len(rows)
    finally:
        await close_process_metadata(database, "corpus-extract")
    return corpus


def write(corpus: Corpus, out: Path) -> None:
    out.mkdir(parents=True, exist_ok=True)
    with (out / "corpus.jsonl").open("w", encoding="utf-8") as handle:
        for record in corpus.records():
            handle.write(json.dumps(record, sort_keys=True) + "\n")
    (out / "summary.json").write_text(
        json.dumps(corpus.summary(), indent=2, sort_keys=True) + "\n", encoding="utf-8",
    )


def main(argv: list[str] | None = None) -> int:
    args = _arguments(argv)
    corpus = asyncio.run(collect(args.principal, args.role, since=args.since,
                                 max_rows=args.max_rows))
    write(corpus, args.out)
    summary = corpus.summary()
    print(f"rows read {summary['rows_read']}, kept {summary['rows_kept']}, "
          f"shapes {summary['distinct_shapes']}, dropped {summary['rows_dropped']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
