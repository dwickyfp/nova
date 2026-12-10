"""One-shot PostgreSQL schema installation, separate from application startup."""

from __future__ import annotations

import argparse
import asyncio
import json
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import psycopg
from psycopg.rows import dict_row

from app.core.metadata_db import (
    METADATA_DEPLOYMENT_LOCK,
    MetadataOperationFailed,
    MetadataOutcomeUnknown,
    MetadataPoolConfig,
    MetadataSchemaMismatch,
    MetadataTimeout,
)
from app.core.metadata_schema import (
    LEGACY_NAME_PATTERN,
    LEGACY_SCHEMA,
    METADATA_SCHEMA,
    MIGRATION_DIRECTORY,
    SchemaManifestError,
    load_migrations,
    load_reversal,
    verify_applied_migrations,
)

METADATA_ROLES = (
    "lakespace_meta_owner", "lakespace_meta_migrator", "lakespace_meta_app",
    "lakespace_meta_readonly", "lakespace_meta_backup",
)


@dataclass(frozen=True, slots=True)
class MigrationResult:
    schema_version: int
    applied_versions: tuple[int, ...]


async def _connect(config: MetadataPoolConfig) -> psycopg.AsyncConnection[dict[str, Any]]:
    conn = await psycopg.AsyncConnection.connect(
        config.dsn, autocommit=True, row_factory=dict_row, prepare_threshold=None,
        application_name="lakespace-metadata-migrator",
        connect_timeout=max(1, int(config.acquire_timeout)),
        options=(
            f"-c statement_timeout={config.statement_timeout_ms} "
            f"-c lock_timeout={config.lock_timeout_ms} "
            f"-c idle_in_transaction_session_timeout={config.idle_transaction_timeout_ms} "
            "-c synchronous_commit=on -c timezone=UTC"
        ),
    )
    if conn.info.server_version // 10000 != 17:
        await conn.close()
        raise MetadataSchemaMismatch()
    return conn


async def _assume_owner(
    conn: psycopg.AsyncConnection[dict[str, Any]],
) -> dict[str, Any] | None:
    """Verify the metadata roles and this login, become the schema owner and
    take the deployment lock; the ``lakespace_meta`` namespace row when it exists."""
    cursor = await conn.execute(
        "SELECT rolname, rolcanlogin, rolsuper, rolbypassrls, rolcreatedb, "
        "rolcreaterole, rolreplication FROM pg_catalog.pg_roles "
        "WHERE rolname = ANY(%s)", (list(METADATA_ROLES),),
    )
    roles = {row["rolname"]: row for row in await cursor.fetchall()}
    if set(roles) != set(METADATA_ROLES):
        raise MetadataSchemaMismatch()
    for name, role in roles.items():
        if any(role[key] for key in (
            "rolsuper", "rolbypassrls", "rolcreatedb", "rolcreaterole",
        )) or (name != "lakespace_meta_backup" and role["rolreplication"]):
            raise MetadataSchemaMismatch()
        if name == "lakespace_meta_owner" and role["rolcanlogin"]:
            raise MetadataSchemaMismatch()
    cursor = await conn.execute(
        "SELECT session_user = 'lakespace_meta_migrator' AND "
        "pg_has_role(session_user, 'lakespace_meta_owner', 'SET') AS allowed"
    )
    identity = await cursor.fetchone()
    if not identity or not identity["allowed"]:
        raise MetadataSchemaMismatch()
    await conn.execute("SET LOCAL ROLE lakespace_meta_owner")
    await conn.execute("SET LOCAL search_path = pg_catalog")
    await conn.execute(
        "SELECT pg_advisory_xact_lock(%s)", (METADATA_DEPLOYMENT_LOCK,),
    )
    cursor = await conn.execute(
        "SELECT nspowner = 'lakespace_meta_owner'::regrole AS owned "
        "FROM pg_catalog.pg_namespace WHERE nspname = 'lakespace_meta'"
    )
    schema = await cursor.fetchone()
    if schema is not None and not schema["owned"]:
        raise MetadataSchemaMismatch()
    return schema


