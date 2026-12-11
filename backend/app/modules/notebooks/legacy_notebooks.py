"""Notebooks saved before the rename open as LakeSpace notebooks (rebrand R8b).

LakeSpace writes its notebook and cell metadata under the key ``lakespace`` and
names its SQL engine ``lakespace``. Notebooks saved before the rename carry the
earlier key and engine value; reading one maps them to the current names, and
the next save writes only the current names. This module is the only place in
the backend that names them.
"""

from __future__ import annotations

from typing import Any

#: The metadata key LakeSpace writes on the notebook and on each cell.
KEY = "lakespace"
#: The earlier metadata key, read only.
LEGACY_KEY = "nova"  # rebrand-r8b: keep, rebrand-r8: keep (read old notebooks)
#: The earlier name of the ``lakespace`` SQL engine, read only.
LEGACY_ENGINE = "nova"  # rebrand-r8b: keep, rebrand-r8: keep (read old notebooks)


def lakespace_metadata(metadata: dict[str, Any]) -> Any:
    """LakeSpace's entry in notebook or cell metadata, under either key."""
    return metadata[KEY] if KEY in metadata else metadata.get(LEGACY_KEY)


def other_metadata(metadata: dict[str, Any]) -> dict[str, Any]:
    """The metadata other tools wrote, without LakeSpace's entry under either key."""
    return {k: v for k, v in metadata.items() if k not in (KEY, LEGACY_KEY)}


def engine(value: Any) -> Any:
    """A cell's SQL engine with the earlier name read as ``lakespace``."""
    return "lakespace" if value == LEGACY_ENGINE else value
