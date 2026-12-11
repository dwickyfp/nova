"""Model artifacts saved before the rename stay readable (rebrand R8f2).

LakeSpace writes a model bundle under the envelope key ``__lakespace_artifact__``
and records its location as a ``lakespace-artifact://`` URI. Models trained
before the rename carry the earlier envelope key inside the stored object, and
their registry rows hold the earlier URI scheme. Both are read as the current
names and never written. This module is the only place that names them.
"""

from __future__ import annotations

from typing import Any

#: The envelope key LakeSpace writes into a serialized model bundle.
ENVELOPE = "__lakespace_artifact__"
#: The earlier envelope key, read only.
LEGACY_ENVELOPE = "__nova_artifact__"  # rebrand-r8: keep, rebrand-r8b: keep
#: The URI scheme LakeSpace writes for a stored model artifact.
SCHEME = "lakespace-artifact"
#: The earlier URI scheme, read only.
LEGACY_SCHEME = "nova-artifact"  # rebrand-r8: keep, rebrand-r8b: keep


def envelope(decoded: Any) -> Any:
    """The envelope metadata of a decoded bundle under either key, else None."""
    if not isinstance(decoded, dict):
        return None
    if ENVELOPE in decoded:
        return decoded[ENVELOPE]
    return decoded.get(LEGACY_ENVELOPE)


def location(uri: str) -> str | None:
    """The ``<connection>/<key>`` part of an artifact URI in either scheme, else None."""
    for scheme in (SCHEME, LEGACY_SCHEME):
        prefix = f"{scheme}://"
        if uri.startswith(prefix):
            return uri[len(prefix):]
    return None
