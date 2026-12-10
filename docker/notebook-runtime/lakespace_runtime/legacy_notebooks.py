"""Notebooks saved before the rename still run here (rebrand R8b).

The kernel attaches LakeSpace's own tables as ``lakespace``. Notebooks saved
before the rename read them under the earlier name and call the earlier name
of :meth:`LakeSpaceConnection.lakespace`, so the kernel also attaches that
name read-only and keeps the method's earlier name. This module is the only
place in the kernel that names them; nothing writes them.
"""

from __future__ import annotations

#: The earlier name of LakeSpace's tables, attached read-only.
LEGACY_ALIAS = "nova"  # rebrand-r8b: keep (read old notebooks)
#: The earlier name of ``LakeSpaceConnection.lakespace``.
LEGACY_METHOD = "nova"  # rebrand-r8b: keep, rebrand-r8: keep (read old notebooks)


def add_legacy_method(cls: type) -> None:
    """Give ``cls`` the earlier name of its ``lakespace`` method."""
    setattr(cls, LEGACY_METHOD, cls.lakespace)
