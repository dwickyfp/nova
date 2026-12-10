"""The session time zone LakeSpace pins on every gateway session."""

from app.core.config import settings

#: Session timezone pinned on every session when ``LAKESPACE_TIMEZONE`` is unset.
DEFAULT_TIMEZONE = "Asia/Jakarta"


def configured_timezone() -> str:
    """The session timezone LakeSpace pins, read from config at call time.

    Whitespace is trimmed; an empty value falls back to
    :data:`DEFAULT_TIMEZONE`, so a deployment that clears the variable still gets
    a deterministic zone.
    """
    value = str(getattr(settings, "LAKESPACE_TIMEZONE", "") or "").strip()
    return value or DEFAULT_TIMEZONE
