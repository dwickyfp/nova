"""Read Ranger and write the Nova policy migration plan (ADR-003 D1.6).

Read-only: it lists the roles and policies of Nova's Ranger service and writes
two files. Nothing is applied to any engine or to Ranger.

    python -m app.integrations.ranger.migrate --out DIR [--column-types FILE]

* ``DIR/nova_grants.sql``: Nova statements in apply order.
* ``DIR/report.json``: the summary, notes and every policy that was not
  translated, with its item and reason.

``--column-types`` is a JSON object from ``database.table.column`` to the Nova
type the table migration (ADR-003 D4) gives that column. Row access and
masking policies need it for their argument types; without it they are
reported with ``column_type_unknown``.

The exit status is 0 when the report is empty and 3 when it is not: a
non-empty report needs an owner decision before cutover.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from pathlib import Path

from app.integrations.ranger.migration import NamespaceMap, render_sql, translate


async def _read_ranger() -> tuple[list[dict], list[dict]]:
    from app.integrations.ranger.client import RangerClient

    client = RangerClient()
    return await client.list_roles(), await client.list_policies()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--column-types", type=Path)
    parser.add_argument("--schema", default="PUBLIC", help="Nova schema for migrated tables")
    args = parser.parse_args(argv)

    column_types = {}
    if args.column_types is not None:
        column_types = json.loads(args.column_types.read_text(encoding="utf-8"))
        if not isinstance(column_types, dict):
            parser.error("--column-types must be a JSON object")
    roles, policies = asyncio.run(_read_ranger())
    plan = translate(
        roles, policies, namespace=NamespaceMap(schema=args.schema), column_types=column_types
    )
    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / "nova_grants.sql").write_text(render_sql(plan), encoding="utf-8")
    report = {
        "summary": plan.summary(),
        "notes": plan.notes,
        "reported": [entry.as_dict() for entry in plan.report],
    }
    (args.out / "report.json").write_text(
        json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    print(json.dumps(plan.summary(), sort_keys=True))
    return 3 if plan.report else 0


if __name__ == "__main__":
    sys.exit(main())
