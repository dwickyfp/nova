"""Client-reported browser surface or server-observed wire protocol origin."""

from contextvars import ContextVar

AUDIT_CLIENT: ContextVar[str | None] = ContextVar("lakespace_audit_client", default=None)

CLIENT_LABELS = {
    "console": "Console in a browser",
    "studio": "LakeStudio",
    "notebook": "Notebook",
    "sql": "Direct SQL client",
}
