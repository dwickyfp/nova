"""Seal the historical lineage identity map during W5's frozen catalog drain."""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import re
from pathlib import Path
from uuid import UUID

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from app.core.config import MetadataMigratorSettings
from app.core.metadata_cutover import _admit, _connect
from app.core.metadata_db import MetadataPoolConfig
from app.modules.catalog.lineage_identity import (
    Evidence,
    LegacyEndpoint,
    NativeEndpoint,
    verified_pairs,
)


async def pin(
    config: MetadataPoolConfig, engine_service: str, manifest: Path, operator: str
) -> dict[str, int]:
    if not re.fullmatch(r"[\w.-]{1,128}", engine_service) or not operator.strip():
        raise ValueError("A libpq service name and operator are required")
    raw = manifest.read_bytes()
    document = json.loads(raw)
    if document["format"] != "lakespace-lineage-identity/1":
        raise ValueError("Unknown lineage identity manifest")
    claims = [
        Evidence(
            LegacyEndpoint(**item["legacy"]),
            NativeEndpoint(**{**item["native"], "id": UUID(item["native"]["id"])}),
        )
        for item in document["verified_pairs"]
    ]
    async with (
        await psycopg.AsyncConnection.connect(
            service=engine_service, row_factory=dict_row
        ) as engine,
        engine.transaction(),
        await _connect(config) as control,
        control.transaction(),
    ):
        await _admit(control)
        await control.execute("LOCK TABLE lakespace_meta.catalog_lineage_cutover IN EXCLUSIVE MODE")
        await control.execute(
            "LOCK TABLE lakespace_meta.catalog_securables,lakespace_meta.catalog_lineage IN SHARE "
            "MODE"
        )
        state = await (
            await control.execute(
                "SELECT epoch, EXISTS(SELECT FROM lakespace_meta.catalog_lineage_drain "
                "WHERE epoch=e.epoch) AS drained,"
                "EXISTS(SELECT FROM lakespace_meta.catalog_lineage_cutover "
                "WHERE epoch=e.epoch) AS sealed "
                "FROM lakespace_meta.catalog_lineage_epochs e ORDER BY epoch DESC LIMIT 1"
            )
        ).fetchone()
        if (
            not state
            or not state["drained"]
            or state["sealed"]
            or state["epoch"] != document["epoch"]
        ):
            raise ValueError("Pin once after a completed catalog lineage drain")
        # Hold both catalogs stable until the map has committed. A name alone is never proof.
        await engine.execute("LOCK TABLE lakespace_engine.engine_objects IN SHARE MODE")
        rows = await (
            await control.execute(
                "SELECT id,catalog_name AS catalog,database_name AS database,object_name AS name,"
                "securable_type AS kind FROM lakespace_meta.catalog_securables WHERE dropped_at IS "
                "NULL "
                "AND id=ANY(%s)",
                ([c.legacy.id for c in claims],),
            )
        ).fetchall()
        targets = await (
            await engine.execute(
                "SELECT object_id AS id,database_name AS database,schema_name AS schema,"
                "object_name AS name,kind,revision FROM lakespace_engine.engine_objects "
                "WHERE dropped_at IS NULL AND object_id=ANY(%s)",
                ([c.native.id for c in claims],),
            )
        ).fetchall()
        pairs = verified_pairs(
            claims,
            {r["id"]: LegacyEndpoint(**r) for r in rows},
            {r["id"]: NativeEndpoint(**r) for r in targets},
        )
        async with control.cursor() as cur:
            await cur.executemany(
                "INSERT INTO lakespace_meta.catalog_lineage_identity_map"
                "(epoch,legacy_id,native_id,native_revision) "
                "VALUES(%s,%s,%s,%s)",
                [(state["epoch"], k, v.id, v.revision) for k, v in pairs.items()],
            )
        await control.execute(
            "INSERT INTO "
            "lakespace_meta.catalog_lineage_cutover(epoch,evidence_sha256,operator_name) "
            "VALUES(%s,%s,%s)",
            (state["epoch"], hashlib.sha256(raw).hexdigest(), operator),
        )
        return {"mapped": len(pairs), "unverified_claims": len(claims) - len(pairs)}