#: Renames a deployment's legacy schema (rebrand R7a) and rewrites the SQL
#: PostgreSQL stores as text: function bodies, row policies and views that name
#: the schema or a role. Constraints, defaults, triggers and comments must then
#: be free of the legacy name too, or the whole migration rolls back.
_RENAME_LEGACY_SCHEMA = """
DO $lakespace_rename$
DECLARE
    pattern CONSTANT text := %(pattern)s;
    item record;
    statement text;
BEGIN
    EXECUTE format('ALTER SCHEMA %%I RENAME TO %%I', %(legacy)s, %(schema)s);
    FOR item IN SELECT p.oid FROM pg_catalog.pg_proc p
        WHERE p.pronamespace = %(schema)s::regnamespace AND p.prokind IN ('f', 'p')
    LOOP
        statement := pg_catalog.pg_get_functiondef(item.oid);
        IF statement ~ pattern THEN
            EXECUTE pg_catalog.regexp_replace(statement, pattern, %(schema)s, 'g');
        END IF;
    END LOOP;
    FOR item IN SELECT pol.polname, c.relname,
            pg_catalog.pg_get_expr(pol.polqual, pol.polrelid) AS qual,
            pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid) AS checks
        FROM pg_catalog.pg_policy pol JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
        WHERE c.relnamespace = %(schema)s::regnamespace
    LOOP
        IF coalesce(item.qual, '') ~ pattern OR coalesce(item.checks, '') ~ pattern THEN
            EXECUTE format('ALTER POLICY %%I ON %%I.%%I', item.polname, %(schema)s, item.relname)
                || CASE WHEN item.qual IS NULL THEN '' ELSE ' USING (' ||
                    pg_catalog.regexp_replace(item.qual, pattern, %(schema)s, 'g') || ')' END
                || CASE WHEN item.checks IS NULL THEN '' ELSE ' WITH CHECK (' ||
                    pg_catalog.regexp_replace(item.checks, pattern, %(schema)s, 'g') || ')' END;
        END IF;
    END LOOP;
    FOR item IN SELECT c.relname, c.reloptions,
            pg_catalog.rtrim(pg_catalog.pg_get_viewdef(c.oid), ';') AS definition
        FROM pg_catalog.pg_class c
        WHERE c.relnamespace = %(schema)s::regnamespace AND c.relkind = 'v'
    LOOP
        IF item.definition ~ pattern THEN
            EXECUTE format('CREATE OR REPLACE VIEW %%I.%%I', %(schema)s, item.relname)
                || CASE WHEN item.reloptions IS NULL THEN '' ELSE ' WITH (' ||
                    pg_catalog.array_to_string(item.reloptions, ', ') || ')' END
                || ' AS ' || pg_catalog.regexp_replace(item.definition, pattern, %(schema)s, 'g');
        END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
            WHERE p.pronamespace = %(schema)s::regnamespace AND p.prokind IN ('f', 'p')
            AND pg_catalog.pg_get_functiondef(p.oid) ~ pattern)
        OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy pol
            JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
            WHERE c.relnamespace = %(schema)s::regnamespace
            AND coalesce(pg_catalog.pg_get_expr(pol.polqual, pol.polrelid), '')
                || coalesce(pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid), '') ~ pattern)
        OR EXISTS (SELECT 1 FROM pg_catalog.pg_class c
            WHERE c.relnamespace = %(schema)s::regnamespace AND c.relkind IN ('v', 'm')
            AND pg_catalog.pg_get_viewdef(c.oid) ~ pattern)
        OR EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k
            WHERE k.connamespace = %(schema)s::regnamespace
            AND pg_catalog.pg_get_constraintdef(k.oid) ~ pattern)
        OR EXISTS (SELECT 1 FROM pg_catalog.pg_attrdef d
            JOIN pg_catalog.pg_class c ON c.oid = d.adrelid
            WHERE c.relnamespace = %(schema)s::regnamespace
            AND pg_catalog.pg_get_expr(d.adbin, d.adrelid) ~ pattern)
        OR EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t
            JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
            WHERE c.relnamespace = %(schema)s::regnamespace
            AND pg_catalog.pg_get_triggerdef(t.oid) ~ pattern)
        OR EXISTS (SELECT 1 FROM pg_catalog.pg_description d WHERE d.description ~ pattern)
    THEN
        RAISE EXCEPTION USING ERRCODE = 'object_not_in_prerequisite_state',
            MESSAGE = 'The legacy metadata schema name remains in stored SQL';
    END IF;
END $lakespace_rename$
"""


