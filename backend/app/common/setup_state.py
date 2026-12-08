"""Startup readiness of the control metadata, and the first-setup flag.

Control metadata lives only in PostgreSQL (``lakespace_control.lakespace_meta``).
Application processes never create or migrate it: they check that the
installed schema and published epoch are reachable, and read or set the
"setup complete" preference the first administrator's setup writes.
"""

from app.modules.access_control.security_context import SecurityContext


async def probe_control_metadata() -> None:
    """Check the installed metadata epoch; application roles never create tables."""
    from app.core.metadata_runtime import metadata_db

    await metadata_db().probe()


async def is_setup_complete() -> bool:
    """Check if the initial admin setup has been completed.

    Read before any session exists, with the explicit settings-reader context;
    a missing marker or a store error means not complete.
    """
    from app.common.preference_store import SYSTEM_OWNER, read_value, settings_reader

    try:
        return await read_value(settings_reader(), SYSTEM_OWNER, "setup_complete") == "true"
    except Exception:
        return False


async def mark_setup_complete(actor: SecurityContext) -> None:
    """Mark the initial setup as complete; RLS requires active ACCOUNTADMIN."""
    from app.common.preference_store import SYSTEM_OWNER, write_values

    await write_values(actor, SYSTEM_OWNER, {"setup_complete": "true"})
