import hashlib
import re
from pathlib import Path

import pytest

from app.core.metadata_schema import (
    MIGRATION_DIRECTORY,
    SchemaManifestError,
    current_names,
    load_migrations,
    load_reversal,
    verify_applied_migrations,
)


@pytest.mark.parametrize("files", [
    {}, {"0002_gap.sql": "SELECT 1;"}, {"0000_zero.sql": "SELECT 1;"},
    {"revision.sql": "SELECT 1;"}, {"0001_empty.sql": " "},
    {"0001_first.sql": "SELECT 1;", "0001_duplicate.sql": "SELECT 2;"},
    {"0001_first.sql": "$lakespace_schema_revision$"},
])
def test_invalid_manifest_refused_before_connecting(tmp_path, files):
    for name, content in files.items():
        (tmp_path / name).write_text(content)
    with pytest.raises(SchemaManifestError):
        load_migrations(tmp_path)


def test_manifest_rejects_symlink_and_invalid_encoding(tmp_path):
    outside = tmp_path / "outside"
    outside.write_text("SELECT 'synthetic-secret-canary';")
    path = tmp_path / "0001_first.sql"
    path.symlink_to(outside)
    with pytest.raises(SchemaManifestError):
        load_migrations(tmp_path)
    path.unlink()
    path.write_bytes(b"\xff")
    with pytest.raises(SchemaManifestError):
        load_migrations(tmp_path)


def test_ledger_requires_exact_order_name_and_bytes(tmp_path):
    path: Path = tmp_path / "0001_first.sql"
    path.write_text("SELECT 'synthetic-secret-canary';")
    manifest = load_migrations(tmp_path)
    migration = manifest[0]
    assert "synthetic-secret-canary" not in repr(migration)
    row = {"version": 1, "name": path.name, "checksum": migration.checksum}
    assert verify_applied_migrations(manifest, [row]) == 1
    for altered in [{**row, "version": 2}, {**row, "name": "0001_renamed.sql"}]:
        with pytest.raises(SchemaManifestError):
            verify_applied_migrations(manifest, [altered])
    with pytest.raises(SchemaManifestError):
        verify_applied_migrations(manifest, [row, row])
    path.write_text(path.read_text() + "\n")
    with pytest.raises(SchemaManifestError):
        verify_applied_migrations(load_migrations(tmp_path), [row])


def test_a_reversal_ships_beside_its_migration_and_is_checked_like_one(tmp_path):
    (tmp_path / "0001_first.sql").write_text("SELECT 1;")
    migration = load_migrations(tmp_path)[0]
    with pytest.raises(SchemaManifestError):
        load_reversal(migration, tmp_path)  # none shipped
    (tmp_path / "rollback").mkdir()
    reversal = tmp_path / "rollback" / "0001_first.sql"
    for content in (b" ", b"\xff", b"$lakespace_schema_revision$", b"SELECT 1;\x00"):
        reversal.write_bytes(content)
        with pytest.raises(SchemaManifestError):
            load_reversal(migration, tmp_path)
    reversal.unlink()
    (tmp_path / "elsewhere").mkdir()
    outside = tmp_path / "elsewhere" / "outside.sql"
    outside.write_text("DROP TABLE lakespace_meta.anything;")
    reversal.symlink_to(outside)
    with pytest.raises(SchemaManifestError):
        load_reversal(migration, tmp_path)
    reversal.unlink()
    reversal.write_text("DROP TABLE lakespace_meta.first;")
    assert load_reversal(migration, tmp_path) == "DROP TABLE lakespace_meta.first;"
    # A reversal is never read as a migration of its own.
    assert len(load_migrations(tmp_path)) == 1


def test_the_user_store_reversal_drops_everything_its_migration_creates():
    migration = next(m for m in load_migrations() if m.name == "0065_nova_users.sql")  # rebrand-r8a: keep, rebrand-r8: keep  # noqa: E501
    reversal = load_reversal(migration)
    created = set(re.findall(
        r"CREATE (?:CONSTRAINT )?(?:TABLE|FUNCTION) "
        r"(lakespace_meta\.[a-z_]+)", migration.statement))
    dropped = set(re.findall(r"DROP (?:TABLE|FUNCTION) (lakespace_meta\.[a-z_]+)", reversal))
    assert created and created == dropped
    assert (MIGRATION_DIRECTORY / "rollback").is_dir()


def test_applied_migrations_keep_their_bytes_and_install_under_the_current_names(tmp_path):
    """Rebrand R7a: a migration written with the legacy name keeps its checksum
    and installs into lakespace_meta with lakespace_meta_* roles; longer words that
    start with the old name are not it."""
    body = (
        "CREATE TABLE nova_meta.t (id int);\n"  # rebrand-r7a: keep, rebrand-r8a: keep, rebrand-r8: keep  # noqa: E501
        "GRANT SELECT ON nova_meta.t TO nova_meta_web;\n"  # rebrand-r7a: keep, rebrand-r8a: keep, rebrand-r8: keep  # noqa: E501
        "-- nova_metadata and x_nova_meta stay\n"  # rebrand-r7a: keep, rebrand-r8a: keep, rebrand-r8: keep  # noqa: E501
        "SELECT 'nova_meta_' || 'task';\n"  # rebrand-r7a: keep, rebrand-r8a: keep, rebrand-r8: keep
    )
    (tmp_path / "0001_first.sql").write_text(body)
    (tmp_path / "rollback").mkdir()
    (tmp_path / "rollback" / "0001_first.sql").write_text(
        "DROP TABLE nova_meta.t;\n"  # rebrand-r7a: keep, rebrand-r8a: keep, rebrand-r8: keep
    )
    [migration] = load_migrations(tmp_path)
    assert migration.checksum == hashlib.sha256(body.encode()).hexdigest()
    assert migration.statement == (
        "CREATE TABLE lakespace_meta.t (id int);\n"
        "GRANT SELECT ON lakespace_meta.t TO lakespace_meta_web;\n"
        "-- nova_metadata and x_nova_meta stay\n"  # rebrand-r7a: keep, rebrand-r8a: keep, rebrand-r8: keep  # noqa: E501
        "SELECT 'lakespace_meta_' || 'task';\n"
    )
    assert load_reversal(migration, tmp_path) == "DROP TABLE lakespace_meta.t;\n"
    assert current_names(migration.statement) == migration.statement