async def _rename_legacy_schema(conn: psycopg.AsyncConnection[dict[str, Any]]) -> bool:
    """Rename an older deployment's schema, in maintenance only (rebrand R7a).

    True when it renamed one. The bootstrap has renamed the roles already.
    """
    cursor = await conn.execute(
        "SELECT pg_catalog.pg_get_userbyid(nspowner) = %s AS owned FROM pg_catalog.pg_namespace "
        "WHERE nspname = %s", (f"{METADATA_SCHEMA}_owner", LEGACY_SCHEMA),
    )
    legacy = await cursor.fetchone()
    if legacy is None:
        return False
    if not legacy["owned"]:
        raise MetadataSchemaMismatch()
    cursor = await conn.execute(psycopg.sql.SQL(
        "SELECT maintenance FROM {}.deployment_state WHERE singleton = true"
    ).format(psycopg.sql.Identifier(LEGACY_SCHEMA)))
    state = await cursor.fetchone()
    if not state or not state["maintenance"]:
        raise MetadataSchemaMismatch()
    await conn.execute(_RENAME_LEGACY_SCHEMA % {
        "pattern": psycopg.sql.quote(LEGACY_NAME_PATTERN),
        "legacy": psycopg.sql.quote(LEGACY_SCHEMA),
        "schema": psycopg.sql.quote(METADATA_SCHEMA),
    }, prepare=False)
    return True


async def migrate(
    config: MetadataPoolConfig, *, app_version: str,
    directory: Path = MIGRATION_DIRECTORY,
) -> MigrationResult:
    """Commit all pending DDL and its ledger together; never publish an epoch."""
    if not re.fullmatch(r"[0-9a-f]{40}", app_version):
        raise SchemaManifestError()
    migrations = load_migrations(directory)
    try:
        async with await _connect(config) as conn:
            async with conn.transaction():
                schema = await _assume_owner(conn)
                if schema is None and not await _rename_legacy_schema(conn):
                    await conn.execute(
                        "CREATE SCHEMA lakespace_meta AUTHORIZATION lakespace_meta_owner"
                    )
                await conn.execute("REVOKE ALL ON SCHEMA lakespace_meta FROM PUBLIC")
                for kind in ("TABLES", "SEQUENCES", "FUNCTIONS", "TYPES"):
                    await conn.execute(psycopg.sql.SQL(
                        "ALTER DEFAULT PRIVILEGES FOR ROLE lakespace_meta_owner IN SCHEMA "
                        "lakespace_meta "
                        "REVOKE ALL ON {} FROM PUBLIC"
                    ).format(psycopg.sql.SQL(kind)))
                cursor = await conn.execute(
                    "SELECT to_regclass('lakespace_meta.schema_migrations') AS ledger"
                )
                ledger = await cursor.fetchone()
                applied = []
                if ledger and ledger["ledger"] is not None:
                    cursor = await conn.execute(
                        "SELECT version, name, checksum FROM lakespace_meta.schema_migrations "
                        "ORDER BY version"
                    )
                    applied = await cursor.fetchall()
                    if not applied:
                        raise SchemaManifestError()
                else:
                    cursor = await conn.execute(
                        "SELECT EXISTS(SELECT 1 FROM pg_class "
                        "WHERE relnamespace = 'lakespace_meta'::regnamespace) "
                        "OR EXISTS(SELECT 1 FROM pg_proc "
                        "WHERE pronamespace = 'lakespace_meta'::regnamespace) "
                        "OR EXISTS(SELECT 1 FROM pg_type "
                        "WHERE typnamespace = 'lakespace_meta'::regnamespace) AS occupied"
                    )
                    occupied = await cursor.fetchone()
                    if occupied and occupied["occupied"]:
                        raise SchemaManifestError()
                count = verify_applied_migrations(migrations, applied)
                if count:
                    cursor = await conn.execute(
                        "SELECT schema_version, maintenance FROM lakespace_meta.deployment_state "
                        "WHERE singleton = true"
                    )
                    state = await cursor.fetchone()
                    if not state or state["schema_version"] != count:
                        raise MetadataSchemaMismatch()
                    if count < len(migrations) and not state["maintenance"]:
                        raise MetadataSchemaMismatch()
                for migration in migrations[count:]:
                    # PostgreSQL forbids transaction control inside a DO block
                    # nested in our transaction, including dynamic COMMIT SQL.
                    await conn.execute(
                        "DO $lakespace_schema_revision$ BEGIN\n" + migration.statement
                        + "\nEND $lakespace_schema_revision$;", prepare=False,
                    )
                    await conn.execute(
                        "INSERT INTO lakespace_meta.schema_migrations "
                        "(version, name, checksum, app_version) VALUES (%s, %s, %s, %s)",
                        (migration.version, migration.name, migration.checksum, app_version),
                    )
                if count < len(migrations):
                    await conn.execute(
                        "UPDATE lakespace_meta.deployment_state SET schema_version = %s, "
                        "updated_at = clock_timestamp() WHERE singleton = true",
                        (len(migrations),),
                    )
            return MigrationResult(len(migrations), tuple(m.version for m in migrations[count:]))
    except (psycopg.errors.QueryCanceled, psycopg.errors.LockNotAvailable):
        raise MetadataTimeout() from None
    except psycopg.OperationalError:
        raise MetadataOutcomeUnknown() from None
    except psycopg.Error:
        raise MetadataOperationFailed() from None


