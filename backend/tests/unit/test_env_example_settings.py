"""backend/.env.example names only settings the backend reads.

Settings forbids unknown keys in the dev .env, so a copied example that still
names a removed setting (such as the Ranger settings removed in W5) stops the
backend at startup.
"""

import re
from pathlib import Path

from app.core.config import MetadataRuntimeSettings, Settings

EXAMPLE = Path(__file__).resolve().parents[2] / ".env.example"
KEY = re.compile(r"^#?\s?([A-Z][A-Z0-9_]+)=")


def _example_keys() -> list[str]:
    return [
        match.group(1)
        for line in EXAMPLE.read_text(encoding="utf-8").splitlines()
        if (match := KEY.match(line))
    ]


def test_every_example_key_is_a_known_setting() -> None:
    known = set(Settings.model_fields) | {
        f"LAKESPACE_METADATA_{name.upper()}" for name in MetadataRuntimeSettings.model_fields
    }
    keys = _example_keys()
    assert keys, "the example names no settings"
    assert [key for key in keys if key not in known] == []


def test_example_names_no_ranger_setting() -> None:
    assert [key for key in _example_keys() if key.startswith("RANGER_")] == []