async def approve_external(
    engine_service: str,
    journal_service: str,
    catalog: str,
    iceberg_uuid: UUID,
    engine_id: UUID,
    operator: str,
) -> None:
    """Append a link only while the exact native object and original receipt are verifiable."""
    if not all(re.fullmatch(r"[\w.-]{1,128}", v) for v in (engine_service, journal_service)):
        raise ValueError("Expected named libpq services for the engine and query journal")
    if not catalog.strip() or not operator.strip():
        raise ValueError("The external catalog and approving operator are required")
    async with (
        await psycopg.AsyncConnection.connect(service=engine_service) as engine,
        engine.transaction(),
        await psycopg.AsyncConnection.connect(service=journal_service) as journal,
        journal.transaction(),
    ):
        target = await (
            await engine.execute(
                "SELECT object_id FROM lakespace_engine.engine_objects WHERE object_id=%s "
                "AND table_uuid=%s AND dropped_at IS NULL AND kind='table' FOR SHARE",
                (engine_id, iceberg_uuid),
            )
        ).fetchone()
        if not target:
            raise ValueError("The live native table does not match the approved Iceberg UUID")
        source = Jsonb(
            [{"kind": "external_iceberg", "catalog": catalog, "table_uuid": str(iceberg_uuid)}]
        )
        receipt = await (
            await journal.execute(
                "SELECT 1 FROM lakespace_engine.query_write_lineage WHERE sources @> %s LIMIT 1",
                (source,),
            )
        ).fetchone()
        if not receipt:
            raise ValueError("No original external source receipt matches this catalog and UUID")
        await journal.execute(
            "INSERT INTO lakespace_engine.external_lineage_approvals"
            "(catalog_identity,iceberg_uuid,engine_id,operator_name) VALUES(%s,%s,%s,%s) "
            "ON CONFLICT(catalog_identity,iceberg_uuid) DO NOTHING",
            (catalog, iceberg_uuid, engine_id, operator),
        )
        stored = await (
            await journal.execute(
                "SELECT engine_id FROM lakespace_engine.external_lineage_approvals "
                "WHERE catalog_identity=%s AND iceberg_uuid=%s",
                (catalog, iceberg_uuid),
            )
        ).fetchone()
        if not stored or stored[0] != engine_id:
            raise ValueError("The original approval links to a different native object")


async def verify_cutover(config: MetadataPoolConfig, epoch: int) -> dict:
    """Return evidence only for the current fully frozen and mapped epoch."""
    async with await _connect(config) as control, control.transaction():
        await _admit(control)
        await control.execute("LOCK TABLE lakespace_meta.catalog_lineage_cutover IN SHARE MODE")
        row = await (
            await control.execute(
                "SELECT d.epoch,d.drained_rows,d.freeze_time,d.last_record_id,c.evidence_sha256 "
                "FROM lakespace_meta.catalog_lineage_drain d JOIN "
                "lakespace_meta.catalog_lineage_cutover c "
                "USING(epoch) WHERE d.epoch=%s AND d.epoch=(SELECT max(epoch) "
                "FROM lakespace_meta.catalog_lineage_epochs)",
                (epoch,),
            )
        ).fetchone()
        if not row:
            raise ValueError(
                "Switch refused: the current lineage epoch needs a drain and sealed map"
            )
        return dict(row)


async def rollback(config: MetadataPoolConfig, epoch: int, operator: str) -> int:
    """Open exactly one new source interval before lifting the legacy write freeze."""
    async with await _connect(config) as control, control.transaction():
        await _admit(control)
        await control.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended('catalog-lineage-drain',0))"
        )
        await control.execute("LOCK TABLE lakespace_meta.catalog_lineage_cutover IN EXCLUSIVE MODE")
        row = await (
            await control.execute(
                "INSERT INTO "
                "lakespace_meta.catalog_lineage_epochs(epoch,resume_time,operator_name) "
                "SELECT %s+1,clock_timestamp(),%s FROM lakespace_meta.catalog_lineage_drain d "
                "WHERE d.epoch=%s AND d.epoch=(SELECT max(epoch) "
                "FROM lakespace_meta.catalog_lineage_epochs) "
                "RETURNING epoch",
                (epoch, operator, epoch),
            )
        ).fetchone()
        if not row:
            raise ValueError("Rollback requires the current frozen drain epoch")
        return int(row["epoch"])


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    seal = actions.add_parser("seal")
    seal.add_argument("--engine-service", required=True)
    seal.add_argument("--manifest", required=True, type=Path)
    approval = actions.add_parser("approve-external")
    approval.add_argument("--engine-service", required=True)
    approval.add_argument("--journal-service", required=True)
    approval.add_argument("--catalog", required=True)
    approval.add_argument("--iceberg-uuid", type=UUID, required=True)
    approval.add_argument("--engine-id", type=UUID, required=True)
    check = actions.add_parser("verify-cutover")
    check.add_argument("--epoch", required=True, type=int)
    resume = actions.add_parser("rollback")
    resume.add_argument("--epoch", required=True, type=int)
    parser.add_argument("--operator", required=True)
    args = parser.parse_args()
    if args.action == "approve-external":
        asyncio.run(
            approve_external(
                args.engine_service,
                args.journal_service,
                args.catalog,
                args.iceberg_uuid,
                args.engine_id,
                args.operator,
            )
        )
        return
    settings = MetadataMigratorSettings()  # type: ignore[call-arg]
    config = MetadataPoolConfig(
        settings.dsn.get_secret_value(),
        statement_timeout_ms=settings.statement_timeout_ms,
        lock_timeout_ms=settings.lock_timeout_ms,
    )
    if args.action == "verify-cutover":
        print(json.dumps(asyncio.run(verify_cutover(config, args.epoch)), default=str))
        return
    if args.action == "rollback":
        print(asyncio.run(rollback(config, args.epoch, args.operator)))
        return
    print(json.dumps(asyncio.run(pin(config, args.engine_service, args.manifest, args.operator))))


if __name__ == "__main__":
    main()