async def revert(
    config: MetadataPoolConfig, *, version: int, directory: Path = MIGRATION_DIRECTORY,
) -> MigrationResult:
    """Undo the latest applied migration with its reviewed reversal script.

    Only in maintenance, only the latest applied revision, and only when the
    applied bytes match this release's migration and a reversal ships beside
    it (``rollback/<name>``). The reversal, the ledger row and the schema
    version commit together. Never publishes or clears an epoch; data the
    reverted objects held is gone, while audit history stays.
    """
    migrations = load_migrations(directory)
    if type(version) is not int or not 1 < version <= len(migrations):
        raise SchemaManifestError()
    migration = migrations[version - 1]
    reversal = load_reversal(migration, directory)
    try:
        async with await _connect(config) as conn:
            async with conn.transaction():
                if await _assume_owner(conn) is None:
                    raise MetadataSchemaMismatch()
                cursor = await conn.execute(
                    "SELECT version, name, checksum FROM lakespace_meta.schema_migrations "
                    "ORDER BY version"
                )
                applied = await cursor.fetchall()
                if verify_applied_migrations(migrations, applied) != version:
                    raise MetadataSchemaMismatch()
                cursor = await conn.execute(
                    "SELECT schema_version, maintenance FROM lakespace_meta.deployment_state "
                    "WHERE singleton = true"
                )
                state = await cursor.fetchone()
                if not state or state["schema_version"] != version or not state["maintenance"]:
                    raise MetadataSchemaMismatch()
                await conn.execute(
                    "DO $lakespace_schema_revision$ BEGIN\n" + reversal
                    + "\nEND $lakespace_schema_revision$;", prepare=False,
                )
                await conn.execute(
                    "DELETE FROM lakespace_meta.schema_migrations WHERE version = %s", (version,),
                )
                await conn.execute(
                    "UPDATE lakespace_meta.deployment_state SET schema_version = %s, "
                    "updated_at = clock_timestamp() WHERE singleton = true",
                    (version - 1,),
                )
            return MigrationResult(version - 1, ())
    except (psycopg.errors.QueryCanceled, psycopg.errors.LockNotAvailable):
        raise MetadataTimeout() from None
    except psycopg.OperationalError:
        raise MetadataOutcomeUnknown() from None
    except psycopg.Error:
        raise MetadataOperationFailed() from None


def main() -> int:
    from pydantic import ValidationError

    from app.core.config import MetadataMigratorSettings

    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--app-version")
    action.add_argument(
        "--revert", type=int, metavar="VERSION",
        help="undo the latest applied migration (in maintenance) with its reviewed reversal",
    )
    args = parser.parse_args()
    try:
        settings = MetadataMigratorSettings()
        config = MetadataPoolConfig(
            settings.dsn.get_secret_value(),
            statement_timeout_ms=settings.statement_timeout_ms,
            lock_timeout_ms=settings.lock_timeout_ms,
        )
        if args.revert is not None:
            result = asyncio.run(revert(config, version=args.revert))
        else:
            result = asyncio.run(migrate(config, app_version=args.app_version))
    except (ValidationError, ValueError):
        print(json.dumps({"status": "REFUSED", "error": "invalid_migration_configuration"}))
        return 2
    except (
        MetadataOperationFailed, MetadataOutcomeUnknown, MetadataSchemaMismatch, MetadataTimeout,
    ) as error:
        print(json.dumps({"status": "REFUSED", "error": type(error).__name__}))
        return 1
    if args.revert is not None:
        print(json.dumps({
            "status": "SCHEMA_REVERTED", "schema_version": result.schema_version,
            "reverted_version": args.revert, "metadata_epoch_published": False,
        }))
        return 0
    print(json.dumps({
        "status": "SCHEMA_INSTALLED", "schema_version": result.schema_version,
        "applied_versions": result.applied_versions, "metadata_epoch_published": False,
    }))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
