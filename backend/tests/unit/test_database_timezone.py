"""The session time zone LakeSpace pins on every gateway session.

``LAKESPACE_TIMEZONE`` keeps ``NOW()`` and naive DATETIME round-trips stable;
an empty value falls back to ``Asia/Jakarta``.
"""

from __future__ import annotations

from app.core import database
from app.core.config import settings


def test_configured_timezone_defaults_to_asia_jakarta(monkeypatch):
    monkeypatch.setattr(settings, "LAKESPACE_TIMEZONE", "   ")
    assert database.configured_timezone() == "Asia/Jakarta"


def test_configured_timezone_trims_the_value(monkeypatch):
    monkeypatch.setattr(settings, "LAKESPACE_TIMEZONE", "  Europe/Berlin  ")
    assert database.configured_timezone() == "Europe/Berlin"
